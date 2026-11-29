const pool = require('../config/database');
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
    'SELECT ' + PUBLIC_USER_COLUMNS + ' FROM users WHERE id = $1',
    [req.auth.userId]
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
  values.push(req.auth.userId);

  const result = await pool.query(
    'UPDATE users SET ' + assignments.join(', ') + ', updated_at = NOW() WHERE id = $' + values.length +
    ' RETURNING ' + PUBLIC_USER_COLUMNS,
    values
  );
  if (!result.rows[0]) {
    throw new HttpError(401, 'UNAUTHENTICATED', 'Faça login para continuar.');
  }
  res.status(200).json({ user: result.rows[0], message: 'Perfil atualizado.' });
}

async function listAdminUsers(req, res) {
    res.set('Cache-Control', 'no-store');
    if (req.auth.role !== 'ADMIN') {
        throw new HttpError(403, 'ADMIN_REQUIRED', 'O acesso é exclusivo de administradores.');
    }

    const { page = '1', q = '' } = req.query;
    if (typeof page !== 'string' || !/^[1-9]\d{0,9}$/u.test(page) || Number(page) > 4294967295) {
        throw new HttpError(400, 'INVALID_PAGE', 'Informe um número de página válido.');
    }
    if (typeof q !== 'string' || q.length > 254 || /\p{C}/u.test(q)) {
        throw new HttpError(400, 'INVALID_SEARCH', 'Informe uma busca válida de até 254 caracteres.');
    }

    const result = await adminUsers.list(req.auth.userId, Number(page), q.normalize('NFC').trim());
    res.json(result);
}

module.exports = { getMe, updateMe, listAdminUsers };
