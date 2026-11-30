const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs/promises');
const { PGlite } = require('@electric-sql/pglite');
const { pgcrypto } = require('@electric-sql/pglite/contrib/pgcrypto');
const jwt = require('jsonwebtoken');

async function createRuntime() {
    const storageRoot = path.resolve(__dirname, '../../node_modules/.cache/account-tests');
    await fs.mkdir(storageRoot, { recursive: true });
    const avatarStoragePath = await fs.mkdtemp(path.join(storageRoot, 'avatars-'));
    const env = {
        nodeEnv: 'test', appOrigin: 'http://localhost:18765', cookieName: 'test_session',
        jwtSecret: crypto.randomBytes(32).toString('hex'), jwtMfaSecret: crypto.randomBytes(32).toString('hex'),
        otpHmacSecret: crypto.randomBytes(32).toString('hex'), tokenPepper: crypto.randomBytes(32).toString('hex'),
        totpEncryptionKey: crypto.randomBytes(32), jwtExpiresIn: '1h', avatarStoragePath
    };
    const database = await PGlite.create({ extensions: { pgcrypto } });
    let tail = Promise.resolve();
    async function connect() {
        const previous = tail;
        let unlock;
        tail = new Promise((resolve) => { unlock = resolve; });
        await previous;
        return { query: database.query.bind(database), release: unlock };
    }
    const pool = {
        connect,
        async query(sql, values) {
            const client = await connect();
            try { return await client.query(sql, values); } finally { client.release(); }
        }
    };
    const deliveries = [];
    let failDelivery = false;
    const email = {
        async sendTokenEmail(message) {
            if (failDelivery) throw new Error('Simulated SMTP outage');
            deliveries.push(message);
        }
    };
    for (const [file, exports] of Object.entries({
        '../../src/config/env': env, '../../src/config/database': pool, '../../src/services/email.service': email
    })) {
        const id = require.resolve(file);
        require.cache[id] = { id, filename: id, loaded: true, exports };
    }
    const schema = await fs.readFile(path.resolve(__dirname, '../../src/database/init.sql'), 'utf8');
    await database.exec(schema);
    const migration = await fs.readFile(path.resolve(__dirname, '../../src/database/migrations/005_add_account_settings.sql'), 'utf8');
    await database.exec(migration);
    await database.exec(migration);
    const auth = require('../../src/services/auth.service');
    const account = require('../../src/services/account.service');
    const mfa = require('../../src/services/mfa.service');
    const avatar = require('../../src/services/avatar.service');
    const app = require('../../src/app');

    function session(token) {
        const decoded = jwt.verify(token, env.jwtSecret);
        return { userId: decoded.sub, sessionVersion: decoded.sessionVersion, mfaVerified: decoded.mfaVerified, role: 'USER' };
    }
    async function makeUser() {
        const digits = Array.from({ length: 9 }, () => crypto.randomInt(0, 10));
        for (const size of [9, 10]) {
            const sum = digits.reduce((total, digit, index) => total + digit * (size + 1 - index), 0);
            digits.push((sum * 10) % 11 % 10);
        }
        const input = {
            name: 'Pessoa de Teste', email: crypto.randomUUID() + '@example.test', cpf: digits.join(''),
            birth_date: '1995-02-28', phone: '67' + String(crypto.randomInt(100000000, 999999999)),
            city: 'Campo Grande', state: 'MS', address: 'Rua de Teste, 123', profession: 'Profissional',
            password: 'Aa!' + crypto.randomBytes(20).toString('hex')
        };
        await auth.register(input);
        const token = deliveries.at(-1).token;
        const sessionJwt = await auth.verifyEmail({ email: input.email, token });
        return { input, auth: session(sessionJwt), sessionJwt };
    }
    async function cooldown(userId) {
        await pool.query("UPDATE user_email_changes SET created_at = NOW() - INTERVAL '61 seconds' WHERE user_id = $1", [userId]);
    }
    return {
        env, pool, database, deliveries, auth, account, mfa, avatar, app, session, makeUser, cooldown, migration,
        setDeliveryFailure(value) { failDelivery = value; },
        async close() {
            await database.close();
            // This directory contains only disposable fixtures created by this runtime.
            for (const file of await fs.readdir(avatarStoragePath)) await fs.unlink(path.join(avatarStoragePath, file));
            await fs.rmdir(avatarStoragePath);
        }
    };
}

module.exports = { createRuntime };
