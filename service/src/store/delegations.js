// Delegations: a student's grant of limited authority to one agent.

const pool = require("./db");

const COLUMNS = `
  id, subject, agent_id, scopes, max_bookings_per_day,
  earliest_start_minute, latest_end_minute,
  created_at, expires_at, revoked_at
`;

async function insertDelegation(
  db,
  {
    id,
    subject,
    agentId,
    scopes,
    maxBookingsPerDay,
    earliestStartMinute,
    latestEndMinute,
    expiresAt
  }
) {
  const result = await db.query(
    `
    INSERT INTO delegations
      (id, subject, agent_id, scopes, max_bookings_per_day,
       earliest_start_minute, latest_end_minute, expires_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
    RETURNING ${COLUMNS}
    `,
    [
      id,
      subject,
      agentId,
      scopes,
      maxBookingsPerDay,
      earliestStartMinute,
      latestEndMinute,
      expiresAt
    ]
  );
  return result.rows[0];
}

async function findDelegationById(id, db = pool) {
  const result = await db.query(
    `SELECT ${COLUMNS} FROM delegations WHERE id = $1`,
    [id]
  );
  return result.rows[0] || null;
}

// Taken at the start of a booking made by an agent, and held until the
// transaction ends. Two requests from the same agent therefore count its
// bookings one after the other, so a burst cannot slip past the daily cap
// by being counted at the same moment.
async function lockDelegation(db, id) {
  const result = await db.query(
    `SELECT ${COLUMNS} FROM delegations WHERE id = $1 FOR UPDATE`,
    [id]
  );
  return result.rows[0] || null;
}

async function listDelegationsFor(subject, limit = 100) {
  const result = await pool.query(
    `
    SELECT ${COLUMNS}
    FROM delegations
    WHERE subject = $1
    ORDER BY created_at DESC, id DESC
    LIMIT $2
    `,
    [subject, limit]
  );
  return result.rows;
}

// Guarded on revoked_at IS NULL, so revoking twice touches no row the second
// time and the first moment of revocation is the one kept.
async function revokeDelegation(db, id) {
  const result = await db.query(
    `
    UPDATE delegations
    SET revoked_at = now()
    WHERE id = $1 AND revoked_at IS NULL
    RETURNING ${COLUMNS}
    `,
    [id]
  );
  return result.rows[0] || null;
}

// Every booking this delegation made since `since`, whatever has happened to
// it since. A booking the agent made and then had cancelled still counts: the
// cap limits what the agent does, not what is left standing.
async function countBookingsMadeSince(db, delegationId, since) {
  const result = await db.query(
    `
    SELECT count(*)::int AS made
    FROM bookings
    WHERE delegation_id = $1 AND created_at >= $2
    `,
    [delegationId, since]
  );
  return result.rows[0].made;
}

module.exports = {
  insertDelegation,
  findDelegationById,
  lockDelegation,
  listDelegationsFor,
  revokeDelegation,
  countBookingsMadeSince
};
