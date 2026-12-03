// Delegations: how a student lets an AI agent act for them, within limits,
// and how they take that back.
//
//   POST /v1/delegations                        grant (the token exchange)
//   GET  /v1/delegations                        the student's grants
//   GET  /v1/delegations/{delegationId}         one grant
//   POST /v1/delegations/{delegationId}/revocation   withdraw it
//
// Granting and revoking need the student in person: a delegated token is
// refused on both, so an agent can neither widen its own authority nor
// stop the student from withdrawing it.

const express = require("express");

const requireScope = require("../auth/require-scope");
const { requireHuman, isDelegated } = require("../auth/delegation");
const {
  delegationAvailable,
  issueDelegatedToken
} = require("../auth/delegation-token");
const { problem, invalidParam, forbidden } = require("../problem");
const {
  parseNewDelegation,
  DELEGATION_ID_PATTERN
} = require("../schemas/delegations");
const { withTransaction } = require("../store/transaction");
const {
  insertDelegation,
  findDelegationById,
  listDelegationsFor,
  revokeDelegation
} = require("../store/delegations");
const { rejectPendingForDelegation } = require("../store/confirmations");
const { recordAudit, whoFrom } = require("../store/audit");
const { toDelegationRepresentation } = require("../representations/agents");
const { newId } = require("../ids");

const router = express.Router();

function notFound(res) {
  return problem(res, 404, "not-found", { detail: "Delegation not found" });
}

function refuseUnknownQuery(req, res, allowed = []) {
  const unknown = Object.keys(req.query).filter((k) => !allowed.includes(k));

  if (unknown.length === 0) {
    return false;
  }

  problem(res, 400, "malformed-request", {
    detail: `Unknown query parameter: ${unknown.join(", ")}`,
    "invalid-params": unknown.map((name) =>
      invalidParam(name, "This field is not part of the request")
    )
  });
  return true;
}

// ---------------------------------------------------------------------
// POST /v1/delegations — the token exchange.
// ---------------------------------------------------------------------
router.post("/delegations", requireScope(), requireHuman, async (req, res) => {
  if (!delegationAvailable()) {
    return problem(res, 503, "delegation-unavailable", {
      detail:
        "This service has no DELEGATION_SECRET configured, so it cannot " +
        "issue tokens to agents."
    });
  }

  const parsed = parseNewDelegation(req.body);

  if (!parsed.ok) {
    return problem(res, 400, "malformed-request", {
      detail: "One or more fields do not match the documented schema",
      "invalid-params": parsed.invalidParams
    });
  }

  const grant = parsed.data;

  if (grant.latestEndMinute <= grant.earliestStartMinute) {
    return problem(res, 422, "validation-failed", {
      detail: "caps.latestEndTime must be after caps.earliestStartTime",
      "invalid-params": [
        invalidParam("caps.latestEndTime", "The booking window must end after it starts")
      ]
    });
  }

  // A student can hand on only what they hold. Asking to delegate a scope
  // the caller's own token lacks is the same refusal as using it directly.
  const notHeld = grant.scopes.filter((s) => !req.principal.scopes.includes(s));

  if (notHeld.length > 0) {
    return forbidden(res, notHeld);
  }

  const id = newId("dlg");
  const expiresAt = new Date(Date.now() + grant.expiresInMinutes * 60_000);

  const { row, accessToken } = await withTransaction(async (db) => {
    const inserted = await insertDelegation(db, {
      id,
      subject: req.principal.subject,
      agentId: grant.agentId,
      scopes: grant.scopes,
      maxBookingsPerDay: grant.maxBookingsPerDay,
      earliestStartMinute: grant.earliestStartMinute,
      latestEndMinute: grant.latestEndMinute,
      expiresAt
    });

    await recordAudit(db, {
      ...whoFrom(req.principal),
      action: "delegation.grant",
      targetType: "delegation",
      targetId: id,
      requestId: req.id,
      details: {
        agentId: grant.agentId,
        scopes: grant.scopes,
        maxBookingsPerDay: grant.maxBookingsPerDay,
        earliestStartTime: grant.earliestStartTime,
        latestEndTime: grant.latestEndTime,
        expiresAt: expiresAt.toISOString()
      }
    });

    // Signed inside the transaction, so a failure to sign leaves no grant
    // behind that the student never received a token for.
    const token = await issueDelegatedToken({
      subject: req.principal.subject,
      agentId: grant.agentId,
      scopes: grant.scopes,
      delegationId: id,
      expiresAt
    });

    return { row: inserted, accessToken: token };
  });

  // A response carrying a credential must not be stored by any cache
  // (RFC 6749 section 5.1).
  res.set("Cache-Control", "no-store");

  return res
    .status(201)
    .location(`/v1/delegations/${id}`)
    .json({
      ...toDelegationRepresentation(row),
      accessToken,
      tokenType: "Bearer"
    });
});

