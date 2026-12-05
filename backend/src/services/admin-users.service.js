const pool = require('../config/database');
const HttpError = require('../utils/http-error');
const withTransaction = require('../utils/with-transaction');
const checkIdentifiers = require('./user-identifiers.service');
const { discard: discardAvatar } = require('./avatar.service');

const USER_COLUMNS = 'id, name, email, phone, city, state, address, profession, avatar_url, ' +
    'cpf, birth_date, role, email_verified, account_status, created_at, updated_at';
const ADMIN_MFA_SQL = "(u.two_factor_method = 'EMAIL' OR (u.two_factor_method = 'TOTP' AND EXISTS (" +
    'SELECT 1 FROM user_totp t WHERE t.user_id = u.id AND t.verified_at IS NOT NULL)))';

const PAGE_SIZE = 25;
const LIST_USERS = `
    WITH admin_account AS (
        SELECT u.name,
               ${ADMIN_MFA_SQL} AS mfa_enabled
        FROM users u
        WHERE u.id = $1 AND u.role = 'ADMIN' AND u.email_verified
          AND u.account_status = 'ACTIVE' AND u.session_version = $5
    ), page_users AS (
        SELECT id, name, email, role, email_verified, account_status, created_at
        FROM users
        WHERE EXISTS (SELECT 1 FROM admin_account WHERE mfa_enabled)
          AND ($2 = '' OR strpos(lower(name), lower($2)) > 0 OR strpos(email, lower($2)) > 0)
        ORDER BY created_at DESC, id DESC
        LIMIT $3 OFFSET $4
    )
    SELECT json_build_object('name', admin.name) AS operator,
           admin.mfa_enabled,
           (SELECT json_build_object(
               'registered', count(*),
               'verified', count(*) FILTER (WHERE email_verified),
               'administrators', count(*) FILTER (WHERE role = 'ADMIN')
           ) FROM users WHERE admin.mfa_enabled) AS summary,
           COALESCE(
               (SELECT json_agg(json_build_object(
                   'id', id, 'name', name, 'email', email, 'role', role,
                   'emailVerified', email_verified, 'accountStatus', account_status
               ) ORDER BY created_at DESC, id DESC) FROM page_users),
               '[]'::json
           ) AS users
    FROM admin_account AS admin
`;

async function list(auth, page, search) {
    requireAdminSession(auth);
    const { rows: [result] } = await pool.query(LIST_USERS, [
        auth.userId, search, PAGE_SIZE + 1, (page - 1) * PAGE_SIZE, auth.sessionVersion
    ]);
    if (!result) {
        throw new HttpError(403, 'ADMIN_REQUIRED', 'O acesso é exclusivo de administradores.');
    }
    if (!result.mfa_enabled) {
        throw new HttpError(403, 'ADMIN_MFA_REQUIRED',
            'Ative a autenticação em dois fatores na sua conta e entre novamente.');
    }
    return {
        operator: result.operator,
        summary: result.summary,
        users: result.users.slice(0, PAGE_SIZE),
        page,
        hasNext: result.users.length > PAGE_SIZE
    };
}

function requireAdminSession(auth) {
    if (auth.role !== 'ADMIN') {
        throw new HttpError(403, 'ADMIN_REQUIRED', 'O acesso é exclusivo de administradores.');
    }
    if (!auth.mfaVerified) {
        throw new HttpError(403, 'ADMIN_MFA_REQUIRED', 'Entre novamente com a autenticação em dois fatores.');
    }
}

async function withAdmin(auth, work) {
    requireAdminSession(auth);
    return withTransaction(async (client) => {
        // Serialize admin mutations so an operator cannot lose access mid-operation.
        await client.query('SELECT pg_advisory_xact_lock(741226, 1)');
        const { rows: [operator] } = await client.query(
            `SELECT ${ADMIN_MFA_SQL} AS mfa_enabled FROM users u
             WHERE u.id = $1 AND u.role = 'ADMIN' AND u.email_verified
               AND u.account_status = 'ACTIVE' AND u.session_version = $2 FOR UPDATE`,
            [auth.userId, auth.sessionVersion]
        );
        if (!operator?.mfa_enabled) {
            throw new HttpError(403, 'ADMIN_REQUIRED', 'A sessão administrativa não está mais disponível.');
        }

        return work(client);
    });
}

async function withAdminTarget(auth, userId, work) {
    return withAdmin(auth, async (client) => {
        const { rows: [target] } = await client.query(
            `SELECT ${USER_COLUMNS}, ${ADMIN_MFA_SQL} AS mfa_enabled
             FROM users u WHERE u.id = $1 FOR UPDATE`, [userId]
        );
        if (!target) throw new HttpError(404, 'USER_NOT_FOUND', 'Usuário não encontrado.');
        return work(client, target);
    });
}

async function get(auth, userId) {
    return withAdminTarget(auth, userId, async (_client, target) => {
        const { mfa_enabled, ...user } = target;
        return user;
    });
}

async function updateProfile(auth, userId, profile) {
    return withAdminTarget(auth, userId, async (client, target) => {
        const emailChanged = profile.email !== undefined && profile.email !== target.email;
        if (emailChanged && target.role === 'ADMIN') {
            throw new HttpError(409, 'ADMIN_EMAIL_PROTECTED', 'Remova a permissão administrativa antes de alterar o e-mail desta conta.');
        }
        await checkIdentifiers(client, profile, userId);

        const entries = Object.entries(profile);
        // The profile validator only returns explicitly permitted column names.
        const assignments = entries.map(([column], index) => column + ' = $' + (index + 1));
        const values = entries.map(([, value]) => value);
        if (emailChanged) {
            assignments.push('email_verified = FALSE', 'session_version = session_version + 1');
            await client.query('DELETE FROM auth_tokens WHERE user_id = $1', [userId]);
        }
        values.push(userId);

        const { rows: [user] } = await client.query(
            `UPDATE users SET ${assignments.join(', ')} WHERE id = $${values.length} RETURNING ${USER_COLUMNS}`, values
        );
        return user;
    });
}

function protectOperator(auth, target) {
    if (auth.userId === target.id) {
        throw new HttpError(409, 'ADMIN_SELF_CHANGE', 'Peça a outro administrador para alterar as permissões ou o estado da sua conta ou para excluí-la.');
    }
}

async function updateAccess(auth, userId, { role, status }) {
    return withAdminTarget(auth, userId, async (client, target) => {
        protectOperator(auth, target);
        if (role === 'ADMIN' && (!target.email_verified || !target.mfa_enabled)) {
            throw new HttpError(409, 'ADMIN_ACCOUNT_NOT_READY', 'O usuário precisa confirmar o e-mail e ativar a autenticação em dois fatores.');
        }

        const nextRole = role ?? target.role;
        const nextStatus = status ?? target.account_status;
        const { rows: [user] } = await client.query(
            `UPDATE users SET role = $2::varchar, account_status = $3::varchar,
               session_version = session_version +
                   CASE WHEN role <> $2::varchar OR account_status <> $3::varchar THEN 1 ELSE 0 END
             WHERE id = $1 RETURNING ${USER_COLUMNS}`, [userId, nextRole, nextStatus]
        );
        return user;
    });
}

async function remove(auth, userId) {
    const avatarUrl = await withAdminTarget(auth, userId, async (client, target) => {
        protectOperator(auth, target);
        await client.query('DELETE FROM users WHERE id = $1', [userId]);
        return target.avatar_url;
    });
    await discardAvatar(avatarUrl);
}

module.exports = { withAdmin, list, get, updateProfile, updateAccess, remove };
