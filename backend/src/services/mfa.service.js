const crypto = require('node:crypto');
const argon2 = require('argon2');
const jwt = require('jsonwebtoken');
const { generateSecret, generateURI, verify } = require('otplib');
const qrcode = require('qrcode');
const pool = require('../config/database');
const env = require('../config/env');
const HttpError = require('../utils/http-error');
const withTransaction = require('../utils/with-transaction');
const { hashToken } = require('./token.service');

const CHALLENGE_OPTIONS = { issuer: 'rustikcg-api', audience: 'rustikcg-mfa' };
const TOTP_STEP_SECONDS = 30;

function signChallenge({ id, session_version: sessionVersion }, method, otpId) {
    return jwt.sign({ sessionVersion, purpose: 'mfa_pending', method, otpId }, env.jwtMfaSecret, {
        ...CHALLENGE_OPTIONS,
        subject: id,
        algorithm: 'HS256',
        expiresIn: '5m'
    });
}

function verifyChallenge(token) {
    try {
        const payload = jwt.verify(token, env.jwtMfaSecret, {
            ...CHALLENGE_OPTIONS,
            algorithms: ['HS256']
        });
        if (payload.purpose === 'mfa_pending' &&
            ['EMAIL', 'TOTP'].includes(payload.method) && typeof payload.sub === 'string') {
            return payload;
        }
    } catch (error) {
        if (!(error instanceof jwt.JsonWebTokenError)) throw error;
    }
    throw new HttpError(401, 'MFA_CHALLENGE_INVALID', 'A verificação expirou. Volte e entre novamente.');
}

async function lockUser(client, userId) {
    const result = await client.query(
        'SELECT id, name, email, password_hash, role, email_verified, two_factor_method, account_status, session_version ' +
        'FROM users WHERE id = $1 FOR UPDATE', [userId]
    );
    return result.rows[0];
}

async function verifyEmailOtp(client, userId, otpId, code) {
    const result = await client.query(
        "SELECT id, token_hash, attempts FROM auth_tokens WHERE user_id = $1 AND type = 'LOGIN_OTP' " +
        'AND used_at IS NULL AND expires_at > clock_timestamp() ' +
        'ORDER BY created_at DESC, id DESC LIMIT 1 FOR UPDATE', [userId]
    );
    const otp = result.rows[0];
    if (!otp || otp.id !== otpId || otp.attempts >= 5) return false;

    const actual = Buffer.from(otp.token_hash, 'hex');
    const expected = Buffer.from(hashToken(userId, 'LOGIN_OTP', code), 'hex');
    if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
        await client.query('UPDATE auth_tokens SET attempts = attempts + 1 WHERE id = $1', [otp.id]);
        return false;
    }
    await client.query('UPDATE auth_tokens SET used_at = NOW() WHERE id = $1', [otp.id]);
    return true;
}

function encryptSecret(userId, secret) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', env.totpEncryptionKey, iv);
    cipher.setAAD(Buffer.from(userId));
    const ciphertext = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
    return [iv, cipher.getAuthTag(), ciphertext].map(part => part.toString('base64')).join('.');
}

