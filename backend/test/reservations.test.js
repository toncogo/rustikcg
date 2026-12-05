const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const { PGlite } = require('@electric-sql/pglite');
const sharp = require('sharp');
const twoPagePdf = require('./support/two-page-pdf.cjs');
const { createRuntime } = require('./support/runtime.cjs');

let runtime, service, provider, archive, validate, tenant, admin, stranger, server, origin;
const pdf = name => ({ mime: 'application/pdf', content: Buffer.from('%PDF-1.7\n' + name + '\n%%EOF') });
const booking = (dates, more = {}) => validate.reservation({ holderType: 'PF', dates, ...more });
const fails = status => error => error.status === status;

before(async () => {
    runtime = await createRuntime();
    runtime.env.reservationStoragePath = await fs.mkdtemp(path.join(path.dirname(runtime.env.avatarStoragePath), 'reservations-'));
    const migration = await fs.readFile(path.join(__dirname, '../src/database/migrations/006_add_reservations.sql'), 'utf8');
    await runtime.database.exec(migration);
    await runtime.database.exec(migration);
    service = require('../src/services/reservations.service');
    provider = require('../src/services/reservation-integrations.service');
    archive = require('../src/services/reservation-archive.service');
    validate = require('../src/utils/reservation-validation');
    await runtime.pool.query('INSERT INTO reservation_rates VALUES ($1,$2)', ['2098-01-01', 12345]);
    await runtime.pool.query('INSERT INTO reservation_coupons VALUES ($1,$2,true)', ['TEST10', 10]);
    tenant = await runtime.makeUser();
    stranger = await runtime.makeUser();
    const operator = await runtime.makeUser();
    await runtime.pool.query("UPDATE users SET role='ADMIN',two_factor_method='EMAIL' WHERE id=$1", [operator.auth.userId]);
    admin = { ...operator.auth, role: 'ADMIN', mfaVerified: true };
    server = runtime.app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    origin = 'http://127.0.0.1:' + server.address().port;
    runtime.env.appOrigin = origin;
});

after(async () => {
    if (server?.listening) {
        const closed = once(server, 'close');
        server.close();
        await closed;
    }
    if (runtime) {
        await fs.rm(runtime.env.reservationStoragePath, { recursive: true, force: true });
        await runtime.close();
    }
});

async function request(route, { method = 'GET', body, mime = 'application/json', user = tenant, from = origin, ifMatch } = {}) {
    const headers = { Origin: from, 'Content-Type': mime };
    if (ifMatch) headers['If-Match'] = ifMatch;
    if (user) headers.Cookie = runtime.env.cookieName + '=' + user.sessionJwt;
    return fetch(origin + '/api/reservations' + route, {
        method, headers, body: mime === 'application/json' ? JSON.stringify(body) : body
    });
}

test('authenticated HTTP entry, server pricing, profile snapshots and exclusive dates', async () => {
    const dates = ['2098-01-03', '2098-01-07'];
    assert.equal((await request('/', { user: null })).status, 401);
    assert.equal((await request('/quote', { method: 'POST', body: { dates }, from: 'https://invalid.example' })).status, 403);
    const submit = body => request('/', { method: 'POST', body });
    const input = { holderType: 'PF', dates };
    assert.equal((await submit({ ...input, dates: ['2097-12-31'] })).status, 409);
    assert.equal((await submit({ ...input, gross_cents: 1 })).status, 400);
    assert.equal((await submit({ ...input, dates: ['2098-02-31'] })).status, 400);
    assert.equal((await submit({ ...input, coupon: 'DEMO10' })).status, 409);
    const put = doc => request('/profile/documents/identity', { method: 'PUT', mime: doc.mime, body: doc.content });
    assert.equal((await put({ ...pdf('x'), content: Buffer.from('invalid') })).status, 400);
    const original = pdf('original identity');
    assert.equal((await put(original)).status, 204);
    const attempts = await Promise.all([submit({ ...input, coupon: 'test10' }), submit({ ...input, coupon: 'test10' })]);
    assert.deepEqual(attempts.map(r => r.status).sort(), [201, 409]);
    const row = await attempts.find(r => r.status === 201).json();
    assert.equal(row.tenant_id, tenant.auth.userId);
    assert.equal(row.cpf, tenant.input.cpf);
    assert.deepEqual(row.dates, dates);
    assert.deepEqual([row.gross_cents, row.coupon_used, row.coupon_code, row.discount_cents, row.total_cents],
        [24690, true, 'TEST10', 2469, 22221]);
    assert.deepEqual(row.missing_documents, ['residence']);
    const download = '/' + row.id + '/documents/' + row.documents[0].id;
    assert.equal((await put(pdf('updated identity'))).status, 204);
    assert.equal((await request('/profile/documents/identity', { method: 'DELETE' })).status, 204);
    assert.deepEqual(Buffer.from(await (await request(download)).arrayBuffer()), original.content);
    assert.equal((await request(download, { user: stranger })).status, 404);
    assert.equal((await request('/admin/' + row.id)).status, 403);
    await assert.rejects(service.approve({ ...admin, mfaVerified: false }, row.id, []), fails(403));
    await assert.rejects(service.approve(admin, row.id, []), fails(409));
    assert.equal((await request('/' + row.id + '/cancel', { method: 'POST' })).status, 204);
    assert.equal((await submit(input)).status, 201);
});

