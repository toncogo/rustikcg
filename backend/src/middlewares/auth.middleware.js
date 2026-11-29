const jwt = require('jsonwebtoken');
const env = require('../config/env');
const pool = require('../config/database');

module.exports = async function authenticate(req, res, next) {
  const token = req.cookies[env.cookieName];
  if (!token) {
    return res.status(401).json({ error: 'UNAUTHENTICATED', message: 'Faça login para continuar.' });
  }

  let payload;
  try {
    payload = jwt.verify(token, env.jwtSecret, {
      algorithms: ['HS256'],
      issuer: 'rustikcg-api',
      audience: 'rustikcg-web'
    });
    if (typeof payload.sub !== 'string') throw new Error('Invalid session subject.');
  } catch {
    return res.status(401).json({ error: 'UNAUTHENTICATED', message: 'Sua sessão expirou. Entre novamente.' });
  }

  try {
    const { rows: [user] } = await pool.query(
      "SELECT role, session_version FROM users WHERE id = $1 AND email_verified AND account_status = 'ACTIVE'",
      [payload.sub]
    );
    if (!user || user.session_version !== (payload.sessionVersion ?? 0)) {
      return res.status(401).json({ error: 'UNAUTHENTICATED', message: 'Sua sessão expirou. Entre novamente.' });
    }

    req.auth = {
      userId: payload.sub,
      role: user.role,
      sessionVersion: user.session_version,
      mfaVerified: payload.mfaVerified === true
    };
    return next();
  } catch (error) {
    return next(error);
  }
};