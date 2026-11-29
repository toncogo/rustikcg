const pool = require('../config/database');
const HttpError = require('../utils/http-error');

const PAGE_SIZE = 25;
const LIST_USERS = `
    WITH admin_account AS (
        SELECT u.name,
               (u.two_factor_method = 'EMAIL' OR
                (u.two_factor_method = 'TOTP' AND EXISTS (
                    SELECT 1 FROM user_totp t WHERE t.user_id = u.id AND t.verified_at IS NOT NULL
                ))) AS mfa_enabled
        FROM users u
        WHERE u.id = $1 AND u.role = 'ADMIN' AND u.email_verified
    ), page_users AS (
        SELECT id, name, email, role, email_verified, created_at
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
                   'name', name, 'email', email, 'role', role, 'emailVerified', email_verified
               ) ORDER BY created_at DESC, id DESC) FROM page_users),
               '[]'::json
           ) AS users
    FROM admin_account AS admin
`;

async function list(userId, page, search) {
    const { rows: [result] } = await pool.query(LIST_USERS, [
        userId, search, PAGE_SIZE + 1, (page - 1) * PAGE_SIZE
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

module.exports = { list };