test('migration backfills permanent reservation codes and keeps existing dossier links', async () => {
    const db = await PGlite.create();
    try {
        const migrations = path.join(__dirname, '../src/database/migrations');
        await db.exec('CREATE TABLE users (id UUID PRIMARY KEY)');
        await db.exec(await fs.readFile(path.join(migrations, '006_add_reservations.sql'), 'utf8'));
        const insert = `INSERT INTO reservations (tenant_id,tenant_name,cpf,holder_type,gross_cents,discount_cents)
            VALUES (gen_random_uuid(),'Fixture','00000000000','PF',70000,0) RETURNING id`;
        const { rows: [first] } = await db.query(insert);
        await db.query(insert);
        const { rows: [attachment] } = await db.query(
            `INSERT INTO reservation_documents (reservation_id,kind,source,mime,sha256,size_bytes)
             VALUES ($1,'identity','TENANT','application/pdf',$2,1) RETURNING id`, [first.id, '0'.repeat(64)]);
        const migration = await fs.readFile(path.join(migrations, '007_add_reservation_codes.sql'), 'utf8');
        await db.exec(migration);
        const read = async () => (await db.query('SELECT id,code FROM reservations ORDER BY code')).rows;
        const original = await read();
        assert.deepEqual(original.map(row => row.code), ['AAA0000', 'AAA0001']);
        await db.exec(migration);
        assert.deepEqual(await read(), original);
        const joined = await db.query(
            'SELECT r.code FROM reservation_documents d JOIN reservations r ON r.id=d.reservation_id WHERE d.id=$1',
            [attachment.id]);
        assert.equal(joined.rows[0].code, original.find(row => row.id === first.id).code);
        assert.equal((await db.query(insert + ',code')).rows[0].code, 'AAA0002');
        await db.exec("SELECT setval(pg_get_serial_sequence('reservations','code_number'),9999,false)");
        assert.equal((await db.query(insert + ',code')).rows[0].code, 'AAA9999');
        assert.equal((await db.query(insert + ',code')).rows[0].code, 'AAB0000');
        const upgrade = await fs.readFile(path.join(migrations, '008_add_random_reservation_prefix.sql'), 'utf8');
        const references = async () => (await db.query(
            'SELECT id,code,code_number,public_code FROM reservations ORDER BY code_number')).rows;
        await db.exec(upgrade);
        const migrated = await references();
        for (const row of migrated) {
            assert.match(row.public_code, /^[A-Z]{3}-[0-9]{5}$/u);
            assert.equal(Number(row.public_code.slice(4)), row.code_number);
        }
        await db.exec(upgrade);
        assert.deepEqual(await references(), migrated);
        assert.match((await db.query(insert + ',public_code')).rows[0].public_code, /^[A-Z]{3}-10001$/u);
        await db.exec("SELECT setval(pg_get_serial_sequence('reservations','code_number'),99999,false)");
        assert.match((await db.query(insert + ',public_code')).rows[0].public_code, /^[A-Z]{3}-99999$/u);
        await assert.rejects(db.query(insert), { code: '2200H' });
    } finally { await db.close(); }
});

