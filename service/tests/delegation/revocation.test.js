// Meeting 13, step 8 (revocation): withdrawing an agent's access works on
// its very next request, not when its token happens to expire.

const test = require("node:test");
const assert = require("node:assert/strict");

const { startTestService, signInAs, SCOPES } = require("../helpers/harness");
const { delegateTo, book, slotAt, cancelAs, randomSuffix } = require("../helpers/agents");

let service;
const student = `student-${randomSuffix()}`;

test.before(async () => {
  service = await startTestService();
});

test.after(async () => {
  await service.stop();
});

test("a revoked delegation's token is refused on the agent's next request", async () => {
  const studentToken = await signInAs(student, SCOPES.student);
  const { delegation, token } = await delegateTo(service, studentToken);

  const before = await service.request("GET", "/v1/courts", { token });
  assert.equal(before.status, 200);

  const revoked = await service.request("POST", `/v1/delegations/${delegation.id}/revocation`, {
    token: studentToken
  });
  assert.equal(revoked.status, 200);
  assert.equal(revoked.body.status, "revoked");
  assert.ok(revoked.body.revokedAt);

  // The token itself is still signed and unexpired. Only the row says no.
  const after = await service.request("GET", "/v1/courts", { token });
  assert.equal(after.status, 401);
  assert.match(after.headers.get("www-authenticate"), /invalid_token/);
  assert.match(after.body.detail, /revoked/);

  const booking = await book(service, token, service.courtId, slotAt(10));
  assert.equal(booking.status, 401);
});

test("revoking twice is 200 both times and keeps the first moment", async () => {
  const studentToken = await signInAs(student, SCOPES.student);
  const { delegation } = await delegateTo(service, studentToken);
  const path = `/v1/delegations/${delegation.id}/revocation`;

  const first = await service.request("POST", path, { token: studentToken });
  const second = await service.request("POST", path, { token: studentToken });

  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.equal(second.body.revokedAt, first.body.revokedAt);
});

test("the student's list shows revoked delegations as revoked", async () => {
  const studentToken = await signInAs(student, SCOPES.student);
  const { delegation } = await delegateTo(service, studentToken);
  await service.request("POST", `/v1/delegations/${delegation.id}/revocation`, { token: studentToken });

  const list = await service.request("GET", "/v1/delegations", { token: studentToken });
  assert.equal(list.status, 200);

  const listed = list.body.items.find((d) => d.id === delegation.id);
  assert.equal(listed.status, "revoked");
  assert.ok(list.body.items.every((d) => !("accessToken" in d)));
});

test("revoking rejects whatever the agent still had waiting for approval", async () => {
  const studentToken = await signInAs(student, SCOPES.student);
  const { delegation, token } = await delegateTo(service, studentToken);

  const made = await book(service, token, service.courtId, slotAt(11));
  assert.equal(made.status, 201);

  const asked = await cancelAs(service, token, made.body.id);
  assert.equal(asked.status, 202);

  await service.request("POST", `/v1/delegations/${delegation.id}/revocation`, { token: studentToken });

  const confirmation = await service.request("GET", `/v1/confirmations/${asked.body.id}`, {
    token: studentToken
  });
  assert.equal(confirmation.body.status, "rejected");

  const approve = await service.request("POST", `/v1/confirmations/${asked.body.id}/approval`, {
    token: studentToken
  });
  assert.equal(approve.status, 409);

  const row = await service.readBookingRow(made.body.id);
  assert.equal(row.status, "confirmed");
});
