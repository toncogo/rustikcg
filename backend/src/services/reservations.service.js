const pool = require('../config/database');
const withTransaction = require('../utils/with-transaction');
const HttpError = require('../utils/http-error');
const { withAdmin } = require('./admin-users.service');
const archive = require('./reservation-archive.service');
const { requiredKinds } = require('../utils/reservation-validation');

const lifecycle = require('./reservation-lifecycle.service');
const localToday = "(statement_timestamp() AT TIME ZONE 'America/Campo_Grande')::date";
const summaryColumns = `r.id, r.public_code AS code, r.tenant_id, r.tenant_name, r.cpf, r.holder_type, r.cnpj, r.company_type,
    r.gross_cents, r.coupon_used, r.coupon_code, r.discount_cents, r.total_cents, r.status, r.stage,
    r.created_at, ARRAY(SELECT day::text FROM reservation_days WHERE reservation_id=r.id ORDER BY day) AS dates`;
const metadata = 'id, kind, source, actor_id, mime, sha256, size_bytes, created_at';
const pageSize = 25;

function conflict(message) {
    throw new HttpError(409, 'RESERVATION_CONFLICT', message);
}

function documentMissing() {
    return new HttpError(404, 'DOCUMENT_NOT_FOUND', 'Documento não encontrado.');
}

async function asUser(auth, work, exclusive = false) {
    return withTransaction(async client => {
        const { rows: [user] } = await client.query(
            `SELECT id,name,cpf FROM users WHERE id=$1 AND session_version=$2 AND
             email_verified AND account_status='ACTIVE' FOR ${exclusive ? 'UPDATE' : 'SHARE'}`, [auth.userId, auth.sessionVersion]);
        if (!user) throw new HttpError(401, 'UNAUTHENTICATED', 'Sua sessão expirou. Entre novamente.');
        return work(client, user);
    });
}

function scoped(auth, admin, work) {
    return admin ? withAdmin(auth, work) : asUser(auth, work);
}

async function withReservation(auth, admin, reference, work) {
    return scoped(auth, admin, async client => {
        const column = { 7: 'code', 9: 'public_code' }[reference.length] || 'id';
        const { rows: [row] } = await client.query(
            `SELECT * FROM reservations WHERE ${column}=$1 AND ($2 OR account_id=$3) FOR UPDATE`,
            [reference, admin, auth.userId]);
        if (!row) throw new HttpError(404, 'RESERVATION_NOT_FOUND', 'Reserva não encontrada.');
        if (row.status === 'PENDENTE' && await lifecycle.expirePending(client, { id: row.id })) row.status = 'CANCELADO';
        return work(client, row);
    });
}

function requireStage(row, stage) {
    if (row.status !== 'PENDENTE' || row.stage !== stage) conflict('Esta ação não está disponível na etapa atual da reserva.');
}

async function calculate(client, { dates, coupon }) {
    await lifecycle.expirePending(client, { dates });
    const { rows: days } = await client.query(
        `SELECT d.day::text AS day, d.day <= ${localToday} AS too_soon,
                EXISTS (SELECT 1 FROM reservation_days b WHERE b.day=d.day AND b.held) AS unavailable,
                (SELECT daily_cents FROM reservation_rates WHERE effective_from <= d.day
                 ORDER BY effective_from DESC LIMIT 1) AS rate
         FROM unnest($1::date[]) AS d(day) ORDER BY d.day`, [dates]);
    if (days.some(d => d.too_soon)) conflict('Selecione datas a partir de amanhã para reservar.');
    if (days.some(d => d.unavailable)) conflict('Uma ou mais datas já estão reservadas.');
    if (days.some(d => d.rate == null)) conflict('Ainda não há diária cadastrada para uma das datas.');
    const gross = days.reduce((sum, day) => sum + day.rate, 0);
    let discount = 0;
    if (coupon) {
        const { rows: [match] } = await client.query(
            'SELECT percent_off FROM reservation_coupons WHERE code=$1 AND active FOR SHARE', [coupon]);
        if (!match) conflict('Cupom inválido ou inativo.');
        discount = Math.round(gross * match.percent_off / 100);
        if (gross <= discount) conflict('O desconto deve preservar um valor a pagar via Pix.');
    }
    return { days: days.map(d => ({ day: d.day, daily_cents: d.rate })), gross_cents: gross,
        coupon_code: coupon, coupon_used: Boolean(coupon), discount_cents: discount, total_cents: gross - discount };
}

async function availability(month) {
    const { rows } = await pool.query(
        `WITH calendar AS (
             SELECT COALESCE($1::date, date_trunc('month', ${localToday})::date) AS first_day,
                    ${localToday} AS today
         ), days AS (
             SELECT first_day + offset_day AS day, today FROM calendar
             CROSS JOIN LATERAL generate_series(0, (first_day + INTERVAL '1 month')::date - first_day - 1) offset_day
         )
         SELECT days.day::text AS date, today::text AS today,
             CASE WHEN r.status='CONFIRMADO' THEN 'RESERVADO'
                  WHEN r.status='PENDENTE' AND ${lifecycle.pendingDeadline} > statement_timestamp() THEN 'PENDENTE'
                  WHEN days.day <= today OR NOT EXISTS (SELECT 1 FROM reservation_rates WHERE effective_from <= days.day)
                      THEN 'INDISPONIVEL'
                  ELSE 'DISPONIVEL' END AS status
         FROM days LEFT JOIN reservation_days d ON d.day=days.day AND d.held
             LEFT JOIN reservations r ON r.id=d.reservation_id
         ORDER BY days.day`, [month ? month + '-01' : null]);
    return { month: rows[0].date.slice(0, 7), today: rows[0].today,
        days: rows.map(({ date, status }) => ({ date, status })) };
}

