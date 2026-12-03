// Runs `work` inside one database transaction on one connection.
//
// Every store function takes an optional `db` argument. Passing the client
// handed to `work` puts that statement in this transaction; leaving it out
// uses the pool, as before. That is how a change and its audit record are
// committed together or not at all: both are written through the same client
// between one BEGIN and one COMMIT.
//
// `work` returns a value rather than writing the response itself, so the
// handler answers only after the transaction has committed. Answering from
// inside would tell the client "done" about a change that could still roll
// back.

const pool = require("./db");

async function withTransaction(work) {
  const client = await pool.connect();

  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

module.exports = { withTransaction };