test('short codes appear in summaries and resolve with the same access rules as UUIDs', async () => {
    const responses = await Promise.all(['2098-12-20', '2098-12-21'].map(day => request('/', {
        method: 'POST', body: { dates: [day], holderType: 'PF' }
    })));
    const codes = new Set();
    const listed = await (await request('/')).json();
    const operator = { sessionJwt: runtime.auth.createSessionJwt({ id: admin.userId, session_version: admin.sessionVersion }, true) };
    for (const response of responses) {
        assert.equal(response.status, 201);
        const row = await response.json();
        assert.match(row.code, /^[A-Z]{3}-[0-9]{5}$/u);
        assert.equal(listed.reservations.find(r => r.id === row.id).code, row.code);
        codes.add(row.code);
        const shortPath = '/' + row.code.toLowerCase();
        const compact = await request(shortPath.replace('-', ''));
        assert.equal((await compact.json()).id, row.id);
        const legacy = await runtime.pool.query('SELECT code FROM reservations WHERE id=$1', [row.id]);
        assert.equal((await (await request('/' + legacy.rows[0].code)).json()).id, row.id);
        assert.deepEqual(await (await request(shortPath)).json(), await (await request('/' + row.id)).json());
        assert.equal((await request(shortPath, { user: null })).status, 401);
        assert.equal((await request(shortPath, { user: stranger })).status, 404);
        assert.equal((await request('/admin' + shortPath)).status, 403);
        const support = await request('/admin' + shortPath, { user: operator });
        assert.equal(support.status, 200);
        assert.equal((await support.json()).id, row.id);
        await service.cancel(tenant.auth, false, row.id);
        const cancelled = await (await request(shortPath)).json();
        assert.deepEqual([cancelled.code, cancelled.status], [row.code, 'CANCELADO']);
    }
    assert.equal(codes.size, 2);
    assert.equal((await request('/AB1234')).status, 400);
    assert.equal((await request('/ZZZ9999')).status, 404);
});

test('company requirements and company-specific reusable documents', async () => {
    const cnpj = validate.cnpj('12.ABC.345/01DE-35');
    assert.throws(() => validate.cnpj('12.ABC.345/01DE-36'), fails(400));
    await service.putProfile(tenant.auth, 'registration', cnpj, pdf('registration'));
    for (const [i, type] of ['MEI', 'EI', 'OTHER'].entries()) {
        const input = booking(['2098-02-0' + (i + 1)], { holderType: 'PJ', cnpj, companyType: type });
        const row = await service.create(tenant.auth, input);
        assert.deepEqual(row.documents.map(d => d.kind), ['registration']);
        assert.deepEqual(row.missing_documents, type === 'OTHER' ? ['identity', 'residence', 'qsa'] : ['identity', 'residence']);
    }
    const different = await service.create(tenant.auth, booking(['2098-02-07'],
        { holderType: 'PJ', cnpj: '11.222.333/0001-81', companyType: 'EI' }));
    assert.equal(different.documents.length, 0);
});

