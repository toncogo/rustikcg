const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const env = require('../config/env');
const pool = require('../config/database');
const withTransaction = require('../utils/with-transaction');
const HttpError = require('../utils/http-error');
const { extensions } = require('../utils/reservation-validation');

function digest(bytes) {
    return createHash('sha256').update(bytes).digest('hex');
}

function fileName(doc) {
    return doc.kind + '-' + doc.id + '.' + extensions[doc.mime];
}

function location(doc) {
    return path.join(env.reservationStoragePath, doc.reservation_id, fileName(doc));
}

async function record(client, id, action, actor = null, documentId = null) {
    await client.query(
        'INSERT INTO reservation_events (reservation_id,action,actor_id,document_id) VALUES ($1,$2,$3,$4)',
        [id, action, actor, documentId]);
}

async function attach(client, id, kind, source, actor, { mime, content }) {
    const { rows: [doc] } = await client.query(
        `INSERT INTO reservation_documents (reservation_id,kind,source,actor_id,mime,sha256,size_bytes,
             archive_action,pending_content) VALUES ($1,$2,$3,$4,$5,$6,$7,'WRITE',$8) RETURNING id`,
        [id, kind, source, actor, mime, digest(content), content.length, content]);
    await record(client, id, 'ATTACHED', actor, doc.id);
    return doc.id;
}

async function retire(client, id, kind, actor) {
    const { rows: [doc] } = await client.query(
        `UPDATE reservation_documents SET retired_at=NOW(), archive_action='REMOVE', pending_content=NULL
         WHERE reservation_id=$1 AND kind=$2 AND retired_at IS NULL RETURNING id`, [id, kind]);
    if (doc) await record(client, id, 'REPLACED', actor, doc.id);
}

async function bytes(doc) {
    const data = doc.pending_content ? Buffer.from(doc.pending_content) : await fs.readFile(location(doc));
    if (digest(data) !== doc.sha256) throw new HttpError(503, 'ARCHIVE_INTEGRITY', 'Falha ao verificar a integridade do documento.');
    return data;
}

async function syncDirectory(directory) {
    const dir = await fs.open(directory, 'r');
    try { await dir.sync(); } finally { await dir.close(); }
}

async function writeAtomic(target, data) {
    const tmp = target + '.tmp';
    const handle = await fs.open(tmp, 'w', 0o600);
    try {
        await handle.writeFile(data);
        await handle.sync();
    } finally { await handle.close(); }
    await fs.rename(tmp, target);
}

// The caller holds the reservation row lock. SQL retains replayable work until commit.
async function flush(client, id, verifyAll = false) {
    const directory = path.join(env.reservationStoragePath, id);
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    await syncDirectory(env.reservationStoragePath);
    const { rows } = await client.query(
        `SELECT id FROM reservation_documents WHERE reservation_id=$1 AND
         (archive_action IS NOT NULL OR ($2 AND retired_at IS NULL))
         ORDER BY (archive_action = 'REMOVE') NULLS FIRST, id`, [id, verifyAll]);
    for (const row of rows) {
        const { rows: [doc] } = await client.query('SELECT * FROM reservation_documents WHERE id=$1', [row.id]);
        const target = location(doc);
        if (doc.archive_action === 'WRITE') {
            await writeAtomic(target, await bytes(doc));
            await bytes({ ...doc, pending_content: null });
        } else if (doc.archive_action === 'REMOVE') {
            await fs.rm(target, { force: true });
            await fs.rm(target + '.tmp', { force: true });
        } else {
            await bytes(doc);
            continue;
        }
        await client.query('UPDATE reservation_documents SET archive_action=NULL,pending_content=NULL WHERE id=$1', [doc.id]);
    }
    const { rows: docs } = await client.query(
        `SELECT id,kind,source,actor_id,mime,size_bytes,sha256,created_at FROM reservation_documents
         WHERE reservation_id=$1 AND retired_at IS NULL ORDER BY kind,created_at,id`, [id]);
    const manifest = { reservation_id: id, documents: docs.map(doc => ({ ...doc, file: fileName(doc) })) };
    await writeAtomic(path.join(directory, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
    await syncDirectory(directory);
}

async function drain() {
    let cursor = null;
    for (;;) {
        const { rows } = await pool.query(
            `SELECT DISTINCT reservation_id FROM reservation_documents WHERE archive_action IS NOT NULL
             AND ($1::uuid IS NULL OR reservation_id > $1) ORDER BY reservation_id LIMIT 25`, [cursor]);
        for (const { reservation_id: id } of rows) {
            try {
                await withTransaction(async client => {
                    await client.query('SELECT id FROM reservations WHERE id=$1 FOR UPDATE', [id]);
                    await flush(client, id);
                });
            } catch (error) {
                console.error('Reservation archive sync failed', error.code || error.name);
            }
            cursor = id;
        }
        if (rows.length < 25) return;
    }
}

function startWorker() {
    let stopped = false;
    let timer;
    async function tick() {
        try { await drain(); } catch (error) {
            console.error('Reservation archive queue unavailable', error.code || error.name);
        }
        if (!stopped) timer = setTimeout(tick, 5000).unref();
    }
    void tick();
    return () => { stopped = true; clearTimeout(timer); };
}

module.exports = { digest, fileName, record, attach, retire, bytes, flush, startWorker };
