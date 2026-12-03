// The human-confirmation gate.
//
// An agent asking for an irreversible action (cancelling a booking: a
// cancelled booking cannot be restored, and the slot may be taken at once)
// gets a pending confirmation instead of the action; see the cancellation
// handler in routes/bookings.js. The action happens only when the student
// approves it here, signed in as themselves.
//
//   GET  /v1/confirmations                          the caller's requests
//   GET  /v1/confirmations/{confirmationId}         one request
//   POST /v1/confirmations/{confirmationId}/approval    do it
//   POST /v1/confirmations/{confirmationId}/rejection   do not
//
// An agent can read its own requests, which is how it learns the outcome. It
// cannot approve or reject anything: a delegated token is refused on both.

const express = require("express");

const requireScope = require("../auth/require-scope");
const { requireHuman } = require("../auth/delegation");
const { mayCancelBooking } = require("../auth/ownership");
const { problem, invalidParam } = require("../problem");
const { computeETag } = require("../etag");
const { CONFIRMATION_ID_PATTERN } = require("../schemas/delegations");
const { withTransaction } = require("../store/transaction");
const {
  findConfirmationById,
  listConfirmationsFor,
  decideConfirmation
} = require("../store/confirmations");
const { findBookingById, cancelBooking } = require("../store/bookings");
const { recordAudit, whoFrom } = require("../store/audit");
const {
  toConfirmationRepresentation,
  confirmationStatus
} = require("../representations/agents");
const {
  toBookingRepresentation,
  toCancellationRepresentation
} = require("../representations/bookings");

const router = express.Router();

const STATUSES = ["pending", "approved", "rejected", "expired"];

// The booking as an agent sees it. bookings:fulfil cannot be delegated, so
// an agent never receives bookedBy; this is the representation whose ETag
// the agent sent, and the one approval compares against.
const AGENT_VIEW = { scopes: [] };

function notFound(res) {
  return problem(res, 404, "not-found", { detail: "Confirmation not found" });
}

// The student sees all of theirs; an agent sees only the ones its own
// delegation asked for. Anything else is the same 404 as a missing id.
function visibleTo(principal, row) {
  if (!row || row.subject !== principal.subject) {
    return false;
  }

  return !principal.delegationId || row.delegation_id === principal.delegationId;
}

function validId(req, res) {
  if (CONFIRMATION_ID_PATTERN.test(req.params.confirmationId)) {
    return true;
  }

  problem(res, 400, "malformed-request", {
    detail: "Invalid confirmationId format"
  });
  return false;
}

router.get("/confirmations", requireScope(), async (req, res) => {
  const unknown = Object.keys(req.query).filter((k) => k !== "status");

  if (unknown.length > 0) {
    return problem(res, 400, "malformed-request", {
      detail: `Unknown query parameter: ${unknown.join(", ")}`,
      "invalid-params": unknown.map((name) =>
        invalidParam(name, "This field is not part of the request")
      )
    });
  }

  const { status } = req.query;

  if (status !== undefined && !STATUSES.includes(status)) {
    return problem(res, 400, "malformed-request", {
      detail: "Invalid status value",
      "invalid-params": [invalidParam("status", `One of: ${STATUSES.join(", ")}`)]
    });
  }

  const rows = await listConfirmationsFor({
    subject: req.principal.subject,
    delegationId: req.principal.delegationId,
    status
  });

  return res
    .status(200)
    .json({ items: rows.map((row) => toConfirmationRepresentation(row)) });
});

router.get("/confirmations/:confirmationId", requireScope(), async (req, res) => {
  if (!validId(req, res)) {
    return undefined;
  }

  const row = await findConfirmationById(req.params.confirmationId);

  if (!visibleTo(req.principal, row)) {
    return notFound(res);
  }

  return res.status(200).json(toConfirmationRepresentation(row));
});