test('profile previews and removal track the exact file, company, account and all active bookings', async () => {
    const user = await runtime.makeUser();
    const type = 'registration';
    const company = '11222333000181';
    const other = '12ABC34501DE35';
    const path = '/profile/documents/' + type;
    const query = '?cnpj=' + company;
    const original = { mime: 'application/pdf', content: twoPagePdf() };
    const version = archive.digest(original.content);
    const preview = path + '/thumbnail/' + version + query;
    const remove = (cnpj = company, digest = version) =>
        request(path + '?cnpj=' + cnpj, { user, method: 'DELETE', ifMatch: '"' + digest + '"' });
    const stored = async () => (await (await request('/profile/documents', { user })).json()).documents;
    await service.putProfile(user.auth, type, company, original);
    await service.putProfile(user.auth, type, other, original);
    const response = await request(preview, { user });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.equal((await sharp(Buffer.from(await response.arrayBuffer())).metadata()).format, 'jpeg');
    assert.equal((await request(preview, { user: null })).status, 401);
    assert.equal((await request(preview, { user: stranger })).status, 404);
    assert.equal((await request(path + '/thumbnail/invalid' + query, { user })).status, 400);
    const reserve = day => service.create(user.auth, booking([day], { holderType: 'PJ', cnpj: company, companyType: 'EI' }));
    const first = await reserve('2098-12-13');
    const second = await reserve('2098-12-14');
    assert.equal((await stored()).find(doc => doc.cnpj === company).in_use, true);
    const blocked = await remove();
    assert.equal(blocked.status, 409);
    assert.equal((await blocked.json()).error, 'DOCUMENT_IN_USE');
    assert.equal((await remove(other)).status, 204);
    await runtime.pool.query("UPDATE reservations SET status='CONFIRMADO' WHERE id=$1", [second.id]);
    await service.cancel(user.auth, false, first.id);
    assert.equal((await remove()).status, 409);
    await runtime.pool.query("UPDATE reservations SET status='CONCLUIDO' WHERE id=$1", [second.id]);
    assert.equal((await stored())[0].in_use, false);
    const third = await reserve('2098-12-15');
    await service.upload(user.auth, false, third.id, type, pdf('replacement in booking'));
    assert.equal((await stored())[0].in_use, false);
    const fourth = await reserve('2098-12-16');
    await runtime.pool.query("UPDATE reservations SET created_at=NOW()-INTERVAL '91 minutes' WHERE id=$1", [fourth.id]);
    assert.equal((await stored())[0].in_use, false);
    const updated = pdf('updated profile');
    await service.putProfile(user.auth, type, company, updated);
    assert.equal((await request(preview, { user })).status, 404);
    assert.equal((await remove()).status, 412);
    assert.equal((await remove(company, archive.digest(updated.content))).status, 204);
    assert.deepEqual(await stored(), []);
    assert.deepEqual((await service.download(user.auth, false, second.id, second.documents[0].id)).content, original.content);
});

test('attachment previews enforce download access and render the current image or first PDF page', async () => {
    const { id } = await service.create(tenant.auth, booking(['2098-12-10']));
    const other = await service.create(tenant.auth, booking(['2098-12-11']));
    const original = twoPagePdf();
    const doc = await service.upload(tenant.auth, false, id, 'identity', { mime: 'application/pdf', content: original });
    const path = '/' + id + '/documents/' + doc.id;
    const preview = path + '/thumbnail';
    assert.equal((await request(preview, { user: null })).status, 401);
    assert.equal((await request(preview, { user: stranger })).status, 404);
    assert.equal((await request('/admin' + preview)).status, 403);
    assert.equal((await request('/' + other.id + '/documents/' + doc.id + '/thumbnail')).status, 404);
    await sync(id);
    const response = await request(preview);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'image/jpeg');
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    const image = sharp(Buffer.from(await response.arrayBuffer()));
    const { width, height } = await image.metadata();
    assert.equal(width, 384);
    assert.ok(Math.abs(height - width / 2) <= 1);
    const [r, g, b] = await image.raw().toBuffer();
    assert.ok(r > 245 && g < 10 && b < 10);
    assert.deepEqual(Buffer.from(await (await request(path)).arrayBuffer()), original);
    for (const format of ['png', 'jpeg']) {
        const content = await sharp({ create: { width: 800, height: 500, channels: 3, background: '#29b375' } })
            .toFormat(format).toBuffer();
        const next = await service.upload(tenant.auth, false, id, 'identity', { mime: 'image/' + format, content });
        const response = await request('/' + id + '/documents/' + next.id + '/thumbnail');
        assert.equal(response.status, 200);
        const result = await sharp(Buffer.from(await response.arrayBuffer())).metadata();
        assert.deepEqual([result.format, result.width, result.height], ['jpeg', 384, 240]);
    }
    assert.equal((await request(preview)).status, 404);
    const invalid = await service.upload(tenant.auth, false, id, 'identity', pdf('unreadable'));
    const fallback = '/' + id + '/documents/' + invalid.id;
    const failed = await request(fallback + '/thumbnail');
    assert.equal(failed.status, 422);
    assert.equal((await failed.json()).error, 'PREVIEW_UNAVAILABLE');
    assert.equal((await request(fallback)).status, 200);
});

