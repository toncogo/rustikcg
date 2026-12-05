// In-process interface for trusted provider adapters, after provider authentication and verification.
const pool = require('../config/database');
const withTransaction = require('../utils/with-transaction');
const HttpError = require('../utils/http-error');
const { uuid, file } = require('../utils/reservation-validation');
const { requireStage, conflict } = require('./reservations.service');
const lifecycle = require('./reservation-lifecycle.service');
const archive = require('./reservation-archive.service');

function reference(value) {
    if (typeof value !== 'string' || !value.trim() || value.length > 256 || /\p{C}/u.test(value)) {
        throw new HttpError(400, 'INVALID_PROVIDER_REFERENCE', 'A referência do provedor é inválida.');
    }
    return value;
}

async function pendingWork(stage, after = null) {
    if (!['CONTRACT', 'PIX'].includes(stage)) conflict('Etapa de integração inválida.');
    const { rows } = await pool.query(
        `SELECT id, tenant_id, tenant_name, cpf, holder_type, cnpj, company_type, gross_cents, coupon_code,
         discount_cents, total_cents, ${lifecycle.pendingDeadline} AS expires_at,
         ARRAY(SELECT day::text FROM reservation_days WHERE reservation_id=r.id ORDER BY day) AS dates
         FROM reservations r WHERE status='PENDENTE' AND ${lifecycle.pendingDeadline} > statement_timestamp()
         AND stage=$1 AND ($2::uuid IS NULL OR id>$2) ORDER BY id LIMIT 25`,
        [stage, after && uuid(after)]);
    return rows;
}

async function update(id, work) {
    return withTransaction(async client => {
        const { rows: [row] } = await client.query('SELECT * FROM reservations WHERE id=$1 FOR UPDATE', [uuid(id)]);
        if (!row) throw new HttpError(404, 'RESERVATION_NOT_FOUND', 'Reserva não encontrada.');
        if (row.status === 'PENDENTE' && await lifecycle.expirePending(client, { id })) row.status = 'CANCELADO';
        return work(client, row);
    });
}

async function contractReady(id, { contractRef, signingUrl, pdf }) {
    reference(contractRef);
    if (typeof signingUrl !== 'string' || signingUrl.length > 4096 || !URL.canParse(signingUrl)) {
        conflict('Endereço de assinatura inválido.');
    }
    const url = new URL(signingUrl);
    if (url.protocol !== 'https:' || url.username || url.password) conflict('Endereço de assinatura inválido.');
    const draft = file('application/pdf', pdf);
    return update(id, async (client, row) => {
        if (row.contract_ref === contractRef) return;
        requireStage(row, 'CONTRACT');
        await archive.attach(client, id, 'draft', 'CONTRACT', null, draft);
        await client.query("UPDATE reservations SET stage='SIGNATURES',contract_ref=$2,signing_url=$3 WHERE id=$1",
            [id, contractRef, url.href]);
        await archive.record(client, id, 'CONTRACT_READY');
    });
}

async function contractSigned(id, { contractRef, landlordSigned, tenantSigned, pdf }) {
    reference(contractRef);
    return update(id, async (client, row) => {
        if (row.contract_ref !== contractRef) conflict('O contrato não corresponde à reserva.');
        if (row.stage === 'PIX' || row.stage === 'PAYMENT' || row.stage === 'PAID') return;
        requireStage(row, 'SIGNATURES');
        if (landlordSigned !== true || tenantSigned !== true) return;
        await archive.attach(client, id, 'signed', 'CONTRACT', null, file('application/pdf', pdf));
        await archive.retire(client, id, 'draft', null);
        await client.query("UPDATE reservations SET stage='PIX',signing_url=NULL WHERE id=$1", [id]);
        await archive.record(client, id, 'BOTH_SIGNED');
    });
}

function matchAmount(row, amountCents, currency) {
    if (currency !== 'BRL' || !Number.isSafeInteger(amountCents) || amountCents !== Number(row.total_cents)) {
        conflict('O valor ou a moeda do pagamento diverge da reserva.');
    }
}

async function chargeCreated(id, { chargeRef, amountCents, currency, pixPayload }) {
    reference(chargeRef);
    if (typeof pixPayload !== 'string' || !pixPayload.trim() || pixPayload.length > 4096) conflict('Código Pix inválido.');
    return update(id, async (client, row) => {
        matchAmount(row, amountCents, currency);
        if (row.charge_ref === chargeRef) return;
        // A charge already issued by the provider may arrive just after local cancellation.
        if (row.stage !== 'PIX' || !['PENDENTE', 'CANCELADO'].includes(row.status)) conflict('Cobrança Pix indisponível nesta etapa.');
        await client.query("UPDATE reservations SET stage='PAYMENT',charge_ref=$2,pix_payload=$3 WHERE id=$1",
            [id, chargeRef, row.status === 'PENDENTE' ? pixPayload : null]);
        await archive.record(client, id, 'CHARGE_REGISTERED');
    });
}

async function paymentSettled(id, { chargeRef, paymentRef, amountCents, currency, receipt }) {
    reference(chargeRef);
    reference(paymentRef);
    return update(id, async (client, row) => {
        matchAmount(row, amountCents, currency);
        if (row.charge_ref !== chargeRef) conflict('O pagamento não corresponde à cobrança desta reserva.');
        if (row.payment_ref === paymentRef) return;
        if (row.stage !== 'PAYMENT' || !['PENDENTE', 'CANCELADO'].includes(row.status)) conflict('Pagamento inesperado para esta reserva.');
        await archive.attach(client, id, 'payment', 'PIX', null, file(receipt?.mime, receipt?.content));
        const cancelled = row.status === 'CANCELADO';
        await client.query("UPDATE reservations SET stage='PAID',status=$2,payment_ref=$3,pix_payload=NULL WHERE id=$1",
            [id, cancelled ? 'CANCELADO' : 'CONFIRMADO', paymentRef]);
        await archive.record(client, id, cancelled ? 'PAYMENT_AFTER_CANCELLATION' : 'PAYMENT_CONFIRMED');
    });
}

module.exports = { pendingWork, contractReady, contractSigned, chargeCreated, paymentSettled };
