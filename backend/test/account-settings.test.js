const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { crc32 } = require('node:zlib');
const fs = require('node:fs/promises');
const path = require('node:path');
const { once } = require('node:events');
const sharp = require('sharp');
const { generate } = require('otplib');
const { PGlite } = require('@electric-sql/pglite');
const { createRuntime } = require('./support/runtime.cjs');
const { validateAccountAction, validateProfile } = require('../src/utils/validation');
let runtime;
let server;
let base;
const changedPassword = () => 'Bb!' + crypto.randomBytes(20).toString('hex');
const emailAddress = () => crypto.randomUUID() + '@example.test';
const failsWith = (code) => (error) => error.code === code;

before(async () => {
    runtime = await createRuntime();
    server = runtime.app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = 'http://127.0.0.1:' + server.address().port;
});
after(async () => {
    if (server) { server.close(); await once(server, 'close'); }
    if (runtime) await runtime.close();
});

async function request(url, fixture, method = 'GET', body, headers = {}) {
    const binary = Buffer.isBuffer(body);
    const response = await fetch(base + url, {
        method,
        headers: {
            Origin: runtime.env.appOrigin,
            ...(fixture ? { Cookie: runtime.env.cookieName + '=' + fixture.sessionJwt } : {}),
            ...(body ? { 'Content-Type': binary ? 'image/png' : 'application/json' } : {}),
            ...headers
        },
        body: body ? (binary ? body : JSON.stringify(body)) : undefined
    });
    const isJson = response.headers.get('content-type')?.includes('application/json');
    const data = isJson ? await response.json() : await response.arrayBuffer();
    return { response, data };
}

async function emailRequest(fixture, method = 'EMAIL') {
    return runtime.account.startEmailChange(fixture.auth, {
        email: emailAddress(), method, password: fixture.input.password
    });
}

async function authorizeOld(fixture, change) {
    const code = runtime.deliveries.at(-1).token;
    await runtime.account.verifyEmailChange(fixture.auth, { challengeId: change.challengeId, code });
    return runtime.deliveries.at(-1).token;
}

test('migration preserves unknown password history and is idempotent for existing accounts', async () => {
    const legacy = await PGlite.create();
    try {
        await legacy.exec('CREATE TABLE users (id UUID PRIMARY KEY, updated_at TIMESTAMPTZ NOT NULL)');
        await legacy.query('INSERT INTO users VALUES ($1, NOW())', [crypto.randomUUID()]);
        await legacy.exec(runtime.migration);
        await legacy.exec(runtime.migration);
        const { rows: [row] } = await legacy.query('SELECT password_changed_at FROM users');
        assert.equal(row.password_changed_at, null);
    } finally { await legacy.close(); }
});

test('profile reads database fields, preserves date-only birth dates and rejects immutable or privileged fields', async () => {
    const fixture = await runtime.makeUser();
    const result = await request('/api/users/me', fixture);
    assert.equal(result.response.status, 200);
    assert.equal(result.data.user.birth_date, fixture.input.birth_date);
    assert.equal(result.data.user.cpf, fixture.input.cpf);
    assert.equal(result.data.user.password_changed_at, null);
    for (const secret of ['password_hash', 'session_version', 'secret_enc']) assert.equal(secret in result.data.user, false);
    for (const field of ['cpf', 'age', 'email', 'role', 'avatar_url', 'password_changed_at']) {
        assert.throws(() => validateProfile({ [field]: 'untrusted' }), failsWith('VALIDATION_ERROR'));
    }
    const updated = await runtime.account.updateProfile(fixture.auth, validateProfile({ birth_date: '2000-02-29', phone: '+55 (67) 98888-7777' }));
    assert.equal(updated.birth_date, '2000-02-29');
    assert.equal(updated.phone, '+55 (67) 98888-7777');
    assert.throws(() => validateProfile({ birth_date: '2001-02-29' }), failsWith('VALIDATION_ERROR'));
});

test('password rejects mismatched confirmation, weak new passwords and incorrect current passwords', async () => {
    const fixture = await runtime.makeUser();
    const next = changedPassword();
    assert.throws(() => validateAccountAction({ currentPassword: fixture.input.password, newPassword: next, confirmPassword: '' }, 'password'), failsWith('VALIDATION_ERROR'));
    assert.throws(() => validateAccountAction({ currentPassword: fixture.input.password, newPassword: 'short', confirmPassword: 'short' }, 'password'), failsWith('VALIDATION_ERROR'));
    await assert.rejects(runtime.account.changePassword(fixture.auth, { currentPassword: changedPassword(), newPassword: next }), failsWith('INVALID_PASSWORD'));
    assert.equal((await runtime.account.getProfile(fixture.auth)).password_changed_at, null);
});

