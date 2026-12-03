// A fake booking API for the MCP and A2A tests: just enough of openapi.yaml,
// with special tokens that make it answer the way the real service does in
// each case the tests need.
//
//   no token, "expired"   401 unauthenticated
//   "revoked"             401 with the delegation-revoked detail
//   "busy"                429 with Retry-After: 30
//   "readonly"            403 insufficient-scope on POST /bookings
//   "capped"              403 delegation-cap-exceeded on POST /bookings
//   "student-own-token"   the student's own token, for POST /delegations
//   a JWT with `act`      a delegated token: cancelling answers 202. Its
//                         `fake` claim, if any, picks one of the cases above
//   anything else         an ordinary token
//
// 24 courts: crt_test05 is the only "Hall C" one, even indexes are retired,
// and crt_test07 is active but not available. Cursors are offsets.

import http from "node:http";

export const PROBLEMS = "https://api.example.com/problems";
export const STUDENT_TOKEN = "student-own-token";

export const courts = Array.from({ length: 24 }, (_, i) => ({
  id: `crt_test${String(i).padStart(2, "0")}`,
  name: i === 5 ? "Hall C Court 9" : `Court ${i}`,
  location: "UGM Sports Hall",
  courtType: "indoor",
  status: i % 2 === 0 ? "retired" : "active",
  isAvailable: i !== 7
}));

const b64 = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");

// Shaped like a JWT, unsigned. The adapters only read its claims; the fake
// API does not check signatures.
export function fakeJwt(claims) {
  return `${b64({ alg: "none", typ: "JWT" })}.${b64(claims)}.unsigned`;
}

export function delegatedToken({ sub = "student-1", dlg = "dlg_fake1", agent = "badminton-mcp", fake } = {}) {
  return fakeJwt({
    sub,
    act: { sub: `agent:${agent}` },
    dlg,
    scope: "courts:read bookings:read bookings:write",
    ...(fake && { fake })
  });
}

function claimsOf(authorization) {
  try {
    return JSON.parse(Buffer.from(authorization.slice(7).split(".")[1], "base64url").toString("utf8"));
  } catch {
    return {};
  }
}

const etagOf = (booking) => `"etag-${booking.id}-${booking.status}"`;

