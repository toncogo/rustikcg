const argon2 = require('argon2');
const jwt = require('jsonwebtoken');
const pool = require('../config/database');
const withTransaction = require('../utils/with-transaction');
const mfa = require('./mfa.service');
const env = require('../config/env');
const HttpError = require('../utils/http-error');
const checkIdentifiers = require('./user-identifiers.service');
const { hashToken, issueToken } = require('./token.service');
const { sendTokenEmail } = require('./email.service');

const MAX_TOKEN_ATTEMPTS = 5;
const INVALID_TOKEN_MESSAGE = 'Código inválido ou expirado.';
const ARGON2_OPTIONS = Object.freeze({
  type: argon2.argon2id,
  memoryCost: 19456,
  timeCost: 2,
  parallelism: 1
});
let dummyPasswordHashPromise;

function getDummyPasswordHash() {
  if (!dummyPasswordHashPromise) {
    dummyPasswordHashPromise = argon2.hash('rustikcg-dummy-login-password', ARGON2_OPTIONS);
  }
  return dummyPasswordHashPromise;
}

async function deliverToken(message) {
  try {
    await sendTokenEmail(message);
  } catch (error) {
    console.error('Falha no envio de e-mail:', error.code || 'SMTP_ERROR');
    throw new HttpError(503, 'EMAIL_DELIVERY_FAILED', 'Não foi possível enviar o e-mail agora. Tente novamente em instantes.');
  }
}

async function register(input) {
  const passwordHash = await argon2.hash(input.password, ARGON2_OPTIONS);

  const delivery = await withTransaction(async (client) => {
    await checkIdentifiers(client, input);

    const inserted = await client.query(
      'INSERT INTO users (name, email, password_hash, phone, city, state, address, profession, cpf, birth_date) ' +
      'VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) ' +
      'RETURNING id, name, email',
      [input.name, input.email, passwordHash, input.phone, input.city, input.state, input.address,
        input.profession, input.cpf, input.birth_date]
    );
    const user = inserted.rows[0];

    const { token } = await issueToken(client, user.id, 'EMAIL_VERIFICATION');
    return { to: user.email, name: user.name, token, type: 'EMAIL_VERIFICATION' };
  });

  if (delivery) await deliverToken(delivery);
}

async function login(input) {
  const result = await pool.query(
    'SELECT id, name, email, password_hash, role, email_verified FROM users WHERE email = $1',
    [input.email]
  );
  const user = result.rows[0];
  const passwordHash = user ? user.password_hash : await getDummyPasswordHash();
  const validPassword = await argon2.verify(passwordHash, input.password);
  if (!user || !validPassword) {
    throw new HttpError(401, 'INVALID_CREDENTIALS', 'E-mail ou senha incorretos.');
  }
  if (!user.email_verified) {
    throw new HttpError(403, 'EMAIL_NOT_VERIFIED', 'Confirme seu e-mail antes de entrar. Você pode reenviar o código na tela de confirmação.');
  }

  const challenge = await withTransaction(async (client) => {
    const currentUser = await mfa.lockUser(client, user.id);
    if (!currentUser || !currentUser.email_verified) {
      throw new HttpError(403, 'EMAIL_NOT_VERIFIED', 'Confirme seu e-mail antes de entrar.');
    }
    if (currentUser.email !== input.email || currentUser.password_hash !== user.password_hash) {
      throw new HttpError(401, 'INVALID_CREDENTIALS', 'E-mail ou senha incorretos.');
    }
    if (currentUser.account_status !== 'ACTIVE') {
      throw new HttpError(403, 'ACCOUNT_INACTIVE', 'Esta conta está desativada ou bloqueada.');
    }
    const method = currentUser.two_factor_method;
    if (method === 'NONE') return { sessionJwt: createSessionJwt(currentUser) };

    if (method === 'EMAIL') {
      const { id, token } = await issueToken(client, currentUser.id, 'LOGIN_OTP');
      return {
        method,
        mfaToken: mfa.signChallenge(currentUser, method, id),
        delivery: { to: currentUser.email, name: currentUser.name, token, type: 'LOGIN_OTP' }
      };
    }
    return { method, mfaToken: mfa.signChallenge(currentUser, method) };
  });

  if (challenge.delivery) await deliverToken(challenge.delivery);
  const { sessionJwt, method, mfaToken } = challenge;
  return { sessionJwt, method, mfaToken };
}

