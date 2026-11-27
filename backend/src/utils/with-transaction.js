const pool = require('../config/database');

async function withTransaction(work) {
  const client = await pool.connect();
  let clientReleased = false;
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      client.release(rollbackError);
      clientReleased = true;
    }
    throw error;
  } finally {
    if (!clientReleased) client.release();
  }
}

module.exports = withTransaction;
