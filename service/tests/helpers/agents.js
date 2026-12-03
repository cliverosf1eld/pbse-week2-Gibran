// Shared steps for the delegation suite: granting an agent a token, booking
// a slot, and reading a token's claims.

const { randomUUID } = require("node:crypto");

function randomSuffix() {
  return Math.random().toString(36).slice(2, 10);
}

// A one-hour slot starting at `hour`:`minute` WIB on a random day decades
// ahead. Test files run in parallel against one court, so a random day keeps
// their bookings from overlapping each other.
function slotAt(hour, { minute = 0, lengthMinutes = 60 } = {}) {
  const year = 2040 + Math.floor(Math.random() * 50);
  const month = 1 + Math.floor(Math.random() * 12);
  const day = 1 + Math.floor(Math.random() * 28);
  const pad = (n) => String(n).padStart(2, "0");

  const start = new Date(
    `${year}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}:00+07:00`
  );
  const end = new Date(start.getTime() + lengthMinutes * 60_000);

  return { startTime: start.toISOString(), endTime: end.toISOString() };
}

async function grant(service, studentToken, body) {
  return service.request("POST", "/v1/delegations", { token: studentToken, body });
}

// Grants a delegation and returns it with its token. The default mirrors what
// the MCP server asks for.
async function delegateTo(service, studentToken, overrides = {}) {
  const response = await grant(service, studentToken, {
    agentId: "test-agent",
    scopes: ["courts:read", "bookings:read", "bookings:write"],
    ...overrides
  });

  if (response.status !== 201) {
    throw new Error(`grant failed: ${response.status} ${response.text}`);
  }

  return { delegation: response.body, token: response.body.accessToken };
}

async function book(service, token, courtId, slot, { key = randomUUID() } = {}) {
  return service.request("POST", "/v1/bookings", {
    token,
    headers: { "Idempotency-Key": key },
    body: { courtId, ...slot }
  });
}

// Reads the booking as `token` sees it and cancels it with that ETag.
async function cancelAs(service, token, bookingId, reason = "Plans changed") {
  const read = await service.request("GET", `/v1/bookings/${bookingId}`, { token });

  return service.request("POST", `/v1/bookings/${bookingId}/cancellation`, {
    token,
    headers: { "If-Match": read.headers.get("etag") },
    body: { reason }
  });
}

function claimsOf(token) {
  return JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
}

module.exports = {
  randomSuffix,
  slotAt,
  grant,
  delegateTo,
  book,
  cancelAs,
  claimsOf
};
