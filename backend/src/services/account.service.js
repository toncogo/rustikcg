const crypto = require('node:crypto');
const argon2 = require('argon2');
const pool = require('../config/database');
const withTransaction = require('../utils/with-transaction');
const HttpError = require('../utils/http-error');
const checkIdentifiers = require('./user-identifiers.service');
const mfa = require('./mfa.service');
const { createSessionJwt } = require('./auth.service');
const { hashToken } = require('./token.service');
const { sendTokenEmail } = require('./email.service');

const PUBLIC_COLUMNS = 'id, name, email, cpf, phone, city, state, address, profession, avatar_url, ' +
    "to_char(birth_date, 'YYYY-MM-DD') AS birth_date, role, account_status, email_verified, " +
    'two_factor_method, created_at, updated_at, password_changed_at';

async function getProfile(auth, client = pool) {
    const { rows: [user] } = await client.query(
        `SELECT ${PUBLIC_COLUMNS} FROM users WHERE id = $1 AND session_version = $2
         AND account_status = 'ACTIVE' AND email_verified`, [auth.userId, auth.sessionVersion]
    );
    if (!user) throw new HttpError(401, 'UNAUTHENTICATED', 'Faça login para continuar.');
    return user;
}

async function lockAccount(client, auth) {
    const user = await mfa.lockUser(client, auth.userId);
    if (!user || user.account_status !== 'ACTIVE' || !user.email_verified ||
        user.session_version !== auth.sessionVersion) {
        throw new HttpError(401, 'UNAUTHENTICATED', 'Sua sessão expirou. Entre novamente.');
    }
    return user;
}

async function requirePassword(user, password) {
    if (!await argon2.verify(user.password_hash, password)) {
        throw new HttpError(400, 'INVALID_PASSWORD', 'A senha atual está incorreta.');
    }
}

async function updateProfile(auth, profile) {
    return withTransaction(async (client) => {
        await lockAccount(client, auth);
        await checkIdentifiers(client, profile, auth.userId);
        // Only the boundary validator can supply these permitted column names.
        const entries = Object.entries(profile);
        const assignments = entries.map(([key], index) => key + ' = $' + (index + 1));
        const values = entries.map(([, value]) => value);
        values.push(auth.userId);
        await client.query(`UPDATE users SET ${assignments.join(', ')} WHERE id = $${values.length}`, values);
        return getProfile(auth, client);
    });
}

async function revokeChallenges(client, userId) {
    await client.query('DELETE FROM auth_tokens WHERE user_id = $1', [userId]);
    await client.query('DELETE FROM user_email_changes WHERE user_id = $1', [userId]);
}

async function changePassword(auth, { currentPassword, newPassword }) {
    return withTransaction(async (client) => {
        const user = await lockAccount(client, auth);
        await requirePassword(user, currentPassword);
        const hash = await argon2.hash(newPassword, {
            type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1
        });
        await client.query(
            'UPDATE users SET password_hash = $2, password_changed_at = clock_timestamp(), ' +
            'session_version = session_version + 1 WHERE id = $1', [user.id, hash]
        );
        await revokeChallenges(client, user.id);
        const updatedAuth = { ...auth, sessionVersion: user.session_version + 1 };
        return {
            user: await getProfile(updatedAuth, client),
            sessionJwt: createSessionJwt({ id: user.id, session_version: updatedAuth.sessionVersion }, auth.mfaVerified)
        };
    });
}

function emailCode() {
    return String(crypto.randomInt(0, 1000000)).padStart(6, '0');
}

function codeHash(userId, challengeId, stage, code) {
    return hashToken(userId, 'EMAIL_CHANGE_' + stage + ':' + challengeId, code);
}

function matchesCode(userId, change, stage, code) {
    const stored = Buffer.from((stage === 'OLD' ? change.old_code_hash : change.new_code_hash) || '', 'hex');
    const supplied = Buffer.from(codeHash(userId, change.id, stage, code), 'hex');
    return stored.length === supplied.length && crypto.timingSafeEqual(stored, supplied);
}

async function deliverCode(to, name, token, type) {
    try {
        await sendTokenEmail({ to, name, token, type });
    } catch {
        throw new HttpError(503, 'EMAIL_DELIVERY_FAILED', 'Não foi possível enviar o e-mail. Tente novamente em instantes.');
    }
}

function requireRegularAccount(user) {
    if (user.role === 'ADMIN') {
        throw new HttpError(409, 'ADMIN_EMAIL_PROTECTED',
            'Peça a outro administrador para remover sua permissão administrativa antes de alterar o e-mail.');
    }
}

