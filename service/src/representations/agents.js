// Representations for the agent-facing resources: delegations,
// confirmations and audit events. Fields that have no value are left out
// rather than sent as null, the same convention Booking follows for bookedBy.

const { minuteToTime } = require("../auth/delegation");

const iso = (value) => new Date(value).toISOString();

function delegationStatus(row, now = new Date()) {
  if (row.revoked_at) return "revoked";
  if (new Date(row.expires_at) <= now) return "expired";
  return "active";
}

function toDelegationRepresentation(row) {
  return {
    id: row.id,
    agentId: row.agent_id,
    actor: `agent:${row.agent_id}`,
    scopes: row.scopes,
    caps: {
      maxBookingsPerDay: row.max_bookings_per_day,
      earliestStartTime: minuteToTime(row.earliest_start_minute),
      latestEndTime: minuteToTime(row.latest_end_minute),
      timeZone: "+07:00"
    },
    status: delegationStatus(row),
    createdAt: iso(row.created_at),
    expiresAt: iso(row.expires_at),
    ...(row.revoked_at && { revokedAt: iso(row.revoked_at) })
  };
}

// Pending past its expiry reads as expired; see db/schema.sql.
function confirmationStatus(row, now = new Date()) {
  if (row.status === "pending" && new Date(row.expires_at) <= now) {
    return "expired";
  }
  return row.status;
}

function toConfirmationRepresentation(row, { cancellation } = {}) {
  return {
    id: row.id,
    action: row.action,
    target: { type: "booking", id: row.target_id },
    reason: row.reason,
    requestedBy: `agent:${row.agent_id}`,
    delegationId: row.delegation_id,
    status: confirmationStatus(row),
    createdAt: iso(row.created_at),
    expiresAt: iso(row.expires_at),
    ...(row.decided_at && { decidedAt: iso(row.decided_at) }),
    ...(cancellation && { cancellation })
  };
}

function toAuditEventRepresentation(row) {
  return {
    id: `evt_${row.id}`,
    occurredAt: iso(row.occurred_at),
    action: row.action,
    outcome: row.outcome,
    target: { type: row.target_type, id: row.target_id },
    ...(row.actor && { actor: row.actor }),
    ...(row.delegation_id && { delegationId: row.delegation_id }),
    ...(row.request_id && { requestId: row.request_id }),
    details: row.details || {}
  };
}

module.exports = {
  delegationStatus,
  confirmationStatus,
  toDelegationRepresentation,
  toConfirmationRepresentation,
  toAuditEventRepresentation
};
