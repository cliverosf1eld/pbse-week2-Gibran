// Meeting 13, step 6: server-side caps on what the agent may do.
//
// The caps live on the delegation and are checked by the server on every
// booking an agent makes, whatever the agent's own instructions say. A
// student booking with their own token is not affected by them.

const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");

const { startTestService, signInAs, SCOPES } = require("../helpers/harness");
const { delegateTo, book, slotAt, randomSuffix } = require("../helpers/agents");

let service;
let delegation;
const student = `student-${randomSuffix()}`;

test.before(async () => {
  service = await startTestService();
  // Required after the harness has set the environment.
  delegation = require("../../src/auth/delegation");
});

test.after(async () => {
  await service.stop();
});

test("a booking inside the caps is made, and recorded as the agent's", async () => {
  const { delegation: grant, token } = await delegateTo(service, await signInAs(student, SCOPES.student));

  const response = await book(service, token, service.courtId, slotAt(10));
  assert.equal(response.status, 201);

  const row = await service.readBookingRow(response.body.id);
  assert.equal(row.booked_by, student, "the booking is the student's");
  assert.equal(row.delegation_id, grant.id, "and the agent that made it is recorded");
});

test("a booking outside the window is refused with the cap named", async () => {
  const { token } = await delegateTo(service, await signInAs(student, SCOPES.student), {
    caps: { earliestStartTime: "09:00", latestEndTime: "21:00" }
  });

  for (const slot of [slotAt(8), slotAt(20, { minute: 30 }), slotAt(23)]) {
    const response = await book(service, token, service.courtId, slot);
    assert.equal(response.status, 403, JSON.stringify(slot));
    assert.equal(response.body.type, "https://api.example.com/problems/delegation-cap-exceeded");
    assert.equal(response.body.cap, "bookingWindow");
    assert.deepEqual(response.body.limit, { earliestStartTime: "09:00", latestEndTime: "21:00" });
  }
});

test("the daily cap stops the agent, and a retry of the same booking does not count", async () => {
  const { token } = await delegateTo(service, await signInAs(student, SCOPES.student), {
    caps: { maxBookingsPerDay: 1 }
  });

  const key = randomUUID();
  const slot = slotAt(12);

  const first = await book(service, token, service.courtId, slot, { key });
  assert.equal(first.status, 201);

  // The same intent again: the idempotent replay, not a second booking.
  const replay = await book(service, token, service.courtId, slot, { key });
  assert.equal(replay.status, 201);
  assert.equal(replay.body.id, first.body.id);

  const second = await book(service, token, service.courtId, slotAt(13));
  assert.equal(second.status, 403);
  assert.equal(second.body.cap, "maxBookingsPerDay");
  assert.equal(second.body.limit, 1);
});

test("a cap of zero lets the agent read but never book", async () => {
  const { token } = await delegateTo(service, await signInAs(student, SCOPES.student), {
    caps: { maxBookingsPerDay: 0 }
  });

  assert.equal((await service.request("GET", "/v1/courts", { token })).status, 200);

  const response = await book(service, token, service.courtId, slotAt(10));
  assert.equal(response.status, 403);
  assert.equal(response.body.cap, "maxBookingsPerDay");
});

test("the caps bind the agent only, never the student in person", async () => {
  const studentToken = await signInAs(student, SCOPES.student);
  await delegateTo(service, studentToken, { caps: { maxBookingsPerDay: 0 } });

  const early = await book(service, studentToken, service.courtId, slotAt(6));
  assert.equal(early.status, 201);
});

test("refused attempts are recorded in the audit log", async () => {
  const studentToken = await signInAs(student, SCOPES.student);
  const { delegation: grant, token } = await delegateTo(service, studentToken, {
    caps: { maxBookingsPerDay: 0 }
  });

  await book(service, token, service.courtId, slotAt(10));

  const { rows } = await service.query(
    "SELECT * FROM audit_log WHERE delegation_id = $1 AND outcome = 'refused'",
    [grant.id]
  );

  assert.equal(rows.length, 1);
  assert.equal(rows[0].action, "booking.create");
  assert.equal(rows[0].actor, "agent:test-agent");
  assert.equal(rows[0].details.cap, "maxBookingsPerDay");
});

// The window rule on its own, at its edges.
test("the booking window is inclusive at both ends and confined to one WIB day", () => {
  const window = { earliest_start_minute: 8 * 60, latest_end_minute: 22 * 60 };
  const allows = (start, end) => delegation.bookingWindowRefusal(window, start, end) === null;

  assert.ok(allows("2040-05-01T08:00:00+07:00", "2040-05-01T09:00:00+07:00"));
  assert.ok(allows("2040-05-01T21:00:00+07:00", "2040-05-01T22:00:00+07:00"));
  assert.ok(!allows("2040-05-01T07:59:00+07:00", "2040-05-01T09:00:00+07:00"));
  assert.ok(!allows("2040-05-01T21:30:00+07:00", "2040-05-01T22:30:00+07:00"));
  // 01:00 UTC is 08:00 WIB: the zone, not UTC, is what counts.
  assert.ok(allows("2040-05-01T01:00:00Z", "2040-05-01T02:00:00Z"));

  const allDay = { earliest_start_minute: 0, latest_end_minute: 24 * 60 };
  assert.ok(
    delegation.bookingWindowRefusal(allDay, "2040-05-01T23:00:00+07:00", "2040-05-02T00:00:00+07:00") === null,
    "ending at midnight is 24:00 of the same day"
  );
  assert.ok(
    delegation.bookingWindowRefusal(allDay, "2040-05-01T23:00:00+07:00", "2040-05-02T00:30:00+07:00") !== null,
    "crossing midnight is two days"
  );
});

test("the day the cap counts starts at midnight WIB", () => {
  // 2040-05-01 23:30 UTC is 2040-05-02 06:30 WIB.
  const start = delegation.startOfWibDay(new Date("2040-05-01T23:30:00Z"));
  assert.equal(start.toISOString(), "2040-05-01T17:00:00.000Z");
});