test('password timestamp is persisted, unrelated edits preserve it, and other sessions and email challenges are revoked', async () => {
    const fixture = await runtime.makeUser();
    const change = await emailRequest(fixture);
    const password = changedPassword();
    const result = await request('/api/users/me/password', fixture, 'PATCH', {
        currentPassword: fixture.input.password, newPassword: password, confirmPassword: password
    });
    assert.equal(result.response.status, 200);
    assert.ok(result.data.user.password_changed_at);
    assert.ok(result.response.headers.has('set-cookie'));
    const denied = await request('/api/users/me', fixture);
    assert.equal(denied.response.status, 401);
    await assert.rejects(runtime.auth.login({ email: fixture.input.email, password: fixture.input.password }), failsWith('INVALID_CREDENTIALS'));
    const login = await runtime.auth.login({ email: fixture.input.email, password });
    const auth = runtime.session(login.sessionJwt);
    const updated = await runtime.account.updateProfile(auth, { city: 'Dourados' });
    assert.equal(new Date(updated.password_changed_at).toISOString(), result.data.user.password_changed_at);
    await assert.rejects(runtime.account.verifyEmailChange(auth, { challengeId: change.challengeId, code: runtime.deliveries.at(-1).token }), failsWith('EMAIL_CHANGE_EXPIRED'));
});

test('old email can authorize without 2FA, but new email confirmation is mandatory and single-use', async () => {
    const fixture = await runtime.makeUser();
    const change = await emailRequest(fixture);
    const oldCode = runtime.deliveries.at(-1).token;
    assert.equal(runtime.deliveries.at(-1).to, fixture.input.email);
    await assert.rejects(runtime.account.finishEmailChange(fixture.auth, { challengeId: change.challengeId, code: oldCode }), failsWith('EMAIL_AUTHORIZATION_REQUIRED'));
    assert.equal((await runtime.account.getProfile(fixture.auth)).email, fixture.input.email);
    const newCode = await authorizeOld(fixture, change);
    const newEmail = runtime.deliveries.at(-1).to;
    assert.notEqual(newEmail, fixture.input.email);
    const result = await runtime.account.finishEmailChange(fixture.auth, { challengeId: change.challengeId, code: newCode });
    assert.equal(result.user.email, newEmail);
    assert.equal(result.user.email_verified, true);
    const newAuth = runtime.session(result.sessionJwt);
    await assert.rejects(runtime.account.getProfile(fixture.auth), failsWith('UNAUTHENTICATED'));
    await assert.rejects(runtime.account.finishEmailChange(newAuth, { challengeId: change.challengeId, code: newCode }), failsWith('EMAIL_CHANGE_EXPIRED'));
});

test('old-email mistakes commit attempt counters and block even a correct code after five attempts', async () => {
    const fixture = await runtime.makeUser();
    const change = await emailRequest(fixture);
    const valid = runtime.deliveries.at(-1).token;
    const wrong = String((Number(valid) + 1) % 1000000).padStart(6, '0');
    for (let attempt = 0; attempt < 5; attempt += 1) {
        await assert.rejects(runtime.account.verifyEmailChange(fixture.auth, { challengeId: change.challengeId, code: wrong }), failsWith('EMAIL_CHANGE_CODE_INVALID'));
    }
    await assert.rejects(runtime.account.verifyEmailChange(fixture.auth, { challengeId: change.challengeId, code: valid }), failsWith('EMAIL_CHANGE_CODE_INVALID'));
    const { rows: [row] } = await runtime.pool.query('SELECT old_attempts FROM user_email_changes WHERE user_id = $1', [fixture.auth.userId]);
    assert.equal(row.old_attempts, 5);
});

