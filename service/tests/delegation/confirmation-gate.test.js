// Meeting 13, step 7: a human confirms every irreversible action.
//
// Cancelling a booking cannot be undone. An agent asking to cancel gets a
// pending confirmation, and the booking stays exactly as it was until the
// student approves it with their own token. The agent can never approve its
// own request.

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

// A booking the agent made, and the agent's request to cancel it.
async function agentAsksToCancel() {
  const studentToken = await signInAs(student, SCOPES.student);
  const agent = await delegateTo(service, studentToken);

  const made = await book(service, agent.token, service.courtId, slotAt(10));
  assert.equal(made.status, 201);

  const asked = await cancelAs(service, agent.token, made.body.id, "The student asked to free the slot");

  return { studentToken, agent, bookingId: made.body.id, asked };
}

test("an agent's cancellation is 202 with a pending confirmation, and nothing changes", async () => {
  const { bookingId, asked } = await agentAsksToCancel();

  assert.equal(asked.status, 202);
  assert.equal(asked.headers.get("location"), `/v1/confirmations/${asked.body.id}`);
  assert.equal(asked.body.status, "pending");
  assert.equal(asked.body.action, "booking.cancel");
  assert.deepEqual(asked.body.target, { type: "booking", id: bookingId });
  assert.equal(asked.body.requestedBy, "agent:test-agent");

  const row = await service.readBookingRow(bookingId);
  assert.equal(row.status, "confirmed");
  assert.equal(row.cancelled_at, null);
});

test("asking again returns the request already waiting", async () => {
  const { agent, bookingId, asked } = await agentAsksToCancel();

  const again = await cancelAs(service, agent.token, bookingId);
  assert.equal(again.status, 202);
  assert.equal(again.body.id, asked.body.id);
});

test("the agent cannot approve or reject its own request", async () => {
  const { agent, bookingId, asked } = await agentAsksToCancel();

  for (const decision of ["approval", "rejection"]) {
    const response = await service.request("POST", `/v1/confirmations/${asked.body.id}/${decision}`, {
      token: agent.token
    });
    assert.equal(response.status, 403, decision);
    assert.equal(response.body.type, "https://api.example.com/problems/delegated-token-not-allowed");
  }

  assert.equal((await service.readBookingRow(bookingId)).status, "confirmed");
});

test("another student cannot see or approve it", async () => {
  const { bookingId, asked } = await agentAsksToCancel();
  const other = await signInAs(`student-${randomSuffix()}`, SCOPES.student);

  const read = await service.request("GET", `/v1/confirmations/${asked.body.id}`, { token: other });
  const approve = await service.request("POST", `/v1/confirmations/${asked.body.id}/approval`, {
    token: other
  });

  assert.equal(read.status, 404);
  assert.equal(approve.status, 404);
  assert.equal((await service.readBookingRow(bookingId)).status, "confirmed");
});

test("the student's approval cancels the booking, once", async () => {
  const { studentToken, agent, bookingId, asked } = await agentAsksToCancel();
  const path = `/v1/confirmations/${asked.body.id}/approval`;

  const approved = await service.request("POST", path, { token: studentToken });
  assert.equal(approved.status, 200);
  assert.equal(approved.body.status, "approved");
  assert.ok(approved.body.decidedAt);
  assert.equal(approved.body.cancellation.bookingId, bookingId);
  assert.equal(approved.body.cancellation.reason, "The student asked to free the slot");

  const row = await service.readBookingRow(bookingId);
  assert.equal(row.status, "cancelled");

  // The agent learns the outcome by reading its request.
  const seen = await service.request("GET", `/v1/confirmations/${asked.body.id}`, {
    token: agent.token
  });
  assert.equal(seen.body.status, "approved");

  const again = await service.request("POST", path, { token: studentToken });
  assert.equal(again.status, 200);

  const reject = await service.request("POST", `/v1/confirmations/${asked.body.id}/rejection`, {
    token: studentToken
  });
  assert.equal(reject.status, 409);

  const { rows } = await service.query(
    "SELECT action, actor, details FROM audit_log WHERE target_id = $1 AND action = 'booking.cancel'",
    [bookingId]
  );
  assert.equal(rows.length, 1, "one cancellation, audited once");
  assert.equal(rows[0].actor, "agent:test-agent");
  assert.equal(rows[0].details.confirmationId, asked.body.id);
  assert.equal(rows[0].details.approvedBy, student);
});

test("a rejected request leaves the booking alone and cannot be approved later", async () => {
  const { studentToken, bookingId, asked } = await agentAsksToCancel();

  const rejected = await service.request("POST", `/v1/confirmations/${asked.body.id}/rejection`, {
    token: studentToken
  });
  assert.equal(rejected.status, 200);
  assert.equal(rejected.body.status, "rejected");

  const approve = await service.request("POST", `/v1/confirmations/${asked.body.id}/approval`, {
    token: studentToken
  });
  assert.equal(approve.status, 409);
  assert.equal(approve.body.type, "https://api.example.com/problems/confirmation-not-pending");

  assert.equal((await service.readBookingRow(bookingId)).status, "confirmed");
});

test("a request not decided in time expires and can no longer be approved", async () => {
  const { studentToken, bookingId, asked } = await agentAsksToCancel();

  await service.query(
    "UPDATE confirmations SET expires_at = now() - interval '1 minute' WHERE id = $1",
    [asked.body.id]
  );

  const read = await service.request("GET", `/v1/confirmations/${asked.body.id}`, { token: studentToken });
  assert.equal(read.body.status, "expired");

  const approve = await service.request("POST", `/v1/confirmations/${asked.body.id}/approval`, {
    token: studentToken
  });
  assert.equal(approve.status, 409);
  assert.equal(approve.body.confirmationStatus, "expired");
  assert.equal((await service.readBookingRow(bookingId)).status, "confirmed");
});

test("the student's list of pending requests is filterable", async () => {
  const { studentToken, asked } = await agentAsksToCancel();

  const pending = await service.request("GET", "/v1/confirmations?status=pending", { token: studentToken });
  assert.equal(pending.status, 200);
  assert.ok(pending.body.items.some((c) => c.id === asked.body.id));
  assert.ok(pending.body.items.every((c) => c.status === "pending"));

  const bad = await service.request("GET", "/v1/confirmations?status=done", { token: studentToken });
  assert.equal(bad.status, 400);
});

test("the student cancelling in person is still immediate", async () => {
  const studentToken = await signInAs(student, SCOPES.student);
  const made = await book(service, studentToken, service.courtId, slotAt(15));

  const cancelled = await cancelAs(service, studentToken, made.body.id);
  assert.equal(cancelled.status, 201);
  assert.equal((await service.readBookingRow(made.body.id)).status, "cancelled");
});