async function sync(id) {
    await require('../src/utils/with-transaction')(async client => {
        await client.query('SELECT id FROM reservations WHERE id=$1 FOR UPDATE', [id]);
        await archive.flush(client, id);
    });
}

async function toPayment(...dates) {
    const { id, total_cents: amountCents } = await service.create(tenant.auth, booking(dates));
    const contractRef = randomUUID();
    const charge = { chargeRef: randomUUID(), currency: 'BRL', amountCents, pixPayload: 'test charge payload' };
    await assert.rejects(provider.chargeCreated(id, charge), fails(409));
    await service.upload(tenant.auth, false, id, 'identity', pdf('ID'));
    await service.upload(tenant.auth, false, id, 'residence', pdf('home'));
    const reviewing = await service.get(admin, true, id);
    const reviewed = reviewing.documents.map(doc => doc.id);
    await assert.rejects(service.approve(admin, id, [randomUUID(), reviewed[1]]), fails(409));
    await service.approve(admin, id, reviewed);
    assert.ok((await provider.pendingWork('CONTRACT')).some(row => row.id === id));
    await assert.rejects(service.upload(tenant.auth, false, id, 'identity', pdf('replacement')), fails(409));
    const contract = { contractRef, signingUrl: 'https://example.test/sign', pdf: pdf('draft').content };
    await provider.contractReady(id, contract);
    await provider.contractReady(id, contract);
    const view = await service.get(tenant.auth, false, id);
    assert.equal(view.signing_url, contract.signingUrl);
    assert.equal((await service.get(admin, true, id)).signing_url, null);
    const draft = view.documents.find(d => d.kind === 'draft');
    await sync(id);
    const folder = path.join(runtime.env.reservationStoragePath, id);
    assert.ok((await fs.readdir(folder)).includes(archive.fileName(draft)));
    const signed = { contractRef, landlordSigned: true, tenantSigned: false, pdf: pdf('both signatures').content };
    await provider.contractSigned(id, signed);
    await assert.rejects(provider.chargeCreated(id, charge), fails(409));
    signed.tenantSigned = true;
    await assert.rejects(provider.contractSigned(id, { ...signed, contractRef: randomUUID() }), fails(409));
    await provider.contractSigned(id, signed);
    await provider.contractSigned(id, signed);
    await assert.rejects(service.download(tenant.auth, false, id, draft.id), fails(404));
    await sync(id);
    assert.ok(!(await fs.readdir(folder)).includes(archive.fileName(draft)));
    assert.ok((await provider.pendingWork('PIX')).some(row => row.id === id));
    await provider.chargeCreated(id, charge);
    const pending = await service.get(tenant.auth, false, id);
    assert.deepEqual([pending.status, pending.stage, pending.pix_payload], ['PENDENTE', 'PAYMENT', charge.pixPayload]);
    return { id, folder, payment: { ...charge, paymentRef: randomUUID(), receipt: pdf('settled Pix') } };
}

test('both signatures, verified payment, complete dossier and post-completion addenda', async () => {
    const { id, folder, payment } = await toPayment('2098-03-01');
    await assert.rejects(provider.paymentSettled(id, { ...payment, amountCents: payment.amountCents - 1 }), fails(409));
    await assert.rejects(provider.paymentSettled(id, { ...payment, chargeRef: randomUUID() }), fails(409));
    await assert.rejects(provider.paymentSettled(id, { ...payment, receipt: null }), fails(415));
    await provider.paymentSettled(id, payment);
    await provider.paymentSettled(id, payment);
    const view = await service.get(tenant.auth, false, id);
    assert.equal(view.status, 'CONFIRMADO');
    assert.equal(view.documents.filter(d => d.kind === 'payment').length, 1);
    await assert.rejects(service.complete(admin, id), fails(409));
    await runtime.pool.query("UPDATE reservation_days SET day='2000-01-01' WHERE reservation_id=$1", [id]);
    await service.upload(admin, true, id, 'receipt', pdf('optional receipt'));
    await sync(id);
    const proof = path.join(folder, archive.fileName(view.documents.find(d => d.kind === 'payment')));
    await fs.writeFile(proof, 'damaged fixture');
    await assert.rejects(service.complete(admin, id), fails(503));
    assert.equal((await service.get(tenant.auth, false, id)).status, 'CONFIRMADO');
    await fs.writeFile(proof, payment.receipt.content);
    await service.complete(admin, id);
    await service.upload(admin, true, id, 'amendment', pdf('later attachment'));
    await sync(id);
    const final = await service.get(admin, true, id);
    assert.equal(final.status, 'CONCLUIDO');
    assert.deepEqual((await fs.readdir(folder)).sort(), ['manifest.json', ...final.documents.map(archive.fileName)].sort());
    const manifest = JSON.parse(await fs.readFile(path.join(folder, 'manifest.json'), 'utf8'));
    assert.equal(manifest.reservation_id, id);
    assert.deepEqual(manifest.documents.map(d => d.sha256).sort(), final.documents.map(d => d.sha256).sort());
    for (const d of final.documents) assert.equal(archive.digest(await fs.readFile(path.join(folder, archive.fileName(d)))), d.sha256);
    await assert.rejects(service.cancel(tenant.auth, false, id), fails(409));
    await assert.rejects(service.cancel(admin, true, id), fails(409));
});