test('new-email mistakes have their own persisted attempt limit', async () => {
    const fixture = await runtime.makeUser();
    const change = await emailRequest(fixture);
    const valid = await authorizeOld(fixture, change);
    const wrong = String((Number(valid) + 1) % 1000000).padStart(6, '0');
    for (let attempt = 0; attempt < 5; attempt += 1) {
        await assert.rejects(runtime.account.finishEmailChange(fixture.auth, { challengeId: change.challengeId, code: wrong }), failsWith('EMAIL_CHANGE_CODE_INVALID'));
    }
    await assert.rejects(runtime.account.finishEmailChange(fixture.auth, { challengeId: change.challengeId, code: valid }), failsWith('EMAIL_CHANGE_CODE_INVALID'));
    assert.equal((await runtime.account.getProfile(fixture.auth)).email, fixture.input.email);
});

test('requests are bound to the account, expire, support cancellation and limit resends', async () => {
    const fixture = await runtime.makeUser();
    const other = await runtime.makeUser();
    const change = await emailRequest(fixture);
    const code = runtime.deliveries.at(-1).token;
    await assert.rejects(emailRequest(fixture), failsWith('EMAIL_CHANGE_COOLDOWN'));
    await assert.rejects(runtime.account.verifyEmailChange(other.auth, { challengeId: change.challengeId, code }), failsWith('EMAIL_CHANGE_EXPIRED'));
    await runtime.account.cancelEmailChange(fixture.auth, { challengeId: change.challengeId });
    await assert.rejects(runtime.account.verifyEmailChange(fixture.auth, { challengeId: change.challengeId, code }), failsWith('EMAIL_CHANGE_EXPIRED'));
    await assert.rejects(emailRequest(fixture), failsWith('EMAIL_CHANGE_COOLDOWN'));
});

test('SMTP failure rolls back the challenge and does not change the account email', async () => {
    const fixture = await runtime.makeUser();
    runtime.setDeliveryFailure(true);
    try { await assert.rejects(emailRequest(fixture), failsWith('EMAIL_DELIVERY_FAILED')); }
    finally { runtime.setDeliveryFailure(false); }
    const change = await emailRequest(fixture);
    const code = runtime.deliveries.at(-1).token;
    runtime.setDeliveryFailure(true);
    try {
        await assert.rejects(runtime.account.verifyEmailChange(fixture.auth, { challengeId: change.challengeId, code }), failsWith('EMAIL_DELIVERY_FAILED'));
    } finally { runtime.setDeliveryFailure(false); }
    await runtime.account.verifyEmailChange(fixture.auth, { challengeId: change.challengeId, code });
    assert.equal((await runtime.account.getProfile(fixture.auth)).email, fixture.input.email);
});

test('uniqueness is rechecked at final confirmation and administrator email changes stay protected', async () => {
    const fixture = await runtime.makeUser();
    const other = await runtime.makeUser();
    const change = await emailRequest(fixture);
    const code = await authorizeOld(fixture, change);
    const target = runtime.deliveries.at(-1).to;
    await runtime.pool.query('UPDATE users SET email = $2 WHERE id = $1', [other.auth.userId, target]);
    await assert.rejects(runtime.account.finishEmailChange(fixture.auth, { challengeId: change.challengeId, code }), (error) => error.status === 409);
    await runtime.pool.query("UPDATE users SET role = 'ADMIN' WHERE id = $1", [fixture.auth.userId]);
    await assert.rejects(emailRequest(fixture), failsWith('ADMIN_EMAIL_PROTECTED'));
});

test('authenticator fallback requires a previously enabled authenticator and a 2FA session', async () => {
    const fixture = await runtime.makeUser();
    await assert.rejects(emailRequest(fixture, 'TOTP'), failsWith('TOTP_REQUIRED'));
    const setup = await runtime.mfa.setupTotp(fixture.auth.userId, { password: fixture.input.password });
    const code = await generate({ secret: setup.manualEntryKey });
    await runtime.mfa.confirmTotp(fixture.auth.userId, { code });
    await assert.rejects(emailRequest(fixture, 'TOTP'), failsWith('TOTP_REQUIRED'));
    // Advance only the disposable replay marker, avoiding a 30-second wall-clock wait.
    await runtime.pool.query('UPDATE user_totp SET last_step = last_step - 1 WHERE user_id = $1', [fixture.auth.userId]);
    const login = await runtime.auth.login({ email: fixture.input.email, password: fixture.input.password });
    const loginJwt = await runtime.auth.verifyLogin({ mfaToken: login.mfaToken, code: await generate({ secret: setup.manualEntryKey }) });
    fixture.auth = runtime.session(loginJwt);
    const change = await emailRequest(fixture, 'TOTP');
    await assert.rejects(runtime.account.verifyEmailChange(fixture.auth, { challengeId: change.challengeId, code: await generate({ secret: setup.manualEntryKey }) }), failsWith('EMAIL_CHANGE_CODE_INVALID'));
    await runtime.pool.query('UPDATE user_totp SET last_step = last_step - 1 WHERE user_id = $1', [fixture.auth.userId]);
    await runtime.account.verifyEmailChange(fixture.auth, { challengeId: change.challengeId, code: await generate({ secret: setup.manualEntryKey }) });
    const result = await runtime.account.finishEmailChange(fixture.auth, { challengeId: change.challengeId, code: runtime.deliveries.at(-1).token });
    assert.equal(result.user.two_factor_method, 'TOTP');
});

