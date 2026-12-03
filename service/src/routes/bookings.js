const { createHash, randomUUID } = require("node:crypto");
const express = require("express");

const {
  checkIdempotencyKey,
  saveIdempotencyKey,
  findOverlappingBooking,
  createBooking,
  findBookingById,
  listForPrincipal,
  cancelBooking
} = require("../store/bookings");
const { findCourtById } = require("../store/courts");
const {
  toBookingRepresentation,
  toCancellationRepresentation
} = require("../representations/bookings");
const {
  parseNewBooking,
  parseCancellation,
  isValidIdempotencyKey
} = require("../schemas/bookings");
const { problem, invalidParam } = require("../problem");
const requireScope = require("../auth/require-scope");
const {
  computeETag,
  requirePrecondition,
  sendRepresentation
} = require("../etag");
const { mayReadBooking, mayCancelBooking } = require("../auth/ownership");
const {
  CONFIRMATION_TTL_MINUTES,
  isDelegated,
  startOfWibDay,
  bookingWindowRefusal,
  dailyCapRefusal
} = require("../auth/delegation");
const { withTransaction } = require("../store/transaction");
const { recordAudit, whoFrom } = require("../store/audit");
const {
  lockDelegation,
  countBookingsMadeSince
} = require("../store/delegations");
const {
  insertConfirmation,
  findPendingConfirmation
} = require("../store/confirmations");
const { toConfirmationRepresentation } = require("../representations/agents");
const { newId } = require("../ids");

const router = express.Router();

const BOOKING_ID_PATTERN = /^bkg_[A-Za-z0-9]{3,}$/;

// Lines 3 and 4 of the five-line pattern must be indistinguishable: same
// status, same type, same body. Routing both through one function is how
// that stays true — if the "not yours" branch ever gains a more specific
// message, enumeration works again through the body even though the status
// codes still match.
function notFound(res) {
  return problem(res, 404, "not-found", { detail: "Booking not found" });
}