async function quote(auth, input) {
    return asUser(auth, client => calculate(client, input));
}

async function create(auth, input) {
    try {
        return await asUser(auth, async (client, user) => {
            const price = await calculate(client, input);
            const { rows: [row] } = await client.query(
                `INSERT INTO reservations (account_id,tenant_id,tenant_name,cpf,holder_type,cnpj,company_type,
                 gross_cents,coupon_code,discount_cents) VALUES ($1,$1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
                [user.id, user.name, user.cpf, input.holderType, input.cnpj, input.companyType,
                    price.gross_cents, price.coupon_code, price.discount_cents]);
            await client.query(
                `INSERT INTO reservation_days (reservation_id,day,daily_cents)
                 SELECT $1,day,rate FROM unnest($2::date[], $3::int[]) d(day,rate) ORDER BY day`,
                [row.id, input.dates, price.days.map(d => d.daily_cents)]);
            await archive.record(client, row.id, 'CREATED', user.id);
            const { rows: docs } = await client.query(
                `SELECT kind,mime,content FROM profile_documents WHERE user_id=$1 AND kind=ANY($2::text[])
                 AND (company='' OR company=$3)`, [user.id, requiredKinds(input.holderType, input.companyType), input.cnpj]);
            for (const doc of docs) {
                await archive.attach(client, row.id, doc.kind, 'PROFILE', user.id, { mime: doc.mime, content: Buffer.from(doc.content) });
            }
            return detail(client, row.id);
        });
    } catch (error) {
        if (error.constraint === 'reservation_day_held') conflict('Uma ou mais datas já estão reservadas.');
        throw error;
    }
}

function money(row) {
    return { ...row, gross_cents: Number(row.gross_cents), discount_cents: Number(row.discount_cents),
        total_cents: Number(row.total_cents) };
}

async function list(auth, admin, page) {
    return scoped(auth, admin, async client => {
        await lifecycle.expirePending(client, { accountId: admin ? null : auth.userId });
        const { rows } = await client.query(
            `SELECT ${summaryColumns} FROM reservations r WHERE ($1 OR account_id=$2)
             ORDER BY r.created_at DESC,r.id LIMIT $3 OFFSET $4`, [admin, auth.userId, pageSize + 1, (page - 1) * pageSize]);
        return { reservations: rows.slice(0, pageSize).map(money), page, hasNext: rows.length > pageSize };
    });
}

async function detail(client, id, showTenantActions = true) {
    const { rows: [row] } = await client.query(
        `SELECT ${summaryColumns},
         CASE WHEN $2 AND status='PENDENTE' AND stage='SIGNATURES' THEN signing_url END AS signing_url,
         CASE WHEN $2 AND status='PENDENTE' AND stage='PAYMENT' THEN pix_payload END AS pix_payload
         FROM reservations r WHERE r.id=$1`, [id, showTenantActions]);
    const { rows: documents } = await client.query(
        `SELECT ${metadata} FROM reservation_documents WHERE reservation_id=$1 AND retired_at IS NULL
         ORDER BY created_at,id`, [id]);
    const { rows: history } = await client.query(
        `SELECT action,actor_id,document_id,created_at FROM reservation_events WHERE reservation_id=$1 ORDER BY id`, [id]);
    const missing = requiredKinds(row.holder_type, row.company_type).filter(kind => !documents.some(d => d.kind === kind));
    return { ...money(row), missing_documents: missing, documents, history };
}

async function get(auth, admin, reference) {
    return withReservation(auth, admin, reference, (client, row) => detail(client, row.id, !admin));
}

async function upload(auth, admin, id, kind, file) {
    return withReservation(auth, admin, id, async (client, row) => {
        if (!admin) {
            requireStage(row, 'DOCUMENTS');
            if (!requiredKinds(row.holder_type, row.company_type).includes(kind)) conflict('Documento não solicitado para este titular.');
            await archive.retire(client, id, kind, auth.userId);
        }
        return { id: await archive.attach(client, id, kind, admin ? 'ADMIN' : 'TENANT', auth.userId, file) };
    });
}

async function download(auth, admin, id, docId) {
    return withReservation(auth, admin, id, async client => {
        const { rows: [doc] } = await client.query(
            'SELECT * FROM reservation_documents WHERE reservation_id=$1 AND id=$2 AND retired_at IS NULL', [id, docId]);
        if (!doc) throw documentMissing();
        return { mime: doc.mime, name: archive.fileName(doc), content: await archive.bytes(doc) };
    });
}

async function approve(auth, id, reviewedIds) {
    return withReservation(auth, true, id, async (client, row) => {
        requireStage(row, 'DOCUMENTS');
        const { rows } = await client.query(
            'SELECT id,kind FROM reservation_documents WHERE reservation_id=$1 AND retired_at IS NULL', [id]);
        const required = requiredKinds(row.holder_type, row.company_type);
        if (!required.every(kind => rows.some(d => d.kind === kind))) {
            conflict('Anexe todos os documentos obrigatórios antes da aprovação.');
        }
        const currentIds = rows.filter(doc => required.includes(doc.kind)).map(doc => doc.id);
        if (currentIds.length !== reviewedIds.length || !currentIds.every(docId => reviewedIds.includes(docId))) {
            conflict('Os documentos mudaram. Confira as versões atuais antes de aprovar.');
        }
        await client.query("UPDATE reservations SET stage='CONTRACT' WHERE id=$1", [id]);
        await archive.record(client, id, 'DOCUMENTS_APPROVED', auth.userId);
    });
}

async function cancel(auth, admin, id) {
    return withReservation(auth, admin, id, async (client, row) => {
        if (!['PENDENTE', 'CONFIRMADO'].includes(row.status)) conflict('A reserva não pode ser cancelada neste status.');
        if (row.status === 'CONFIRMADO' && await lifecycle.rentalEnded(client, id)) {
            conflict('O prazo para cancelar terminou às 22h da última diária.');
        }
        if (!admin) {
            const { rows: [rentalDay] } = await client.query(
                `SELECT day FROM reservation_days WHERE reservation_id=$1
                 AND day <= ${localToday} LIMIT 1`, [id]);
            if (rentalDay) conflict('A partir do primeiro dia da reserva, solicite o cancelamento à administração.');
        }
        await lifecycle.cancelLocked(client, id, auth.userId, 'CANCELLED');
    });
}

async function complete(auth, id) {
    return withReservation(auth, true, id, async (client, row) => {
        if (row.status !== 'CONFIRMADO') conflict('Somente uma reserva confirmada pode ser concluída.');
        if (!await lifecycle.rentalEnded(client, id)) conflict('Aguarde as 22h da última diária para concluir.');
        await lifecycle.completeLocked(client, id, auth.userId);
    });
}

async function profileMetadata(client, userId, kind = null, company = null) {
    await lifecycle.expirePending(client, { accountId: userId });
    const { rows } = await client.query(
        `WITH files AS MATERIALIZED (
             SELECT kind,company AS cnpj,mime,octet_length(content) AS size_bytes,
                    encode(sha256(content),'hex') AS version
             FROM profile_documents WHERE user_id=$1 AND ($2::text IS NULL OR (kind=$2 AND company=$3))
         )
         SELECT f.*,EXISTS (
             SELECT 1 FROM reservations r JOIN reservation_documents d ON d.reservation_id=r.id
             WHERE r.account_id=$1 AND r.status IN ('PENDENTE','CONFIRMADO')
               AND (f.cnpj='' OR r.cnpj=f.cnpj) AND d.retired_at IS NULL
               AND d.kind=f.kind AND d.sha256=f.version
         ) AS in_use FROM files f ORDER BY f.kind,f.cnpj`, [userId, kind, company]);
    return rows;
}

function listProfile(auth) {
    return asUser(auth, client => profileMetadata(client, auth.userId));
}

function getProfileFile(auth, kind, company, version) {
    return asUser(auth, async client => {
        const { rows: [doc] } = await client.query(
            `SELECT mime,content FROM profile_documents WHERE user_id=$1 AND kind=$2 AND company=$3
             AND encode(sha256(content),'hex')=$4`, [auth.userId, kind, company, version]);
        if (!doc) throw documentMissing();
        return { mime: doc.mime, content: Buffer.from(doc.content) };
    });
}

async function putProfile(auth, kind, company, { mime, content }) {
    return asUser(auth, client => client.query(
        `INSERT INTO profile_documents (user_id,kind,company,mime,content) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (user_id,kind,company) DO UPDATE SET mime=excluded.mime, content=excluded.content`,
        [auth.userId, kind, company, mime, content]));
}

async function removeProfile(auth, kind, company, version) {
    // The exclusive account lock serializes this check with booking creation and document uploads.
    return asUser(auth, async client => {
        const [doc] = await profileMetadata(client, auth.userId, kind, company);
        if (version && doc?.version !== version) {
            throw new HttpError(412, 'DOCUMENT_CHANGED', 'O documento foi alterado. Confira a versão atual antes de remover.');
        }
        if (doc?.in_use) {
            throw new HttpError(409, 'DOCUMENT_IN_USE', 'Este documento está em uso em uma reserva pendente ou confirmada e não pode ser removido.');
        }
        await client.query('DELETE FROM profile_documents WHERE user_id=$1 AND kind=$2 AND company=$3',
            [auth.userId, kind, company]);
    }, true);
}

module.exports = { availability, create, quote, list, get, upload, download, approve, cancel, complete, listProfile,
    getProfileFile, putProfile, removeProfile, requireStage, conflict };