function decryptSecret(userId, encrypted) {
    const [iv, tag, ciphertext] = encrypted.split('.').map(part => Buffer.from(part, 'base64'));
    const decipher = crypto.createDecipheriv('aes-256-gcm', env.totpEncryptionKey, iv);
    decipher.setAAD(Buffer.from(userId));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

async function matchTotpStep(userId, encrypted, code) {
    const result = await verify({
        secret: decryptSecret(userId, encrypted),
        token: code,
        period: TOTP_STEP_SECONDS,
        epochTolerance: TOTP_STEP_SECONDS
    });
    return result.valid ? result.timeStep : null;
}

async function verifyTotpLogin(client, userId, code) {
    const { rows: [totp] } = await client.query(
        'SELECT secret_enc, last_step FROM user_totp WHERE user_id = $1 AND verified_at IS NOT NULL FOR UPDATE',
        [userId]
    );
    if (!totp) return false;

    const step = await matchTotpStep(userId, totp.secret_enc, code);
    if (step === null || (totp.last_step !== null && step <= Number(totp.last_step))) return false;

    await client.query('UPDATE user_totp SET last_step = $2, updated_at = NOW() WHERE user_id = $1', [userId, step]);
    return true;
}

async function status(userId) {
    const { rows: [user] } = await pool.query(
        'SELECT u.two_factor_method AS method, u.email_verified AS "emailVerified", ' +
        '(t.verified_at IS NOT NULL) AS "totpConfigured" FROM users u ' +
        'LEFT JOIN user_totp t ON t.user_id = u.id WHERE u.id = $1',
        [userId]
    );
    if (!user) throw new HttpError(401, 'UNAUTHENTICATED', 'Faça login para continuar.');
    return user;
}

async function requirePassword(user, password) {
    if (!user || user.account_status !== 'ACTIVE' || !await argon2.verify(user.password_hash, password)) {
        throw new HttpError(401, 'INVALID_PASSWORD', 'A senha atual está incorreta.');
    }
}

async function changeMethod(userId, { method, password }) {
    await withTransaction(async (client) => {
        const user = await lockUser(client, userId);
        await requirePassword(user, password);
        if (method === 'NONE' && user.role === 'ADMIN') {
            throw new HttpError(403, 'ADMIN_MFA_REQUIRED', 'Administradores precisam manter a autenticação em dois fatores ativa.');
        }
        if (method === 'EMAIL' && !user.email_verified) {
            throw new HttpError(400, 'EMAIL_NOT_VERIFIED', 'Confirme seu e-mail antes de ativar este método.');
        }

        await client.query('DELETE FROM user_totp WHERE user_id = $1', [userId]);
        if (method !== user.two_factor_method) {
            await client.query('UPDATE users SET two_factor_method = $2 WHERE id = $1', [userId, method]);
            await client.query(
                "UPDATE auth_tokens SET used_at = NOW() WHERE user_id = $1 AND type = 'LOGIN_OTP' AND used_at IS NULL",
                [userId]
            );
        }
    });
}

async function setupTotp(userId, { password }) {
    return withTransaction(async (client) => {
        const user = await lockUser(client, userId);
        await requirePassword(user, password);
        if (user.two_factor_method === 'TOTP') {
            throw new HttpError(409, 'TOTP_ALREADY_ENABLED', 'Altere o método atual antes de configurar outro autenticador.');
        }

        const manualEntryKey = generateSecret();
        const uri = generateURI({ issuer: 'RustikCG', label: user.email, secret: manualEntryKey });
        const qrCodeDataUrl = await qrcode.toDataURL(uri);
        await client.query(
            'INSERT INTO user_totp (user_id, secret_enc) VALUES ($1, $2) ON CONFLICT (user_id) DO UPDATE ' +
            'SET secret_enc = EXCLUDED.secret_enc, last_step = NULL, verified_at = NULL, updated_at = NOW()',
            [userId, encryptSecret(userId, manualEntryKey)]
        );
        return { qrCodeDataUrl, manualEntryKey };
    });
}

async function confirmTotp(userId, { code }) {
    await withTransaction(async (client) => {
        const user = await lockUser(client, userId);
        if (!user || user.account_status !== 'ACTIVE') throw new HttpError(401, 'UNAUTHENTICATED', 'Faça login para continuar.');

        const { rows: [pending] } = await client.query(
            'SELECT secret_enc FROM user_totp WHERE user_id = $1 AND verified_at IS NULL FOR UPDATE', [userId]
        );
        if (!pending) throw new HttpError(400, 'TOTP_SETUP_REQUIRED', 'Inicie a configuração do autenticador.');
        const step = await matchTotpStep(userId, pending.secret_enc, code);
        if (step === null) throw new HttpError(401, 'MFA_CODE_INVALID', 'Código inválido ou expirado.');

        await client.query(
            'UPDATE user_totp SET verified_at = NOW(), last_step = $2, updated_at = NOW() WHERE user_id = $1',
            [userId, step]
        );
        await client.query("UPDATE users SET two_factor_method = 'TOTP' WHERE id = $1", [userId]);
        await client.query(
            "UPDATE auth_tokens SET used_at = NOW() WHERE user_id = $1 AND type = 'LOGIN_OTP' AND used_at IS NULL",
            [userId]
        );
    });
}

module.exports = {
    signChallenge, verifyChallenge, lockUser, verifyEmailOtp, verifyTotpLogin,
    status, changeMethod, setupTotp, confirmTotp
};