export function startFakeApi() {
  const requests = [];
  const bookings = [];
  const keys = new Map();
  const confirmations = new Map();
  const delegations = new Map();
  const events = [];

  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const url = new URL(req.url, "http://fake");
    const auth = req.headers.authorization;
    const claims = auth ? claimsOf(auth) : {};
    const delegated = Boolean(claims.act?.sub);
    // Which special case this token asks for: a plain token's own text, or a
    // delegated token's `fake` claim.
    const mode = claims.fake ?? (auth ? auth.slice(7) : undefined);

    requests.push({
      method: req.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      auth,
      idempotencyKey: req.headers["idempotency-key"],
      ifMatch: req.headers["if-match"],
      body: raw ? JSON.parse(raw) : undefined
    });

    const send = (status, body, headers = {}) => {
      res.writeHead(status, { "Content-Type": "application/json", ...headers });
      res.end(body === undefined ? "" : JSON.stringify(body));
    };
    const problem = (status, slug, extra = {}) =>
      send(status, { type: `${PROBLEMS}/${slug}`, title: slug, status, ...extra });
    const record = (action, targetType, targetId) =>
      events.unshift({
        id: `evt_${events.length + 1}`,
        occurredAt: new Date().toISOString(),
        action,
        outcome: "succeeded",
        target: { type: targetType, id: targetId },
        ...(delegated && { actor: claims.act.sub, delegationId: claims.dlg }),
        details: {}
      });

    if (!auth || mode === "expired") return problem(401, "unauthenticated");
    if (mode === "revoked") {
      return problem(401, "unauthenticated", {
        detail: "The delegation behind this token has been revoked or has expired. The user must grant a new one."
      });
    }
    if (mode === "busy") return send(429, undefined, { "Retry-After": "30" });

    const route = (method, pattern) => {
      if (req.method !== method) return null;
      const match = url.pathname.match(pattern);
      return match ? match.slice(1) : null;
    };

    let m;

    // --- delegations, for npm run token ---------------------------------
    if ((m = route("POST", /^\/v1\/delegations$/))) {
      if (auth !== `Bearer ${STUDENT_TOKEN}`) return problem(403, "delegated-token-not-allowed");
      const body = JSON.parse(raw);
      const id = `dlg_new${delegations.size + 1}`;
      const grant = {
        id,
        agentId: body.agentId,
        actor: `agent:${body.agentId}`,
        scopes: body.scopes,
        caps: {
          maxBookingsPerDay: body.caps?.maxBookingsPerDay ?? 2,
          earliestStartTime: body.caps?.earliestStartTime ?? "08:00",
          latestEndTime: body.caps?.latestEndTime ?? "22:00",
          timeZone: "+07:00"
        },
        status: "active",
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 8 * 3_600_000).toISOString()
      };
      delegations.set(id, grant);
      return send(201, {
        ...grant,
        accessToken: delegatedToken({ sub: "student-1", dlg: id, agent: body.agentId }),
        tokenType: "Bearer"
      });
    }

    if ((m = route("POST", /^\/v1\/delegations\/([^/]+)\/revocation$/))) {
      if (auth !== `Bearer ${STUDENT_TOKEN}`) return problem(403, "delegated-token-not-allowed");
      return send(200, { id: m[0], status: "revoked" });
    }

    if ((m = route("GET", /^\/v1\/delegations\/([^/]+)$/))) {
      if (!delegated || claims.dlg !== m[0]) return problem(404, "not-found");
      return send(200, {
        id: m[0],
        agentId: claims.act.sub.replace(/^agent:/, ""),
        actor: claims.act.sub,
        scopes: claims.scope.split(" "),
        caps: { maxBookingsPerDay: 2, earliestStartTime: "08:00", latestEndTime: "22:00", timeZone: "+07:00" },
        status: "active",
        createdAt: "2026-12-03T01:00:00.000Z",
        expiresAt: "2026-12-03T09:00:00.000Z"
      });
    }

    // --- courts -----------------------------------------------------------
    if ((m = route("GET", /^\/v1\/courts$/))) {
      const status = url.searchParams.get("status");
      const limit = Number(url.searchParams.get("limit") || 20);
      const offset = Number(url.searchParams.get("cursor") || 0);
      const all = status ? courts.filter((c) => c.status === status) : courts;
      const body = { items: all.slice(offset, offset + limit) };
      if (offset + limit < all.length) body.nextCursor = String(offset + limit);
      return send(200, body);
    }

    if ((m = route("GET", /^\/v1\/courts\/([^/]+)$/))) {
      const court = courts.find((c) => c.id === m[0]);
      return court ? send(200, court) : problem(404, "not-found", { detail: "Court not found" });
    }

    // --- bookings ---------------------------------------------------------
    if ((m = route("GET", /^\/v1\/bookings$/))) {
      const status = url.searchParams.get("status");
      return send(200, { items: status ? bookings.filter((b) => b.status === status) : bookings });
    }

    if ((m = route("GET", /^\/v1\/bookings\/([^/]+)$/))) {
      const booking = bookings.find((b) => b.id === m[0]);
      return booking
        ? send(200, booking, { ETag: etagOf(booking) })
        : problem(404, "not-found", { detail: "Booking not found" });
    }

    if ((m = route("POST", /^\/v1\/bookings$/))) {
      if (mode === "readonly") {
        return problem(403, "insufficient-scope", {
          detail: "This operation requires the bookings:write scope",
          requiredScopes: ["bookings:write"]
        });
      }
      if (mode === "capped") {
        return problem(403, "delegation-cap-exceeded", {
          detail: "This agent may make at most 2 booking(s) per day (WIB) and has already made 2 today.",
          cap: "maxBookingsPerDay",
          limit: 2
        });
      }

      const key = req.headers["idempotency-key"];
      const body = JSON.parse(raw);
      const fingerprint = JSON.stringify([body.courtId, body.startTime, body.endTime]);

      if (keys.has(key)) {
        const stored = keys.get(key);
        return stored.fingerprint === fingerprint
          ? send(201, stored.booking)
          : problem(409, "idempotency-key-reuse", { detail: "Key used for a different body" });
      }

      const court = courts.find((c) => c.id === body.courtId);
      if (!court) {
        return problem(422, "validation-failed", {
          detail: `Court ${body.courtId} does not exist`,
          "invalid-params": [{ name: "courtId", reason: "That court does not exist" }]
        });
      }
      if (court.status !== "active" || !court.isAvailable) {
        return problem(409, "court-slot-unavailable", { detail: "Court is retired or not available" });
      }

      const start = Date.parse(body.startTime);
      const end = Date.parse(body.endTime);
      const clash = bookings.find(
        (b) =>
          b.status === "confirmed" &&
          b.courtId === body.courtId &&
          Date.parse(b.startTime) < end &&
          start < Date.parse(b.endTime)
      );
      if (clash) {
        return problem(409, "court-slot-unavailable", {
          detail: "That court is already booked for an overlapping time slot",
          conflictingBookingId: clash.id
        });
      }

      const booking = { id: `bkg_fake${bookings.length + 1}`, ...body, status: "confirmed" };
      bookings.push(booking);
      keys.set(key, { fingerprint, booking });
      record("booking.create", "booking", booking.id);
      return send(201, booking, { Location: `/v1/bookings/${booking.id}` });
    }

    if ((m = route("POST", /^\/v1\/bookings\/([^/]+)\/cancellation$/))) {
      const booking = bookings.find((b) => b.id === m[0]);
      if (!booking) return problem(404, "not-found", { detail: "Booking not found" });

      const ifMatch = req.headers["if-match"];
      if (!ifMatch) return problem(428, "precondition-required");
      if (ifMatch !== etagOf(booking)) return problem(412, "precondition-failed");

      const { reason } = JSON.parse(raw);

      if (delegated) {
        const waiting = [...confirmations.values()].find(
          (c) => c.target.id === booking.id && c.status === "pending"
        );
        if (waiting) return send(202, waiting, { Location: `/v1/confirmations/${waiting.id}` });

        const confirmation = {
          id: `cnf_fake${confirmations.size + 1}`,
          action: "booking.cancel",
          target: { type: "booking", id: booking.id },
          reason,
          requestedBy: claims.act.sub,
          delegationId: claims.dlg,
          status: "pending",
          createdAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 15 * 60_000).toISOString()
        };
        confirmations.set(confirmation.id, confirmation);
        record("confirmation.request", "confirmation", confirmation.id);
        return send(202, confirmation, { Location: `/v1/confirmations/${confirmation.id}` });
      }

      booking.status = "cancelled";
      record("booking.cancel", "booking", booking.id);
      return send(201, { bookingId: booking.id, reason, cancelledAt: new Date().toISOString() });
    }

    // --- confirmations and the audit trail --------------------------------
    if ((m = route("GET", /^\/v1\/confirmations\/([^/]+)$/))) {
      const confirmation = confirmations.get(m[0]);
      return confirmation ? send(200, confirmation) : problem(404, "not-found", { detail: "Confirmation not found" });
    }

    if ((m = route("GET", /^\/v1\/audit-events$/))) {
      const visible = delegated ? events.filter((e) => e.delegationId === claims.dlg) : events;
      return send(200, { items: visible.slice(0, Number(url.searchParams.get("limit") || 50)) });
    }

    return problem(404, "not-found");
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        base: `http://127.0.0.1:${server.address().port}/v1`,
        requests,
        bookings,
        confirmations,
        // What the student does in the web app: approve or reject a request.
        decide(id, status) {
          const confirmation = confirmations.get(id);
          confirmation.status = status;
          confirmation.decidedAt = new Date().toISOString();
          if (status === "approved") {
            bookings.find((b) => b.id === confirmation.target.id).status = "cancelled";
          }
        },
        close: () => new Promise((r) => server.close(r))
      });
    });
  });
}
