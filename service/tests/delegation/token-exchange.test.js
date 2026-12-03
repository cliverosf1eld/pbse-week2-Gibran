// Meeting 13, step 5: the agent holds a delegated token, never the student's.
//
// POST /v1/delegations exchanges the student's own token for a narrower one
// that names both parties: `sub` is the student, `act.sub` the agent. These
// tests pin down what that token says, where it is accepted, and the things
// it can never be used for.

const test = require("node:test");
const assert = require("node:assert/strict");
const { SignJWT } = require("jose");

const { startTestService, signInAs, SCOPES } = require("../helpers/harness");
const { tokenFor } = require("../helpers/tokens");
const { grant, delegateTo, claimsOf, randomSuffix } = require("../helpers/agents");

let service;
const student = `student-${randomSuffix()}`;
const otherStudent = `student-${randomSuffix()}`;

test.before(async () => {
  service = await startTestService();
});

test.after(async () => {
  await service.stop();
});

test("the delegated token names the student as sub and the agent as act.sub", async () => {
  const token = await signInAs(student, SCOPES.student);

  const response = await grant(service, token, {
    agentId: "badminton-mcp",
    scopes: ["courts:read", "bookings:read"]
  });

  assert.equal(response.status, 201);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("location"), `/v1/delegations/${response.body.id}`);

  const claims = claimsOf(response.body.accessToken);
  assert.equal(claims.sub, student);
  assert.deepEqual(claims.act, { sub: "agent:badminton-mcp" });
  assert.equal(claims.scope, "courts:read bookings:read");
  assert.equal(claims.dlg, response.body.id);
  assert.equal(claims.iss, "urn:badminton-booking:delegation");

  // The defaults the contract documents.
  assert.equal(response.body.status, "active");
  assert.equal(response.body.actor, "agent:badminton-mcp");
  assert.deepEqual(response.body.caps, {
    maxBookingsPerDay: 2,
    earliestStartTime: "08:00",
    latestEndTime: "22:00",
    timeZone: "+07:00"
  });

  const lifetimeMinutes = (claims.exp - claims.iat) / 60;
  assert.ok(lifetimeMinutes > 479 && lifetimeMinutes <= 480);
});

test("the delegated token is accepted where its scopes allow, and only there", async () => {
  const studentToken = await signInAs(student, SCOPES.student);
  const { token } = await delegateTo(service, studentToken, { scopes: ["courts:read"] });

  const courts = await service.request("GET", "/v1/courts", { token });
  assert.equal(courts.status, 200);

  const bookings = await service.request("GET", "/v1/bookings", { token });
  assert.equal(bookings.status, 403);
  assert.deepEqual(bookings.body.requiredScopes, ["bookings:read"]);
});

test("a student cannot delegate a scope their own token lacks", async () => {
  const readOnly = await signInAs(student, ["courts:read", "bookings:read"]);

  const response = await grant(service, readOnly, {
    agentId: "badminton-mcp",
    scopes: ["bookings:read", "bookings:write"]
  });

  assert.equal(response.status, 403);
  assert.deepEqual(response.body.requiredScopes, ["bookings:write"]);
});

test("administrative scopes cannot be delegated at all", async () => {
  const admin = await signInAs(`admin-${randomSuffix()}`, SCOPES.admin);

  for (const scope of ["courts:write", "bookings:fulfil"]) {
    const response = await grant(service, admin, { agentId: "badminton-mcp", scopes: [scope] });
    assert.equal(response.status, 400, scope);
    assert.equal(response.body.type, "https://api.example.com/problems/malformed-request");
  }
});

test("the grant is checked against the documented schema", async () => {
  const token = await signInAs(student, SCOPES.student);

  const cases = [
    [{ scopes: ["courts:read"] }, "agentId"],
    [{ agentId: "Has Spaces", scopes: ["courts:read"] }, "agentId"],
    [{ agentId: "agent", scopes: [] }, "scopes"],
    [{ agentId: "agent", scopes: ["courts:read", "courts:read"] }, "scopes"],
    [{ agentId: "agent", scopes: ["courts:read"], expiresInMinutes: 2 }, "expiresInMinutes"],
    [{ agentId: "agent", scopes: ["courts:read"], caps: { maxBookingsPerDay: 21 } }, "caps.maxBookingsPerDay"],
    [{ agentId: "agent", scopes: ["courts:read"], caps: { earliestStartTime: "8:00" } }, "caps.earliestStartTime"],
    [{ agentId: "agent", scopes: ["courts:read"], ownerId: "someone-else" }, "ownerId"]
  ];

  for (const [body, field] of cases) {
    const response = await grant(service, token, body);
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.ok(
      response.body["invalid-params"].some((p) => p.name === field),
      `${field} should be named for ${JSON.stringify(body)}`
    );
  }
});