async function startEmailChange(auth, { email, method, password }) {
    return withTransaction(async (client) => {
        const user = await lockAccount(client, auth);
        requireRegularAccount(user);
        await requirePassword(user, password);
        if (email === user.email) throw new HttpError(400, 'EMAIL_UNCHANGED', 'Informe um e-mail diferente do atual.');
        await checkIdentifiers(client, { email }, user.id);
        const { rows: [previous] } = await client.query(
            'SELECT created_at > clock_timestamp() - INTERVAL \'60 seconds\' AS recent ' +
            'FROM user_email_changes WHERE user_id = $1', [user.id]
        );
        if (previous?.recent) throw new HttpError(429, 'EMAIL_CHANGE_COOLDOWN', 'Aguarde 60 segundos antes de iniciar outra solicitação.');

        let totpVerifiedAt = null;
        if (method === 'TOTP') {
            const { rows: [totp] } = await client.query('SELECT verified_at FROM user_totp WHERE user_id = $1', [user.id]);
            if (user.two_factor_method !== 'TOTP' || !totp?.verified_at || !auth.mfaVerified) {
                throw new HttpError(403, 'TOTP_REQUIRED',
                    'Use o e-mail antigo ou entre novamente com seu aplicativo autenticador já ativado.');
            }
            totpVerifiedAt = totp.verified_at;
        }
        const id = crypto.randomUUID();
        const code = method === 'EMAIL' ? emailCode() : null;
        await client.query('DELETE FROM user_email_changes WHERE user_id = $1', [user.id]);
        const { rows: [change] } = await client.query(
            `INSERT INTO user_email_changes
             (user_id, id, old_email, new_email, session_version, method, totp_verified_at, old_code_hash, expires_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, clock_timestamp() + INTERVAL '15 minutes')
             RETURNING expires_at`,
            [user.id, id, user.email, email, user.session_version, method, totpVerifiedAt,
                code ? codeHash(user.id, id, 'OLD', code) : null]
        );
        // SMTP failure rolls back the challenge, allowing the user to retry safely.
        if (code) await deliverCode(user.email, user.name, code, 'EMAIL_CHANGE_OLD');
        return { challengeId: id, method, expiresAt: change.expires_at };
    });
}

async function lockEmailChange(client, auth, challengeId) {
    const user = await lockAccount(client, auth);
    requireRegularAccount(user);
    const { rows: [change] } = await client.query(
        'SELECT * FROM user_email_changes WHERE user_id = $1 AND id = $2 AND expires_at > clock_timestamp() FOR UPDATE',
        [user.id, challengeId]
    );
    if (!change || change.session_version !== user.session_version || change.old_email !== user.email) {
        throw new HttpError(400, 'EMAIL_CHANGE_EXPIRED', 'A solicitação expirou. Inicie novamente a alteração de e-mail.');
    }
    if (change.method === 'TOTP') {
        const { rows: [totp] } = await client.query(
            'SELECT user_id FROM user_totp WHERE user_id = $1 AND verified_at = $2', [user.id, change.totp_verified_at]
        );
        if (user.two_factor_method !== 'TOTP' || !totp || !auth.mfaVerified) {
            throw new HttpError(400, 'EMAIL_CHANGE_EXPIRED', 'O método de segurança mudou. Inicie novamente a alteração de e-mail.');
        }
    }
    return { user, change };
}

async function verifyEmailChange(auth, { challengeId, code }) {
    const result = await withTransaction(async (client) => {
        const { user, change } = await lockEmailChange(client, auth, challengeId);
        if (change.old_confirmed_at) {
            throw new HttpError(409, 'EMAIL_ALREADY_AUTHORIZED', 'Confirme o código enviado para o novo e-mail.');
        }
        if (change.old_attempts >= 5) return false;
        const valid = change.method === 'EMAIL'
            ? matchesCode(user.id, change, 'OLD', code)
            : await mfa.verifyTotpLogin(client, user.id, code);
        if (!valid) {
            await client.query('UPDATE user_email_changes SET old_attempts = old_attempts + 1 WHERE user_id = $1', [user.id]);
            return false;
        }
        const newCode = emailCode();
        await client.query(
            'UPDATE user_email_changes SET old_confirmed_at = clock_timestamp(), new_code_hash = $2 WHERE user_id = $1',
            [user.id, codeHash(user.id, change.id, 'NEW', newCode)]
        );
        await deliverCode(change.new_email, user.name, newCode, 'EMAIL_CHANGE_NEW');
        return true;
    });
    // Keep failed attempts committed before reporting an error.
    if (!result) throw new HttpError(400, 'EMAIL_CHANGE_CODE_INVALID', 'Código inválido, já utilizado ou limite de tentativas atingido.');
}

async function finishEmailChange(auth, { challengeId, code }) {
    const result = await withTransaction(async (client) => {
        const { user, change } = await lockEmailChange(client, auth, challengeId);
        if (!change.old_confirmed_at) {
            throw new HttpError(403, 'EMAIL_AUTHORIZATION_REQUIRED', 'Confirme primeiro o e-mail antigo ou o aplicativo autenticador.');
        }
        if (change.new_attempts >= 5) return null;
        if (!matchesCode(user.id, change, 'NEW', code)) {
            await client.query('UPDATE user_email_changes SET new_attempts = new_attempts + 1 WHERE user_id = $1', [user.id]);
            return null;
        }
        await checkIdentifiers(client, { email: change.new_email }, user.id);
        await client.query(
            'UPDATE users SET email = $2, email_verified = TRUE, session_version = session_version + 1 WHERE id = $1',
            [user.id, change.new_email]
        );
        await revokeChallenges(client, user.id);
        const updatedAuth = { ...auth, sessionVersion: user.session_version + 1 };
        return {
            user: await getProfile(updatedAuth, client),
            sessionJwt: createSessionJwt({ id: user.id, session_version: updatedAuth.sessionVersion }, auth.mfaVerified)
        };
    });
    if (!result) throw new HttpError(400, 'EMAIL_CHANGE_CODE_INVALID', 'Código inválido ou limite de tentativas atingido.');
    return result;
}

async function cancelEmailChange(auth, { challengeId }) {
    await withTransaction(async (client) => {
        await lockAccount(client, auth);
        await client.query(
            'UPDATE user_email_changes SET expires_at = clock_timestamp() WHERE user_id = $1 AND id = $2 AND session_version = $3',
            [auth.userId, challengeId, auth.sessionVersion]
        );
    });
}

module.exports = {
    getProfile, lockAccount, updateProfile, changePassword, startEmailChange,
    verifyEmailChange, finishEmailChange, cancelEmailChange
};
