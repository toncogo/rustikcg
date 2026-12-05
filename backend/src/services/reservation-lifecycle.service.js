const pool = require('../config/database');
const withTransaction = require('../utils/with-transaction');
const archive = require('./reservation-archive.service');

const pendingDeadline = "r.created_at + INTERVAL '90 minutes'";

// Only internal column expressions are passed here.
function endOfRental(day) {
    return `((${day} + TIME '22:00') AT TIME ZONE 'America/Campo_Grande')`;
}

const lastDayEnd = endOfRental('(SELECT MAX(d.day) FROM reservation_days d WHERE d.reservation_id=r.id)');

async function cancelLocked(client, id, actor, action) {
    await client.query("UPDATE reservations SET status='CANCELADO',signing_url=NULL,pix_payload=NULL WHERE id=$1", [id]);
    await client.query('UPDATE reservation_days SET held=FALSE WHERE reservation_id=$1', [id]);
    await archive.record(client, id, action, actor);
}

// Lock in a stable order when several expired bookings hold the requested dates.
async function expirePending(client, { id = null, accountId = null, dates = null } = {}, asOf = null) {
    const { rows } = await client.query(
        `SELECT r.id FROM reservations r WHERE r.status='PENDENTE'
         AND ${pendingDeadline} <= COALESCE($4::timestamptz, statement_timestamp())
         AND ($1::uuid IS NULL OR r.id=$1) AND ($2::uuid IS NULL OR r.account_id=$2)
         AND ($3::date[] IS NULL OR EXISTS (SELECT 1 FROM reservation_days d
              WHERE d.reservation_id=r.id AND d.held AND d.day=ANY($3)))
         ORDER BY r.id FOR UPDATE OF r`, [id, accountId, dates, asOf]);
    for (const row of rows) await cancelLocked(client, row.id, null, 'PENDING_EXPIRED');
    return rows.length;
}

async function rentalEnded(client, id, asOf = null) {
    const { rows: [row] } = await client.query(
        `SELECT ${lastDayEnd} <= COALESCE($2::timestamptz, statement_timestamp()) AS ended
         FROM reservations r WHERE r.id=$1`, [id, asOf]);
    return row.ended;
}

async function completeLocked(client, id, actor) {
    await archive.flush(client, id, true);
    await client.query("UPDATE reservations SET status='CONCLUIDO' WHERE id=$1", [id]);
    await archive.record(client, id, 'COMPLETED', actor);
}

async function processDue(asOf = null) {
    await withTransaction(client => expirePending(client, {}, asOf));
    let after = null;
    do {
        const { rows } = await pool.query(
            `SELECT r.id FROM reservations r WHERE r.status='CONFIRMADO'
             AND ${lastDayEnd} <= COALESCE($2::timestamptz, statement_timestamp())
             AND ($1::uuid IS NULL OR r.id>$1) ORDER BY r.id LIMIT 25`, [after, asOf]);
        for (const { id } of rows) {
            try {
                await withTransaction(async client => {
                    const { rows: [row] } = await client.query(
                        "SELECT id FROM reservations WHERE id=$1 AND status='CONFIRMADO' FOR UPDATE SKIP LOCKED", [id]);
                    if (row && await rentalEnded(client, id, asOf)) await completeLocked(client, id, null);
                });
            } catch (error) {
                // Continue with other dossiers. The next pass retries this one.
                console.error('Reservation completion failed', error.code || error.name);
            }
        }
        if (rows.length < 25) return;
        after = rows.at(-1).id;
    } while (true);
}

function startWorker() {
    let stopped = false;
    let timer;
    async function tick() {
        try { await processDue(); } catch (error) {
            console.error('Reservation deadline processing failed', error.code || error.name);
        }
        if (!stopped) timer = setTimeout(tick, 5000).unref();
    }
    void tick();
    return () => { stopped = true; clearTimeout(timer); };
}

module.exports = { pendingDeadline, endOfRental, expirePending, cancelLocked, rentalEnded, completeLocked, processDue, startWorker };