test('registration, verification and email OTP sign-in continue working', async () => {
    const fixture = await runtime.makeUser();
    await runtime.mfa.changeMethod(fixture.auth.userId, { method: 'EMAIL', password: fixture.input.password });
    const login = await runtime.auth.login({ email: fixture.input.email, password: fixture.input.password });
    assert.equal(login.method, 'EMAIL');
    const code = runtime.deliveries.at(-1).token;
    const token = await runtime.auth.verifyLogin({ mfaToken: login.mfaToken, code });
    assert.equal(runtime.session(token).mfaVerified, true);
    await assert.rejects(runtime.auth.verifyLogin({ mfaToken: login.mfaToken, code }), failsWith('MFA_CODE_INVALID'));
});

test('avatars are decoded, resized, stripped of metadata, stored outside the database, and replaced safely', async () => {
    const fixture = await runtime.makeUser();
    const input = await sharp({ create: { width: 1024, height: 768, channels: 3, background: '#886633' } })
        .withMetadata().png().toBuffer();
    const first = await runtime.avatar.replace(fixture.auth, input, 'image/png');
    const data = await runtime.avatar.read(fixture.auth, first.avatar_url.split('/').at(-1));
    const metadata = await sharp(data).metadata();
    assert.equal(metadata.format, 'webp');
    assert.equal(metadata.width, 512);
    assert.equal(metadata.height, 512);
    assert.equal(metadata.exif, undefined);
    assert.equal(metadata.icc, undefined);
    assert.ok(data.length <= 200 * 1024);
    const second = await runtime.avatar.replace(fixture.auth, input, 'image/png');
    assert.notEqual(second.avatar_url, first.avatar_url);
    await assert.rejects(fs.stat(path.join(runtime.env.avatarStoragePath, first.avatar_url.split('/').at(-1))), (error) => error.code === 'ENOENT');
    await runtime.avatar.remove(fixture.auth);
    assert.equal((await runtime.account.getProfile(fixture.auth)).avatar_url, null);
    await assert.rejects(runtime.avatar.read(fixture.auth, second.avatar_url.split('/').at(-1)), failsWith('AVATAR_NOT_FOUND'));
});

test('fake image extensions, MIME mismatches, truncated files, animations and oversized dimensions are rejected', async () => {
    const fixture = await runtime.makeUser();
    const png = await sharp({ create: { width: 20, height: 20, channels: 3, background: '#ffffff' } }).png().toBuffer();
    const executable = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    await assert.rejects(runtime.avatar.replace(fixture.auth, executable, 'image/png'), failsWith('INVALID_IMAGE_TYPE'));
    await assert.rejects(runtime.avatar.replace(fixture.auth, png, 'image/jpeg'), failsWith('INVALID_IMAGE_TYPE'));
    await assert.rejects(runtime.avatar.replace(fixture.auth, png.subarray(0, 20), 'image/png'), failsWith('INVALID_IMAGE'));
    const huge = await sharp({ create: { width: 4001, height: 4001, channels: 3, background: '#ffffff' } }).png().toBuffer();
    await assert.rejects(runtime.avatar.replace(fixture.auth, huge, 'image/png'), failsWith('INVALID_IMAGE'));
    const frames = Buffer.concat([Buffer.alloc(20 * 20 * 3, 0), Buffer.alloc(20 * 20 * 3, 255)]);
    const animated = await sharp(frames, { raw: { width: 20, height: 40, pageHeight: 20, channels: 3 } })
        .webp({ loop: 0, delay: [100, 100] }).toBuffer();
    assert.equal((await sharp(animated).metadata()).pages, 2);
    await assert.rejects(runtime.avatar.replace(fixture.auth, animated, 'image/webp'), failsWith('INVALID_IMAGE'));
    const animationChunk = Buffer.alloc(20);
    animationChunk.writeUInt32BE(8, 0);
    animationChunk.write('acTL', 4);
    animationChunk.writeUInt32BE(2, 8);
    animationChunk.writeUInt32BE(crc32(animationChunk.subarray(4, 16)), 16);
    const apng = Buffer.concat([png.subarray(0, 33), animationChunk, png.subarray(33)]);
    await assert.rejects(runtime.avatar.replace(fixture.auth, apng, 'image/png'), failsWith('INVALID_IMAGE'));
    assert.equal((await runtime.account.getProfile(fixture.auth)).avatar_url, null);
});

