const pool = require('../config/database');
const withTransaction = require('../utils/with-transaction');
const checkIdentifiers = require('../services/user-identifiers.service');
const adminUsers = require('../services/admin-users.service');
const { validateProfile } = require('../utils/validation');
const HttpError = require('../utils/http-error');

const PUBLIC_USER_COLUMNS =
  'id, name, email, phone, city, state, address, profession, avatar_url, role, email_verified, created_at, updated_at';
const PROFILE_COLUMN_MAP = Object.freeze({
  name: 'name',
  phone: 'phone',
  city: 'city',
  state: 'state',
  address: 'address',
  profession: 'profession',
  avatar_url: 'avatar_url'
});

async function getMe(req, res) {
  const result = await pool.query(
    'SELECT ' + PUBLIC_USER_COLUMNS + ' FROM users WHERE id = $1 AND account_status = $2',
    [req.auth.userId, 'ACTIVE']
  );
  if (!result.rows[0]) {
    throw new HttpError(401, 'UNAUTHENTICATED', 'Faça login para continuar.');
  }
  res.status(200).json({ user: result.rows[0] });
}

async function updateMe(req, res) {
  const profile = validateProfile(req.body);
  const entries = Object.entries(profile);
  const assignments = entries.map(([key], index) =>
    PROFILE_COLUMN_MAP[key] + ' = $' + (index + 1)
  );
  const values = entries.map(([, value]) => value);
  values.push(req.auth.userId, req.auth.sessionVersion);
  const result = await withTransaction(async (client) => {
    await client.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [req.auth.userId]);
    await checkIdentifiers(client, profile, req.auth.userId);
    return client.query(
      'UPDATE users SET ' + assignments.join(', ') + ', updated_at = NOW() WHERE id = $' + (values.length - 1) +
      " AND session_version = $" + values.length + " AND account_status = 'ACTIVE' RETURNING " + PUBLIC_USER_COLUMNS,
      values
    );
  });
  if (!result.rows[0]) {
    throw new HttpError(401, 'UNAUTHENTICATED', 'Faça login para continuar.');
  }
  res.status(200).json({ user: result.rows[0], message: 'Perfil atualizado.' });
}

async function listAdminUsers(req, res) {
    res.set('Cache-Control', 'no-store');
    const { page = '1', q = '' } = req.query;
    if (typeof page !== 'string' || !/^[1-9]\d{0,9}$/u.test(page) || Number(page) > 4294967295) {
        throw new HttpError(400, 'INVALID_PAGE', 'Informe um número de página válido.');
    }
    if (typeof q !== 'string' || q.length > 254 || /\p{C}/u.test(q)) {
        throw new HttpError(400, 'INVALID_SEARCH', 'Informe uma busca válida de até 254 caracteres.');
    }

    const result = await adminUsers.list(req.auth, Number(page), q.normalize('NFC').trim());
    res.json(result);
}

function adminTarget(req, res) {
    res.set('Cache-Control', 'no-store');
    const { userId } = req.params;
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(userId)) {
        throw new HttpError(400, 'INVALID_USER_ID', 'Informe um identificador de usuário válido.');
    }
    return userId.toLowerCase();
}

async function getAdminUser(req, res) {
    const user = await adminUsers.get(req.auth, adminTarget(req, res));
    res.json({ user });
}

async function updateAdminProfile(req, res) {
    const userId = adminTarget(req, res);
    const profile = validateProfile(req.body, { administrative: true });
    const user = await adminUsers.updateProfile(req.auth, userId, profile);
    res.json({ user });
}

async function updateAdminAccess(req, res) {
    const userId = adminTarget(req, res);
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new HttpError(400, 'VALIDATION_ERROR', 'Informe um objeto JSON com o papel ou o estado da conta.');
    }

    const keys = Object.keys(body);
    if (!keys.length || keys.some(key => !['role', 'status'].includes(key)) ||
        ('role' in body && !['USER', 'ADMIN'].includes(body.role)) ||
        ('status' in body && !['ACTIVE', 'DISABLED', 'BLOCKED'].includes(body.status))) {
        throw new HttpError(400, 'VALIDATION_ERROR', 'Informe um papel ou estado de conta válido.');
    }
    const user = await adminUsers.updateAccess(req.auth, userId, body);
    res.json({ user });
}

async function deleteAdminUser(req, res) {
    await adminUsers.remove(req.auth, adminTarget(req, res));
    res.status(204).end();
}

module.exports = {
    getMe, updateMe, listAdminUsers, getAdminUser, updateAdminProfile, updateAdminAccess, deleteAdminUser
};
