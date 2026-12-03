// Confirmations: irreversible actions an agent asked for and a human has to
// approve before they happen.

const pool = require("./db");

const COLUMNS = `
  c.id, c.subject, c.delegation_id, c.action, c.target_id, c.reason,
  c.target_etag, c.status, c.created_at, c.expires_at, c.decided_at,
  d.agent_id
`;

const FROM = "FROM confirmations c JOIN delegations d ON d.id = c.delegation_id";

async function insertConfirmation(
  db,
  { id, subject, delegationId, action, targetId, reason, targetEtag, expiresAt }
) {
  await db.query(
    `
    INSERT INTO confirmations
      (id, subject, delegation_id, action, target_id, reason, target_etag,
       status, expires_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', $8)
    `,
    [id, subject, delegationId, action, targetId, reason, targetEtag, expiresAt]
  );
  return findConfirmationById(id, db);
}

// FOR UPDATE when deciding, so two approvals of the same confirmation run one
// after the other and the second sees the first one's decision.
async function findConfirmationById(id, db = pool, { forUpdate = false } = {}) {
  const result = await db.query(
    `SELECT ${COLUMNS} ${FROM} WHERE c.id = $1 ${forUpdate ? "FOR UPDATE OF c" : ""}`,
    [id]
  );
  return result.rows[0] || null;
}

// An agent that asks twice to cancel the same booking gets the request it
// already made, rather than a second one for the student to wade through.
async function findPendingConfirmation(db, { delegationId, action, targetId }) {
  const result = await db.query(
    `
    SELECT ${COLUMNS} ${FROM}
    WHERE c.delegation_id = $1 AND c.action = $2 AND c.target_id = $3
      AND c.status = 'pending' AND c.expires_at > now()
    ORDER BY c.created_at DESC
    LIMIT 1
    `,
    [delegationId, action, targetId]
  );
  return result.rows[0] || null;
}

// `expired` is derived, not stored: a pending row past its expiry.
async function listConfirmationsFor({ subject, delegationId, status, limit = 100 }) {
  const params = [subject];
  const conditions = ["c.subject = $1"];

  if (delegationId) {
    params.push(delegationId);
    conditions.push(`c.delegation_id = $${params.length}`);
  }

  if (status === "pending") {
    conditions.push("c.status = 'pending' AND c.expires_at > now()");
  } else if (status === "expired") {
    conditions.push("c.status = 'pending' AND c.expires_at <= now()");
  } else if (status) {
    params.push(status);
    conditions.push(`c.status = $${params.length}`);
  }

  params.push(limit);

  const result = await pool.query(
    `
    SELECT ${COLUMNS} ${FROM}
    WHERE ${conditions.join(" AND ")}
    ORDER BY c.created_at DESC, c.id DESC
    LIMIT $${params.length}
    `,
    params
  );
  return result.rows;
}

async function decideConfirmation(db, id, status) {
  await db.query(
    `
    UPDATE confirmations
    SET status = $2, decided_at = now()
    WHERE id = $1 AND status = 'pending'
    `,
    [id, status]
  );
  return findConfirmationById(id, db);
}

// When a delegation is revoked, whatever it still had waiting is refused with
// it. The student withdrew their trust in the agent; a request the agent made
// before that should not survive to be approved by accident.
async function rejectPendingForDelegation(db, delegationId) {
  const result = await db.query(
    `
    UPDATE confirmations
    SET status = 'rejected', decided_at = now()
    WHERE delegation_id = $1 AND status = 'pending'
    `,
    [delegationId]
  );
  return result.rowCount;
}

module.exports = {
  insertConfirmation,
  findConfirmationById,
  findPendingConfirmation,
  listConfirmationsFor,
  decideConfirmation,
  rejectPendingForDelegation
};