test("a booking window that ends before it starts is 422", async () => {
  const token = await signInAs(student, SCOPES.student);

  const response = await grant(service, token, {
    agentId: "agent",
    scopes: ["bookings:write"],
    caps: { earliestStartTime: "20:00", latestEndTime: "09:00" }
  });

  assert.equal(response.status, 422);
});

test("an agent cannot grant, list or revoke delegations", async () => {
  const studentToken = await signInAs(student, SCOPES.student);
  const { delegation, token } = await delegateTo(service, studentToken);

  const attempts = [
    ["POST", "/v1/delegations", { agentId: "second-agent", scopes: ["courts:read"] }],
    ["GET", "/v1/delegations"],
    ["POST", `/v1/delegations/${delegation.id}/revocation`]
  ];

  for (const [method, path, body] of attempts) {
    const response = await service.request(method, path, { token, body });
    assert.equal(response.status, 403, `${method} ${path}`);
    assert.equal(response.body.type, "https://api.example.com/problems/delegated-token-not-allowed");
  }
});

test("an agent can read its own delegation and no other", async () => {
  const studentToken = await signInAs(student, SCOPES.student);
  const first = await delegateTo(service, studentToken);
  const second = await delegateTo(service, studentToken);

  const own = await service.request("GET", `/v1/delegations/${first.delegation.id}`, {
    token: first.token
  });
  assert.equal(own.status, 200);
  assert.ok(!("accessToken" in own.body), "the token is never readable again");

  const sibling = await service.request("GET", `/v1/delegations/${second.delegation.id}`, {
    token: first.token
  });
  assert.equal(sibling.status, 404);
});

test("another student's delegation is the same 404 as one that does not exist", async () => {
  const mine = await delegateTo(service, await signInAs(student, SCOPES.student));
  const other = await signInAs(otherStudent, SCOPES.student);

  const notYours = await service.request("GET", `/v1/delegations/${mine.delegation.id}`, { token: other });
  const absent = await service.request("GET", "/v1/delegations/dlg_neverIssued", { token: other });
  const revoke = await service.request("POST", `/v1/delegations/${mine.delegation.id}/revocation`, {
    token: other
  });

  assert.equal(notYours.status, 404);
  assert.equal(absent.status, 404);
  assert.equal(revoke.status, 404);
  assert.equal(notYours.body.detail, absent.body.detail);
});

test("forged delegated tokens are refused", async () => {
  const { token } = await delegateTo(service, await signInAs(student, SCOPES.student));

  // The payload edited to claim another student, signature left alone.
  const [header, payload, signature] = token.split(".");
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  claims.sub = otherStudent;
  const edited = [header, Buffer.from(JSON.stringify(claims)).toString("base64url"), signature].join(".");

  // Signed with a secret that is not the service's.
  const wrongSecret = await new SignJWT({ ...claims, sub: student })
    .setProtectedHeader({ alg: "HS256" })
    .sign(new TextEncoder().encode("a-different-secret-that-is-long-enough-to-use"));

  // Claiming the delegation issuer, but signed RS256 with the test
  // authorisation server's key: one key must never pass for the other.
  const crossKey = await tokenFor(student, ["courts:read"], {
    issuer: "urn:badminton-booking:delegation"
  });

  for (const forged of [edited, wrongSecret, crossKey]) {
    const response = await service.request("GET", "/v1/courts", { token: forged });
    assert.equal(response.status, 401);
  }
});

test("a delegation past its expiry is refused on the next request", async () => {
  const { delegation, token } = await delegateTo(service, await signInAs(student, SCOPES.student));

  await service.query(
    "UPDATE delegations SET expires_at = now() - interval '1 minute' WHERE id = $1",
    [delegation.id]
  );

  const response = await service.request("GET", "/v1/courts", { token });
  assert.equal(response.status, 401);
  assert.match(response.body.detail, /revoked or has expired/);
});
