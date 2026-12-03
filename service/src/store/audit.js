// The audit log: written, never rewritten.
//
// recordAudit is called with the transaction's client wherever a change is
// made, so the record commits with the change. The table itself refuses
// UPDATE, DELETE and TRUNCATE (db/schema.sql), so there is deliberately no
// function here that edits or removes a row.

const pool = require("./db");

// Who did it, read from the principal. `actor` and `delegationId` are set
// only when an agent acted with a delegated token; a student acting in
// person leaves both null.
function whoFrom(principal) {
  return {
    subject: principal.subject,
    actor: principal.actor ?? null,
    delegationId: principal.delegationId ?? null
  };
}

async function recordAudit(
  db,
  {
    subject,
    actor = null,
    delegationId = null,
    action,
    targetType,
    targetId,
    outcome = "succeeded",
    requestId = null,
    details = {}
  }
) {
  await (db || pool).query(
    `
    INSERT INTO audit_log
      (subject, actor, delegation_id, action, target_type, target_id,
       outcome, request_id, details)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
    `,
    [
      subject,
      actor,
      delegationId,
      action,
      targetType,
      targetId,
      outcome,
      requestId,
      JSON.stringify(details)
    ]
  );
}

// Newest first. The constraint is inside the query, as for bookings: a
// caller sees their own trail, and an agent sees only what its own
// delegation did.
async function listAuditEvents({ subject, delegationId, beforeId, limit }) {
  const params = [subject];
  const conditions = ["subject = $1"];

  if (delegationId) {
    params.push(delegationId);
    conditions.push(`delegation_id = $${params.length}`);
  }

  if (beforeId) {
    params.push(beforeId);
    conditions.push(`id < $${params.length}`);
  }

  params.push(limit + 1);

  const result = await pool.query(
    `
    SELECT id, occurred_at, actor, delegation_id, action, target_type,
           target_id, outcome, request_id, details
    FROM audit_log
    WHERE ${conditions.join(" AND ")}
    ORDER BY id DESC
    LIMIT $${params.length}
    `,
    params
  );

  return result.rows;
}

module.exports = {
  whoFrom,
  recordAudit,
  listAuditEvents
};
