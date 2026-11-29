const HttpError = require('../utils/http-error');

async function checkIdentifiers(client, { email, cpf, phone }, excludedUserId = null) {
    const phoneKey = phone?.replace(/[^0-9]/gu, '').replace(/^55(?=[0-9]{10,11}$)/u, '');
    const keys = [
        email && 'email:' + email,
        cpf && 'cpf:' + cpf,
        phoneKey && 'phone:' + phoneKey
    ].filter(Boolean);
    if (!keys.length) return;

    await client.query(
        'SELECT pg_advisory_xact_lock(hash_key) FROM (' +
        'SELECT DISTINCT hashtextextended(key, 0) AS hash_key FROM unnest($1::text[]) AS key ORDER BY hash_key' +
        ') AS registration_locks',
        [keys]
    );

    const { rows: [existing] } = await client.query(
        'SELECT EXISTS (SELECT 1 FROM users WHERE email = $1 AND id IS DISTINCT FROM $4) AS email, ' +
        'EXISTS (SELECT 1 FROM users WHERE cpf = $2 AND id IS DISTINCT FROM $4) AS cpf, ' +
        "EXISTS (SELECT 1 FROM users WHERE regexp_replace(regexp_replace(phone, '[^0-9]', '', 'g'), " +
        "'^55(?=[0-9]{10,11}$)', '') = $3 AND id IS DISTINCT FROM $4) AS phone",
        [email, cpf, phoneKey, excludedUserId]
    );
    const fields = {};
    if (existing.email) fields['E-mail'] = 'Este e-mail já está em uso.';
    if (existing.phone) fields.Telefone = 'Este telefone já está em uso.';
    if (existing.cpf) fields.CPF = 'Este CPF já está em uso.';
    if (Object.keys(fields).length) {
        throw new HttpError(409, 'REGISTRATION_CONFLICT', 'Já existe uma conta com os dados informados.', { fields });
    }
}

module.exports = checkIdentifiers;