test('avatar API enforces origin, authentication, upload size, private access and response content type', async () => {
    const fixture = await runtime.makeUser();
    const other = await runtime.makeUser();
    const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#665544' } }).png().toBuffer();
    assert.equal((await request('/api/users/me/avatar', null, 'PUT', png)).response.status, 401);
    assert.equal((await request('/api/users/me/avatar', fixture, 'PUT', png, { Origin: 'https://untrusted.example' })).response.status, 403);
    assert.equal((await request('/api/users/me/avatar', fixture, 'PUT', Buffer.alloc(5 * 1024 * 1024 + 1))).response.status, 413);
    const upload = await request('/api/users/me/avatar', fixture, 'PUT', png);
    assert.equal(upload.response.status, 200);
    const url = upload.data.user.avatar_url;
    const image = await request(url, fixture);
    assert.equal(image.response.status, 200);
    assert.equal(image.response.headers.get('content-type'), 'image/webp');
    assert.equal(image.response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(image.response.headers.get('cache-control'), 'private, no-store');
    assert.equal((await request(url, other)).response.status, 404);
});

test('revoked sessions cannot write profile, password, email or avatar and failed uploads leave no files', async () => {
    const fixture = await runtime.makeUser();
    const change = await emailRequest(fixture);
    await runtime.pool.query("UPDATE users SET account_status = 'BLOCKED', session_version = session_version + 1 WHERE id = $1", [fixture.auth.userId]);
    await assert.rejects(runtime.account.updateProfile(fixture.auth, { city: 'Dourados' }), failsWith('UNAUTHENTICATED'));
    await assert.rejects(runtime.account.changePassword(fixture.auth, { currentPassword: fixture.input.password, newPassword: changedPassword() }), failsWith('UNAUTHENTICATED'));
    await assert.rejects(runtime.account.verifyEmailChange(fixture.auth, { challengeId: change.challengeId, code: runtime.deliveries.at(-1).token }), failsWith('UNAUTHENTICATED'));
    const filesBefore = await fs.readdir(runtime.env.avatarStoragePath);
    const input = await sharp({ create: { width: 20, height: 20, channels: 3, background: '#ffffff' } }).png().toBuffer();
    await assert.rejects(runtime.avatar.replace(fixture.auth, input, 'image/png'), failsWith('UNAUTHENTICATED'));
    assert.deepEqual(await fs.readdir(runtime.env.avatarStoragePath), filesBefore);
});

test('administrative account deletion also removes the owned avatar', async () => {
    const operator = await runtime.makeUser();
    const fixture = await runtime.makeUser();
    await runtime.mfa.changeMethod(operator.auth.userId, { method: 'EMAIL', password: operator.input.password });
    await runtime.pool.query("UPDATE users SET role = 'ADMIN', session_version = session_version + 1 WHERE id = $1", [operator.auth.userId]);
    const login = await runtime.auth.login({ email: operator.input.email, password: operator.input.password });
    const token = await runtime.auth.verifyLogin({ mfaToken: login.mfaToken, code: runtime.deliveries.at(-1).token });
    const auth = { ...runtime.session(token), role: 'ADMIN' };
    const input = await sharp({ create: { width: 20, height: 20, channels: 3, background: '#ffffff' } }).png().toBuffer();
    const user = await runtime.avatar.replace(fixture.auth, input, 'image/png');
    await require('../src/services/admin-users.service').remove(auth, fixture.auth.userId);
    await assert.rejects(fs.stat(path.join(runtime.env.avatarStoragePath, user.avatar_url.split('/').at(-1))), (error) => error.code === 'ENOENT');
});
