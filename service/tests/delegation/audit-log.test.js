// Meeting 13, step 8 (audit): an append-only record of every change, written
// in the same transaction as the change.

const test = require("node:test");
const assert = require("node:assert/strict");

const { startTestService, signInAs, SCOPES } = require("../helpers/harness");
const { delegateTo, book, slotAt, randomSuffix } = require("../helpers/agents");

let service;
const student = `student-${randomSuffix()}`;
const otherStudent = `student-${randomSuffix()}`;

test.before(async () => {
  service = await startTestService();
});

test.after(async () => {
  await service.stop();
});

async function auditRowsFor(targetId) {
  const { rows } = await service.query(
    "SELECT * FROM audit_log WHERE target_id = $1 ORDER BY id",
    [targetId]
  );
  return rows;
}

test("a booking made in person is audited with no actor", async () => {
  const token = await signInAs(student, SCOPES.student);
  const made = await book(service, token, service.courtId, slotAt(9));

  const rows = await auditRowsFor(made.body.id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].action, "booking.create");
  assert.equal(rows[0].outcome, "succeeded");
  assert.equal(rows[0].subject, student);
  assert.equal(rows[0].actor, null);
  assert.equal(rows[0].delegation_id, null);
  assert.ok(rows[0].request_id);
});

test("a booking made by an agent is audited with the agent as actor", async () => {
  const { delegation, token } = await delegateTo(service, await signInAs(student, SCOPES.student));
  const made = await book(service, token, service.courtId, slotAt(10));

  const [row] = await auditRowsFor(made.body.id);
  assert.equal(row.subject, student, "on whose behalf");
  assert.equal(row.actor, "agent:test-agent", "who acted");
  assert.equal(row.delegation_id, delegation.id, "under which grant");
});

test("granting and revoking a delegation are audited", async () => {
  const studentToken = await signInAs(student, SCOPES.student);
  const { delegation } = await delegateTo(service, studentToken);
  await service.request("POST", `/v1/delegations/${delegation.id}/revocation`, { token: studentToken });

  const actions = (await auditRowsFor(delegation.id)).map((r) => r.action);
  assert.deepEqual(actions, ["delegation.grant", "delegation.revoke"]);
});

test("the audit log refuses UPDATE, DELETE and TRUNCATE", async () => {
  const token = await signInAs(student, SCOPES.student);
  const made = await book(service, token, service.courtId, slotAt(11));
  const [row] = await auditRowsFor(made.body.id);

  await assert.rejects(
    service.query("UPDATE audit_log SET outcome = 'refused' WHERE id = $1", [row.id]),
    /append-only/
  );
  await assert.rejects(service.query("DELETE FROM audit_log WHERE id = $1", [row.id]), /append-only/);
  await assert.rejects(service.query("TRUNCATE audit_log"), /append-only/);

  const [after] = await auditRowsFor(made.body.id);
  assert.equal(after.outcome, "succeeded");
});

test("a change and its audit record commit together or not at all", async () => {
  const { withTransaction } = require("../../src/store/transaction");
  const { createBooking } = require("../../src/store/bookings");
  const { recordAudit } = require("../../src/store/audit");
  const { startTime, endTime } = slotAt(12);
  const id = `bkg_atomic${randomSuffix()}`;

  // The booking is written, then its audit record fails (no action: NOT
  // NULL). The booking must not survive without its record.
  await assert.rejects(
    withTransaction(async (db) => {
      await createBooking(id, service.courtId, startTime, endTime, student, { db });
      await recordAudit(db, {
        subject: student,
        action: null,
        targetType: "booking",
        targetId: id
      });
    })
  );

  assert.equal(await service.readBookingRow(id), null);
});

test("GET /v1/audit-events shows the caller's own trail and nobody else's", async () => {
  const mine = await signInAs(student, SCOPES.student);
  const theirs = await signInAs(otherStudent, SCOPES.student);

  const myBooking = await book(service, mine, service.courtId, slotAt(13));
  const theirBooking = await book(service, theirs, service.courtId, slotAt(14));

  const response = await service.request("GET", "/v1/audit-events?limit=100", { token: mine });
  assert.equal(response.status, 200);

  const targets = response.body.items.map((e) => e.target.id);
  assert.ok(targets.includes(myBooking.body.id));
  assert.ok(!targets.includes(theirBooking.body.id));
});

test("an agent sees only what its own delegation did", async () => {
  const studentToken = await signInAs(student, SCOPES.student);
  const first = await delegateTo(service, studentToken);
  const second = await delegateTo(service, studentToken);

  const byFirst = await book(service, first.token, service.courtId, slotAt(15));
  const bySecond = await book(service, second.token, service.courtId, slotAt(16));

  const response = await service.request("GET", "/v1/audit-events?limit=100", { token: first.token });
  const targets = response.body.items.map((e) => e.target.id);

  assert.ok(targets.includes(byFirst.body.id));
  assert.ok(!targets.includes(bySecond.body.id));
  assert.ok(response.body.items.every((e) => e.delegationId === first.delegation.id));
});

test("the trail pages newest first with an opaque cursor", async () => {
  const token = await signInAs(`student-${randomSuffix()}`, SCOPES.student);

  for (const hour of [9, 10, 11]) {
    await book(service, token, service.courtId, slotAt(hour));
  }

  const first = await service.request("GET", "/v1/audit-events?limit=2", { token });
  assert.equal(first.body.items.length, 2);
  assert.ok(first.body.nextCursor);

  const second = await service.request(
    "GET",
    `/v1/audit-events?limit=2&cursor=${encodeURIComponent(first.body.nextCursor)}`,
    { token }
  );
  assert.equal(second.body.items.length, 1);
  assert.equal(second.body.nextCursor, undefined);

  const ids = [...first.body.items, ...second.body.items].map((e) => Number(e.id.slice(4)));
  assert.deepEqual(ids, [...ids].sort((a, b) => b - a), "newest first");

  const unknown = await service.request("GET", "/v1/audit-events?since=yesterday", { token });
  assert.equal(unknown.status, 400);
});