// ---------------------------------------------------------------------
// GET /v1/delegations — the student's own grants, newest first.
// ---------------------------------------------------------------------
router.get("/delegations", requireScope(), requireHuman, async (req, res) => {
  if (refuseUnknownQuery(req, res)) {
    return undefined;
  }

  const rows = await listDelegationsFor(req.principal.subject);

  return res.status(200).json({ items: rows.map(toDelegationRepresentation) });
});

// ---------------------------------------------------------------------
// GET /v1/delegations/{delegationId}
//
// The student may read any of their own. An agent may read the one its own
// token was issued under, so it can learn its caps before it hits them, and
// no other: the same 404 for "not yours" and "does not exist" as bookings.
// ---------------------------------------------------------------------
router.get("/delegations/:delegationId", requireScope(), async (req, res) => {
  const { delegationId } = req.params;

  if (!DELEGATION_ID_PATTERN.test(delegationId)) {
    return problem(res, 400, "malformed-request", {
      detail: "Invalid delegationId format"
    });
  }

  const row = await findDelegationById(delegationId);

  if (!row || row.subject !== req.principal.subject) {
    return notFound(res);
  }

  if (isDelegated(req.principal) && req.principal.delegationId !== row.id) {
    return notFound(res);
  }

  return res.status(200).json(toDelegationRepresentation(row));
});

// ---------------------------------------------------------------------
// POST /v1/delegations/{delegationId}/revocation
//
// No If-Match, unlike the other transitions. Withdrawing an agent's access is
// a safety action, and must never be refused because the student's copy of
// the grant was out of date. Revoking twice is 200 both times.
// ---------------------------------------------------------------------
router.post(
  "/delegations/:delegationId/revocation",
  requireScope(),
  requireHuman,
  async (req, res) => {
    const { delegationId } = req.params;

    if (!DELEGATION_ID_PATTERN.test(delegationId)) {
      return problem(res, 400, "malformed-request", {
        detail: "Invalid delegationId format"
      });
    }

    const row = await findDelegationById(delegationId);

    if (!row || row.subject !== req.principal.subject) {
      return notFound(res);
    }

    if (row.revoked_at) {
      return res.status(200).json(toDelegationRepresentation(row));
    }

    const revoked = await withTransaction(async (db) => {
      const updated = await revokeDelegation(db, delegationId);

      // Revoked by a concurrent request between the read and this write.
      if (!updated) {
        return findDelegationById(delegationId, db);
      }

      const rejected = await rejectPendingForDelegation(db, delegationId);

      await recordAudit(db, {
        ...whoFrom(req.principal),
        action: "delegation.revoke",
        targetType: "delegation",
        targetId: delegationId,
        requestId: req.id,
        details: {
          agentId: row.agent_id,
          pendingConfirmationsRejected: rejected
        }
      });

      return updated;
    });

    return res.status(200).json(toDelegationRepresentation(revoked));
  }
);

module.exports = router;