test('cancelled payments keep receipts without reacquiring dates; account deletion preserves dossier', async () => {
    for (const [day, beforePayment] of [['2098-04-01', true], ['2098-04-02', false]]) {
        const { id, payment } = await toPayment(day);
        if (!beforePayment) await provider.paymentSettled(id, payment);
        await service.cancel(admin, true, id);
        await service.create(stranger.auth, booking([day]));
        await provider.paymentSettled(id, payment);
        const row = await service.get(admin, true, id);
        assert.equal(row.status, 'CANCELADO');
        assert.equal(row.documents.filter(d => d.kind === 'payment').length, 1);
        assert.equal(row.history.some(e => e.action === 'PAYMENT_AFTER_CANCELLATION'), beforePayment);
    }
    const prior = await service.list(stranger.auth, false, 1);
    await runtime.pool.query('DELETE FROM users WHERE id=$1', [stranger.auth.userId]);
    const retained = await service.get(admin, true, prior.reservations[0].id);
    assert.equal(retained.tenant_id, stranger.auth.userId);
    assert.equal(retained.cpf, stranger.input.cpf);
});

test('archive writes survive storage outages and rebuild the dossier on retry', async () => {
    const { id } = await service.create(tenant.auth, booking(['2098-05-01']));
    const doc = pdf('waiting for remote storage');
    const attached = await service.upload(tenant.auth, false, id, 'identity', doc);
    const folder = path.join(runtime.env.reservationStoragePath, id);
    await fs.writeFile(folder, 'fixture obstructing the directory');
    await assert.rejects(sync(id), { code: 'EEXIST' });
    const available = await service.download(tenant.auth, false, id, attached.id);
    assert.deepEqual(available.content, doc.content);
    await fs.unlink(folder);
    await sync(id);
    await sync(id);
    assert.deepEqual(await fs.readFile(path.join(folder, available.name)), doc.content);
    const { rows: [stored] } = await runtime.pool.query(
        'SELECT pending_content,archive_action FROM reservation_documents WHERE id=$1', [attached.id]);
    assert.deepEqual(stored, { pending_content: null, archive_action: null });
});

test('pending holds expire at 90 minutes from creation and the worker releases every date once', async () => {
    const lifecycle = require('../src/services/reservation-lifecycle.service');
    const dates = ['2098-06-01', '2098-06-05'];
    const { id } = await service.create(tenant.auth, booking(dates));
    await runtime.pool.query("UPDATE reservations SET created_at='2025-06-01 10:00:00-04' WHERE id=$1", [id]);
    await lifecycle.processDue('2025-06-01T11:29:59.999-04:00');
    const state = async () => (await runtime.pool.query('SELECT status FROM reservations WHERE id=$1', [id])).rows[0].status;
    assert.equal(await state(), 'PENDENTE');
    await lifecycle.processDue('2025-06-01T11:30:00-04:00');
    assert.equal(await state(), 'CANCELADO');
    await lifecycle.processDue('2025-06-01T11:30:00-04:00');
    const expired = await service.get(tenant.auth, false, id);
    assert.equal(expired.history.filter(e => e.action === 'PENDING_EXPIRED' && e.actor_id === null).length, 1);
    assert.deepEqual((await service.create(tenant.auth, booking(dates))).dates, dates);
});