function newBookingId() {
  return `bkg_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

// Key order must not change the hash, or a retry would look like a reuse.
function hashBody(body) {
  const canonical = JSON.stringify({
    courtId: body.courtId,
    startTime: body.startTime,
    endTime: body.endTime
  });
  return createHash("sha256").update(canonical).digest("hex");
}

router.post(
  "/bookings",
  requireScope("bookings:write"),
  async (req, res) => {
  // Validation
  const idempotencyKey = req.get("Idempotency-Key")?.trim();

  if (!isValidIdempotencyKey(idempotencyKey)) {
    return problem(res, 400, "malformed-request", {
      detail:
        "Idempotency-Key header is required and must be a version-4 UUID with hyphens"
    });
  }

  const parsed = parseNewBooking(req.body);

  if (!parsed.ok) {
    return problem(res, 400, "malformed-request", {
      detail: "One or more fields do not match the documented schema",
      "invalid-params": parsed.invalidParams
    });
  }

  const { courtId, startTime, endTime } = parsed.data;

  // Each field is valid on its own, but the pair is unusable.
  if (Date.parse(endTime) <= Date.parse(startTime)) {
    return problem(res, 422, "validation-failed", {
      detail: "endTime must be after startTime",
      "invalid-params": [
        invalidParam("endTime", "The end time must be after the start time")
      ]
    });
  }

  // Idempotency, before any consequential work
  const bodyHash = hashBody(parsed.data);
  const existing = await checkIdempotencyKey(idempotencyKey);

  if (existing) {
    if (existing.body_hash !== bodyHash) {
      return problem(res, 409, "idempotency-key-reuse", {
        detail:
          "This Idempotency-Key was already used for a request with a different body"
      });
    }

    const storedBody = JSON.parse(existing.response_body);
    return res
      .status(existing.response_status)
      .location(`/v1/bookings/${storedBody.id}`)
      .json(storedBody);
  }

  // Work, in one transaction. The booking, its idempotency record and its
  // audit record commit together or not at all, so the audit log can never
  // describe a booking that does not exist or miss one that does.
  const principal = req.principal;

  const outcome = await withTransaction(async (db) => {
    // An agent's booking passes its delegation's caps first. The delegation
    // row stays locked until this transaction ends, so two bookings from the
    // same agent are counted one after the other and a burst cannot slip
    // past the daily cap.
    if (isDelegated(principal)) {
      const delegation = await lockDelegation(db, principal.delegationId);
      const madeToday = await countBookingsMadeSince(
        db,
        delegation.id,
        startOfWibDay(new Date())
      );

      const refusal =
        bookingWindowRefusal(delegation, startTime, endTime) ||
        dailyCapRefusal(delegation, madeToday);

      if (refusal) {
        return { refusal };
      }
    }

    const court = await findCourtById(courtId, db);

    if (!court) {
      return { unknownCourt: true };
    }

    if (court.status !== "active" || !court.is_available) {
      return { unavailableCourt: court };
    }

    const clash = await findOverlappingBooking(courtId, startTime, endTime, db);

    if (clash) {
      return { clash };
    }

    // The caller's own subject is what makes this booking theirs. It comes
    // from the verified token and never from the request body, so a client
    // cannot create a booking in somebody else's name. With a delegated
    // token that subject is still the student; the agent is recorded beside
    // it, not instead of it.
    const booking = await createBooking(
      newBookingId(),
      courtId,
      startTime,
      endTime,
      principal.subject,
      { db, delegationId: principal.delegationId }
    );

    const representation = toBookingRepresentation(booking, principal);

    await saveIdempotencyKey(
      idempotencyKey,
      bodyHash,
      201,
      JSON.stringify(representation),
      db
    );

    await recordAudit(db, {
      ...whoFrom(principal),
      action: "booking.create",
      targetType: "booking",
      targetId: booking.id,
      requestId: req.id,
      details: { courtId, startTime, endTime }
    });

    return { representation };
  });

  if (outcome.refusal) {
    // Nothing changed, so there is no change for this record to join. It is
    // still written: what an agent tried and was stopped from doing is
    // exactly what the student will want to see in their audit trail.
    await recordAudit(null, {
      ...whoFrom(principal),
      action: "booking.create",
      targetType: "court",
      targetId: courtId,
      outcome: "refused",
      requestId: req.id,
      details: { cap: outcome.refusal.cap, startTime, endTime }
    });

    return problem(res, 403, "delegation-cap-exceeded", {
      detail: outcome.refusal.detail,
      cap: outcome.refusal.cap,
      limit: outcome.refusal.limit
    });
  }

  if (outcome.unknownCourt) {
    return problem(res, 422, "validation-failed", {
      detail: `Court ${courtId} does not exist`,
      "invalid-params": [
        invalidParam("courtId", "That court does not exist. Choose one from the court list")
      ]
    });
  }

  if (outcome.unavailableCourt) {
    return problem(res, 409, "court-slot-unavailable", {
      detail: `Court ${courtId} is retired or not available for booking`,
      courtId: outcome.unavailableCourt.id,
      status: outcome.unavailableCourt.status
    });
  }

  if (outcome.clash) {
    return problem(res, 409, "court-slot-unavailable", {
      detail: "That court is already booked for an overlapping time slot",
      courtId,
      conflictingBookingId: outcome.clash.id
    });
  }

  const { representation } = outcome;

  // Response
  return res
    .status(201)
    .location(`/v1/bookings/${representation.id}`)
    .json(representation);
});

// ---------------------------------------------------------------------
// GET /v1/bookings — the collection.
//
// There is no ownerId parameter. Who the caller is comes from the token, so
// there is nothing here for a client to change in order to see somebody
// else's page. The constraint is applied inside the SQL; see
// store/bookings.js listForPrincipal.
// ---------------------------------------------------------------------
const LIST_BOOKINGS_PARAMS = ["status", "limit", "cursor"];

router.get("/bookings", requireScope("bookings:read"), async (req, res) => {
  const { status, limit, cursor } = req.query;

  const unknown = Object.keys(req.query).filter(
    (k) => !LIST_BOOKINGS_PARAMS.includes(k)
  );

  if (unknown.length > 0) {
    return problem(res, 400, "malformed-request", {
      detail: `Unknown query parameter: ${unknown.join(", ")}`,
      "invalid-params": unknown.map((name) =>
        invalidParam(name, "This field is not part of the request")
      )
    });
  }

  let parsedLimit = 20;

  if (limit !== undefined) {
    parsedLimit = Number(limit);

    if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) {
      return problem(res, 400, "malformed-request", {
        detail: "Invalid limit value"
      });
    }
  }

  if (status !== undefined && !["confirmed", "cancelled"].includes(status)) {
    return problem(res, 400, "malformed-request", {
      detail: "Invalid status value"
    });
  }

  const decodedCursor =
    cursor === undefined || cursor === ""
      ? undefined
      : Buffer.from(cursor, "base64").toString("utf8");

  // A cursor that does not decode to a booking id names no position, so
  // nothing follows it. Answered here rather than passed to the database,
  // which rejects the arbitrary bytes such a cursor can carry.
  if (decodedCursor !== undefined && !BOOKING_ID_PATTERN.test(decodedCursor)) {
    return res.status(200).json({ items: [] });
  }

  // Work
  const bookings = await listForPrincipal(req.principal, {
    status,
    limit: parsedLimit,
    cursor: decodedCursor
  });

  const hasNextPage = bookings.length > parsedLimit;

  if (hasNextPage) {
    bookings.pop();
  }

  // Representation
  const items = bookings.map((b) => toBookingRepresentation(b, req.principal));

  const nextCursor = hasNextPage
    ? Buffer.from(bookings[bookings.length - 1].id).toString("base64")
    : undefined;

  // A.7 — the polled collection. The ETag is derived from this student's
  // own representation, so two students polling at the same moment get
  // different tags and neither can learn anything about the other's list.
  return sendRepresentation(req, res, {
    items,
    ...(nextCursor && { nextCursor })
  });
});

// ---------------------------------------------------------------------
// GET /v1/bookings/{bookingId} — the five-line pattern. The order is fixed
// and must not be swapped.
// ---------------------------------------------------------------------
router.get(
  "/bookings/:bookingId",
  requireScope("bookings:read"),
  async (req, res) => {
    const { bookingId } = req.params;

    // 1. validate -> 400
    if (!BOOKING_ID_PATTERN.test(bookingId)) {
      return problem(res, 400, "malformed-request", {
        detail: "Invalid bookingId format"
      });
    }

    // 2. load the object
    const booking = await findBookingById(bookingId);

    // 3. absent -> 404
    if (!booking) {
      return notFound(res);
    }

    // 4. not yours -> identical 404
    if (!mayReadBooking(req.principal, booking)) {
      return notFound(res);
    }

    // 5. representation. The ETag travels back in If-Match when this
    // booking is cancelled (A.8), which is what makes the lost update
    // detectable.
    return sendRepresentation(
      req,
      res,
      toBookingRepresentation(booking, req.principal)
    );
  }
);

// ---------------------------------------------------------------------
// POST /v1/bookings/{bookingId}/cancellation — the same pattern on a write.
//
// The check runs before anything is stored. A handler that cancelled the
// booking and then returned 404 would be answering correctly about a change
// it had already made.
// ---------------------------------------------------------------------
router.post(
  "/bookings/:bookingId/cancellation",
  requireScope("bookings:write"),
  async (req, res) => {
    const { bookingId } = req.params;

    // 1. validate -> 400
    if (!BOOKING_ID_PATTERN.test(bookingId)) {
      return problem(res, 400, "malformed-request", {
        detail: "Invalid bookingId format"
      });
    }

    const parsed = parseCancellation(req.body);

    if (!parsed.ok) {
      return problem(res, 400, "malformed-request", {
        detail:
          "reason is required: 1 to 500 characters, with no control characters",
        "invalid-params": parsed.invalidParams
      });
    }

    const { reason } = parsed.data;

    // 2. load the object
    const booking = await findBookingById(bookingId);

    // 3. absent -> 404
    if (!booking) {
      return notFound(res);
    }

    // 4. not yours -> identical 404, before any write
    if (!mayCancelBooking(req.principal, booking)) {
      return notFound(res);
    }

    // 5. precondition -> 428 or 412.
    //
    // Deliberately here, after the authorisation checks and before any
    // write. Answering the precondition first would tell a caller with no
    // right to this booking that it exists, which is exactly what the
    // identical 404 above hides. Answering it after the write would be a
    // refusal about a change already made.
    //
    // The tag is computed from the same representation GET returns to this
    // same principal, because that is the version the client actually saw.
    // An administrator reading a fuller representation holds a different
    // tag, correctly: they saw something different.
    const currentVersion = computeETag(
      toBookingRepresentation(booking, req.principal)
    );

    if (!requirePrecondition(req, res, currentVersion)) {
      return undefined;
    }

    // 6. An agent does not cancel; it asks. Cancelling cannot be undone (a
    //    cancelled booking is never restored, and the slot may be taken at
    //    once), so a delegated token gets a pending confirmation instead,
    //    and nothing changes until the student approves it in person
    //    (routes/confirmations.js). The ETag the agent sent is kept with the
    //    request, so the student approves exactly the version the agent saw.
    if (isDelegated(req.principal)) {
      if (booking.status === "cancelled") {
        return res.status(200).json(toCancellationRepresentation(booking));
      }

      const confirmation = await withTransaction(async (db) => {
        // Asking twice returns the request already waiting, not a second one.
        const waiting = await findPendingConfirmation(db, {
          delegationId: req.principal.delegationId,
          action: "booking.cancel",
          targetId: bookingId
        });

        if (waiting) {
          return waiting;
        }

        const id = newId("cnf");

        const created = await insertConfirmation(db, {
          id,
          subject: req.principal.subject,
          delegationId: req.principal.delegationId,
          action: "booking.cancel",
          targetId: bookingId,
          reason,
          targetEtag: currentVersion,
          expiresAt: new Date(Date.now() + CONFIRMATION_TTL_MINUTES * 60_000)
        });

        await recordAudit(db, {
          ...whoFrom(req.principal),
          action: "confirmation.request",
          targetType: "confirmation",
          targetId: id,
          requestId: req.id,
          details: { action: "booking.cancel", bookingId, reason }
        });

        return created;
      });

      return res
        .status(202)
        .location(`/v1/confirmations/${confirmation.id}`)
        .json(toConfirmationRepresentation(confirmation));
    }

    // 7. work, then representation, with the audit record in the same
    //    transaction as the change.
    //
    // Already cancelled is 200 with the existing record, not 409: the
    // requested end state already holds, so the caller's intent has been
    // satisfied. The UPDATE guards on status = 'confirmed', so it touches
    // no row in that case and returns nothing, and nothing is audited
    // because nothing changed.
    const cancelled = await withTransaction(async (db) => {
      const row = await cancelBooking(bookingId, reason, db);

      if (row) {
        await recordAudit(db, {
          ...whoFrom(req.principal),
          action: "booking.cancel",
          targetType: "booking",
          targetId: bookingId,
          requestId: req.id,
          details: { reason }
        });
      }

      return row;
    });

    if (!cancelled) {
      return res.status(200).json(toCancellationRepresentation(booking));
    }

    return res
      .status(201)
      .location(`/v1/bookings/${cancelled.id}`)
      .json(toCancellationRepresentation(cancelled));
  }
);

module.exports = router;