async function consumeEmailVerification(email, suppliedToken) {
  const type = 'EMAIL_VERIFICATION';
  return withTransaction(async (client) => {
    const userResult = await client.query(
      "SELECT id, email_verified, two_factor_method, session_version FROM users " +
      "WHERE email = $1 AND account_status = 'ACTIVE' FOR UPDATE",
      [email]
    );
    const user = userResult.rows[0];
    if (!user || user.email_verified) return { invalid: true };

    const tokenHash = hashToken(user.id, type, suppliedToken);
    const tokenResult = await client.query(
      'SELECT id FROM auth_tokens ' +
      'WHERE user_id = $1 AND type = $2 AND token_hash = $3 ' +
      'AND used_at IS NULL AND expires_at > NOW() AND attempts < $4 ' +
      'FOR UPDATE',
      [user.id, type, tokenHash, MAX_TOKEN_ATTEMPTS]
    );

    if (!tokenResult.rows[0]) {
      await client.query(
        'UPDATE auth_tokens ' +
        'SET attempts = attempts + 1, ' +
        'used_at = CASE WHEN attempts + 1 >= $3 THEN NOW() ELSE used_at END ' +
        'WHERE user_id = $1 AND type = $2 AND used_at IS NULL ' +
        'AND expires_at > NOW() AND attempts < $3',
        [user.id, type, MAX_TOKEN_ATTEMPTS]
      );
      return { invalid: true };
    }

    await client.query(
      'UPDATE auth_tokens SET used_at = NOW() WHERE id = $1 AND used_at IS NULL',
      [tokenResult.rows[0].id]
    );
    await client.query('UPDATE users SET email_verified = TRUE WHERE id = $1', [user.id]);
    return { invalid: false, user };
  });
}

async function verifyEmail(input) {
  const result = await consumeEmailVerification(input.email, input.token);
  if (result.invalid) {
    throw new HttpError(400, 'TOKEN_INVALID', INVALID_TOKEN_MESSAGE);
  }
  return result.user.two_factor_method === 'NONE' ? createSessionJwt(result.user) : null;
}

function createSessionJwt(user, mfaVerified = false) {
  return jwt.sign(
    { sessionVersion: user.session_version, mfaVerified },
    env.jwtSecret,
    {
      algorithm: 'HS256',
      subject: user.id,
      expiresIn: env.jwtExpiresIn,
      issuer: 'rustikcg-api',
      audience: 'rustikcg-web'
    }
  );
}

async function verifyLogin(input) {
  const challenge = mfa.verifyChallenge(input.mfaToken);
  const result = await withTransaction(async (client) => {
    const user = await mfa.lockUser(client, challenge.sub);
    if (!user || !user.email_verified || user.account_status !== 'ACTIVE' ||
        user.session_version !== challenge.sessionVersion || user.two_factor_method !== challenge.method) return null;

    const valid = challenge.method === 'EMAIL'
      ? await mfa.verifyEmailOtp(client, user.id, challenge.otpId, input.code)
      : await mfa.verifyTotpLogin(client, user.id, input.code);
    return valid ? user : null;
  });
  if (!result) throw new HttpError(401, 'MFA_CODE_INVALID', INVALID_TOKEN_MESSAGE);
  return createSessionJwt(result, true);
}

async function resendToken(input) {
  const delivery = await withTransaction(async (client) => {
    const userResult = await client.query(
      "SELECT id, name, email, email_verified FROM users WHERE email = $1 AND account_status = 'ACTIVE' FOR UPDATE",
      [input.email]
    );
    const user = userResult.rows[0];
    if (!user) return null;
    if (input.type === 'EMAIL_VERIFICATION' && user.email_verified) return null;

    const latest = await client.query(
      'SELECT created_at FROM auth_tokens ' +
      'WHERE user_id = $1 AND type = $2 ORDER BY created_at DESC LIMIT 1 FOR UPDATE',
      [user.id, input.type]
    );
    const prior = latest.rows[0];

    if (prior && new Date(prior.created_at).getTime() > Date.now() - 60 * 1000) {
      return null;
    }

    const { token } = await issueToken(client, user.id, input.type);
    return { to: user.email, name: user.name, token, type: input.type };
  });

  if (delivery) await deliverToken(delivery);
}

module.exports = { register, login, verifyEmail, verifyLogin, resendToken, createSessionJwt };