test('quotes, booking and Pix settlement honor expired holds before the worker runs', async () => {
    const { id, payment } = await toPayment('2098-07-01');
    async function backdate(id) {
        await runtime.pool.query("UPDATE reservations SET created_at=NOW()-INTERVAL '90 minutes' WHERE id=$1", [id]);
    }
    await backdate(id);
    await provider.paymentSettled(id, payment);
    await provider.paymentSettled(id, payment);
    const late = await service.get(tenant.auth, false, id);
    assert.equal(late.status, 'CANCELADO');
    assert.equal(late.history.filter(e => e.action === 'PENDING_EXPIRED').length, 1);
    assert.equal(late.history.filter(e => e.action === 'PAYMENT_AFTER_CANCELLATION').length, 1);
    assert.equal(late.documents.filter(d => d.kind === 'payment').length, 1);
    const dates = ['2098-07-02'];
    await backdate((await service.create(tenant.auth, booking(dates))).id);
    assert.equal((await service.quote(tenant.auth, { dates, coupon: null })).days.length, 1);
    await backdate((await service.create(tenant.auth, booking(dates))).id);
    assert.equal((await service.create(tenant.auth, booking(dates))).status, 'PENDENTE');
});

test('automatic completion uses 22:00 in Campo Grande on the last day and preserves prior cancellations', async () => {
    const lifecycle = require('../src/services/reservation-lifecycle.service');
    const first = await toPayment('2098-08-01', '2098-08-05');
    await provider.paymentSettled(first.id, first.payment);
    const cancelled = await toPayment('2098-08-03');
    await provider.paymentSettled(cancelled.id, cancelled.payment);
    await service.cancel(tenant.auth, false, cancelled.id);

    async function status(id) {
        return (await runtime.pool.query('SELECT status FROM reservations WHERE id=$1', [id])).rows[0].status;
    }
    await lifecycle.processDue('2098-08-02T02:00:00Z');
    assert.equal(await status(first.id), 'CONFIRMADO');
    await lifecycle.processDue('2098-08-06T01:59:59.999Z');
    assert.equal(await status(first.id), 'CONFIRMADO');
    await lifecycle.processDue('2098-08-06T02:00:00Z');
    await lifecycle.processDue('2098-08-06T02:00:01Z');
    const final = await service.get(tenant.auth, false, first.id);
    assert.equal(final.status, 'CONCLUIDO');
    assert.equal(final.history.filter(e => e.action === 'COMPLETED' && e.actor_id === null).length, 1);
    assert.equal(await status(cancelled.id), 'CANCELADO');
});

test('a confirmed booking cannot be cancelled after the rental cutoff even before automatic completion', async () => {
    const { id, payment } = await toPayment('2098-09-01');
    await provider.paymentSettled(id, payment);
    await runtime.pool.query("UPDATE reservation_days SET day='2001-01-01' WHERE reservation_id=$1", [id]);
    await assert.rejects(service.cancel(tenant.auth, false, id), fails(409));
    await assert.rejects(service.cancel(admin, true, id), fails(409));
    await require('../src/services/reservation-lifecycle.service').processDue();
    assert.equal((await service.get(tenant.auth, false, id)).status, 'CONCLUIDO');
});

