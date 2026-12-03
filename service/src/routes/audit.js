// GET /v1/audit-events — the caller's own audit trail, newest first.
//
// A student sees everything done on their behalf: by them in person, and by
// every agent they delegated to, including what an agent tried and was
// refused. An agent sees only what its own delegation did.

const express = require("express");

const requireScope = require("../auth/require-scope");
const { problem, invalidParam } = require("../problem");
const { listAuditEvents } = require("../store/audit");
const { toAuditEventRepresentation } = require("../representations/agents");

const router = express.Router();

const PARAMS = ["limit", "cursor"];

router.get("/audit-events", requireScope(), async (req, res) => {
  const unknown = Object.keys(req.query).filter((k) => !PARAMS.includes(k));

  if (unknown.length > 0) {
    return problem(res, 400, "malformed-request", {
      detail: `Unknown query parameter: ${unknown.join(", ")}`,
      "invalid-params": unknown.map((name) =>
        invalidParam(name, "This field is not part of the request")
      )
    });
  }

  let limit = 50;

  if (req.query.limit !== undefined) {
    limit = Number(req.query.limit);

    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      return problem(res, 400, "malformed-request", {
        detail: "Invalid limit value",
        "invalid-params": [invalidParam("limit", "A whole number from 1 to 100")]
      });
    }
  }

  const { cursor } = req.query;
  let beforeId;

  if (cursor !== undefined && cursor !== "") {
    const decoded = Buffer.from(String(cursor), "base64").toString("utf8");

    // A cursor that does not decode to an event position names nothing, so
    // nothing follows it; the same answer the booking list gives.
    if (!/^[1-9][0-9]{0,17}$/.test(decoded)) {
      return res.status(200).json({ items: [] });
    }

    beforeId = decoded;
  }

  const rows = await listAuditEvents({
    subject: req.principal.subject,
    delegationId: req.principal.delegationId,
    beforeId,
    limit
  });

  const hasNextPage = rows.length > limit;

  if (hasNextPage) {
    rows.pop();
  }

  const nextCursor = hasNextPage
    ? Buffer.from(String(rows[rows.length - 1].id)).toString("base64")
    : undefined;

  return res.status(200).json({
    items: rows.map(toAuditEventRepresentation),
    ...(nextCursor && { nextCursor })
  });
});

module.exports = router;