// ---------------------------------------------------------------------
// POST /v1/confirmations/{confirmationId}/approval
//
// Runs the action the agent asked for, under the student's own authority,
// in one transaction with its audit records. Approving twice is 200 both
// times; approving one that was rejected or has expired is 409.
// ---------------------------------------------------------------------
router.post(
  "/confirmations/:confirmationId/approval",
  requireScope("bookings:write"),
  requireHuman,
  async (req, res) => {
    if (!validId(req, res)) {
      return undefined;
    }

    const id = req.params.confirmationId;

    const outcome = await withTransaction(async (db) => {
      const confirmation = await findConfirmationById(id, db, { forUpdate: true });

      if (!visibleTo(req.principal, confirmation)) {
        return { notFound: true };
      }

      const status = confirmationStatus(confirmation);

      if (status === "approved") {
        return { confirmation };
      }

      if (status !== "pending") {
        return { notPending: status };
      }

      const booking = await findBookingById(confirmation.target_id, db);

      // The ownership check again, at the moment of acting: the student
      // approving must still be allowed to cancel this booking.
      if (!booking || !mayCancelBooking(req.principal, booking)) {
        return { notFound: true };
      }

      let cancelledRow = booking;

      // Already cancelled by somebody else in the meantime: the end state
      // the agent asked for holds, so approving changes nothing more.
      if (booking.status !== "cancelled") {
        const current = computeETag(toBookingRepresentation(booking, AGENT_VIEW));

        if (current !== confirmation.target_etag) {
          return { stale: current };
        }

        cancelledRow = await cancelBooking(booking.id, confirmation.reason, db);

        // The change itself. The subject is the student and the actor the
        // agent that asked for it; `approvedBy` records that the student
        // confirmed it in person.
        await recordAudit(db, {
          subject: confirmation.subject,
          actor: `agent:${confirmation.agent_id}`,
          delegationId: confirmation.delegation_id,
          action: "booking.cancel",
          targetType: "booking",
          targetId: booking.id,
          requestId: req.id,
          details: {
            reason: confirmation.reason,
            confirmationId: id,
            approvedBy: req.principal.subject
          }
        });
      }

      const decided = await decideConfirmation(db, id, "approved");

      await recordAudit(db, {
        ...whoFrom(req.principal),
        action: "confirmation.approve",
        targetType: "confirmation",
        targetId: id,
        requestId: req.id,
        details: { action: confirmation.action, bookingId: confirmation.target_id }
      });

      return {
        confirmation: decided,
        cancellation: toCancellationRepresentation(cancelledRow)
      };
    });

    if (outcome.notFound) {
      return notFound(res);
    }

    if (outcome.notPending) {
      return problem(res, 409, "confirmation-not-pending", {
        detail: `This confirmation is ${outcome.notPending}; only a pending one can be approved.`,
        confirmationStatus: outcome.notPending
      });
    }

    if (outcome.stale) {
      res.set("ETag", outcome.stale);
      return problem(res, 412, "precondition-failed", {
        detail:
          "The booking changed after the agent asked to cancel it. Nothing " +
          "has been modified. Reject this request and look at the booking again.",
        currentVersion: outcome.stale
      });
    }

    return res.status(200).json(
      toConfirmationRepresentation(outcome.confirmation, {
        cancellation: outcome.cancellation
      })
    );
  }
);

// ---------------------------------------------------------------------
// POST /v1/confirmations/{confirmationId}/rejection
//
// Rejecting one that already expired is allowed and records the decision;
// rejecting one that was approved is 409, because the action has happened.
// ---------------------------------------------------------------------
router.post(
  "/confirmations/:confirmationId/rejection",
  requireScope(),
  requireHuman,
  async (req, res) => {
    if (!validId(req, res)) {
      return undefined;
    }

    const id = req.params.confirmationId;

    const outcome = await withTransaction(async (db) => {
      const confirmation = await findConfirmationById(id, db, { forUpdate: true });

      if (!visibleTo(req.principal, confirmation)) {
        return { notFound: true };
      }

      if (confirmation.status === "rejected") {
        return { confirmation };
      }

      if (confirmation.status === "approved") {
        return { notPending: "approved" };
      }

      const decided = await decideConfirmation(db, id, "rejected");

      await recordAudit(db, {
        ...whoFrom(req.principal),
        action: "confirmation.reject",
        targetType: "confirmation",
        targetId: id,
        requestId: req.id,
        details: { action: confirmation.action, bookingId: confirmation.target_id }
      });

      return { confirmation: decided };
    });

    if (outcome.notFound) {
      return notFound(res);
    }

    if (outcome.notPending) {
      return problem(res, 409, "confirmation-not-pending", {
        detail: "This confirmation was already approved, so the action has happened.",
        confirmationStatus: outcome.notPending
      });
    }

    return res.status(200).json(toConfirmationRepresentation(outcome.confirmation));
  }
);

module.exports = router;