test('tenant cancellation is available on the eve and restricted to administrators from the first local rental date', async () => {
    const firstDay = '2098-10-01';
    const secondDay = '2098-10-05';
    async function moveFirstDay(id, daysFromToday) {
        await runtime.pool.query(
            `UPDATE reservation_days SET day=(statement_timestamp() AT TIME ZONE 'America/Campo_Grande')::date + $3::int
             WHERE reservation_id=$1 AND day=$2`, [id, firstDay, daysFromToday]);
    }

    const eve = await service.create(tenant.auth, booking([firstDay]));
    await moveFirstDay(eve.id, 1);
    assert.equal((await request('/' + eve.id + '/cancel', { method: 'POST' })).status, 204);

    for (const status of ['PENDENTE', 'CONFIRMADO']) {
        const { id, payment } = await toPayment(firstDay, secondDay);
        if (status === 'CONFIRMADO') await provider.paymentSettled(id, payment);
        await moveFirstDay(id, 0);
        const blocked = await request('/' + id + '/cancel', { method: 'POST' });
        assert.equal(blocked.status, 409);
        assert.match((await blocked.json()).message, /administração/u);
        assert.equal((await request('/admin/' + id + '/cancel', { method: 'POST' })).status, 403);
        assert.equal((await service.get(tenant.auth, false, id)).status, status);
        const holds = await runtime.pool.query('SELECT held FROM reservation_days WHERE reservation_id=$1', [id]);
        assert.deepEqual(holds.rows.map(day => day.held), [true, true]);
        await service.cancel(admin, true, id);
        const result = await service.get(tenant.auth, false, id);
        assert.equal(result.status, 'CANCELADO');
        assert.deepEqual(result.history.filter(e => e.action === 'CANCELLED').map(e => e.actor_id), [admin.userId]);
    }
});

test('quotes and bookings accept dates from tomorrow in Campo Grande and reject the whole selection otherwise', async () => {
    const { rows: [calendar] } = await runtime.pool.query(
        `SELECT (day - 1)::text AS yesterday, day::text AS today, (day + 1)::text AS tomorrow
         FROM (SELECT (statement_timestamp() AT TIME ZONE 'America/Campo_Grande')::date AS day) venue`);
    await runtime.pool.query('INSERT INTO reservation_rates (effective_from,daily_cents) VALUES ($1,$2)',
        [calendar.yesterday, 12345]);
    const quote = dates => request('/quote', { method: 'POST', body: { dates } });
    const create = dates => request('/', { method: 'POST', body: { dates, holderType: 'PF' } });
    for (const dates of [[calendar.yesterday], [calendar.today], [calendar.today, calendar.tomorrow]]) {
        for (const submit of [quote, create]) {
            const rejected = await submit(dates);
            assert.equal(rejected.status, 409);
            assert.match((await rejected.json()).message, /a partir de amanhã/u);
        }
    }
    assert.equal((await quote([calendar.tomorrow])).status, 200);
    const created = await create([calendar.tomorrow]);
    assert.equal(created.status, 201);
    assert.deepEqual((await created.json()).dates, [calendar.tomorrow]);
});

test('public availability returns only dates and statuses, honors expiry, cancellations and settlement', async () => {
    async function month(query) {
        const response = await request('/availability' + query, { user: null });
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('cache-control'), 'no-store');
        const result = await response.json();
        for (const day of result.days) assert.deepEqual(Object.keys(day).sort(), ['date', 'status']);
        return result;
    }
    const current = await month('');
    assert.equal(current.month, current.today.slice(0, 7));
    assert.equal(current.days.find(d => d.date === current.today).status, 'INDISPONIVEL');
    for (const query of ['?month=2098-13', '?month=bad', '?month=2098-01&month=2098-02', '?userId=1']) {
        assert.equal((await request('/availability' + query, { user: null })).status, 400);
    }
    const query = '?month=2098-11';
    const dates = ['2098-11-10', '2098-11-18'];
    const read = async () => (await month(query)).days.filter(d => dates.includes(d.date)).map(d => d.status);
    assert.deepEqual(await read(), ['DISPONIVEL', 'DISPONIVEL']);
    const { id, payment } = await toPayment(...dates);
    assert.deepEqual(await read(), ['PENDENTE', 'PENDENTE']);
    await provider.paymentSettled(id, payment);
    assert.deepEqual(await read(), ['RESERVADO', 'RESERVADO']);
    await service.cancel(tenant.auth, false, id);
    assert.deepEqual(await read(), ['DISPONIVEL', 'DISPONIVEL']);
    const pending = await service.create(tenant.auth, booking(dates));
    await runtime.pool.query("UPDATE reservations SET created_at=NOW()-INTERVAL '90 minutes' WHERE id=$1", [pending.id]);
    assert.deepEqual(await read(), ['DISPONIVEL', 'DISPONIVEL']);
    assert.equal((await month('?month=2104-02')).days.length, 29);
});
