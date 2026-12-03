// Tests for the A2A agent (a2a-server.mjs): the Agent Card, SendMessage and
// GetTask over JSON-RPC, against the fake API.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { startFakeApi, delegatedToken } from "./fake-api.mjs";
import { createA2AServer, idempotencyKeyFor } from "../a2a-server.mjs";

let api;
let server;
let base;
let rpcId = 0;

const agentToken = delegatedToken({ sub: "student-1", dlg: "dlg_a2a1", agent: "campus-assistant" });

before(async () => {
  api = await startFakeApi();
  server = createA2AServer({ apiBaseUrl: api.base });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((r) => server.close(r));
  await api.close();
});

async function rpc(method, params, { token = agentToken } = {}) {
  const response = await fetch(`${base}/a2a`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "A2A-Version": "1.0",
      ...(token && { Authorization: `Bearer ${token}` })
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params })
  });
  return { status: response.status, headers: response.headers, body: await response.json() };
}

function userMessage(data, extra = {}) {
  return {
    messageId: randomUUID(),
    role: "ROLE_USER",
    parts: [{ data, mediaType: "application/json" }],
    ...extra
  };
}

const send = (data, extra, options) => rpc("SendMessage", { message: userMessage(data, extra) }, options);

test("the Agent Card is served at the well-known path", async () => {
  const response = await fetch(`${base}/.well-known/agent-card.json`);
  assert.equal(response.status, 200);
  const card = await response.json();

  for (const field of ["name", "description", "version", "supportedInterfaces", "capabilities", "defaultInputModes", "defaultOutputModes", "skills"]) {
    assert.ok(field in card, `card is missing ${field}`);
  }

  assert.deepEqual(card.supportedInterfaces[0], {
    url: `${base}/a2a`,
    protocolBinding: "JSONRPC",
    protocolVersion: "1.0"
  });
  assert.equal(card.securitySchemes.delegatedBearer.httpAuthSecurityScheme.scheme, "Bearer");
  assert.deepEqual(
    card.skills.map((s) => s.id),
    ["search-courts", "book-court", "list-bookings", "cancel-booking"]
  );
  for (const skill of card.skills) {
    for (const field of ["id", "name", "description", "tags"]) assert.ok(skill[field], `${skill.id}.${field}`);
  }
});

test("SendMessage returns a completed task with the result as an artifact", async () => {
  const { status, headers, body } = await send({ skill: "search-courts", query: "hall c" });

  assert.equal(status, 200);
  assert.equal(headers.get("a2a-version"), "1.0");
  const { task } = body.result;
  assert.equal(task.status.state, "TASK_STATE_COMPLETED");
  assert.equal(task.status.message.role, "ROLE_AGENT");
  assert.equal(task.artifacts[0].name, "courts");
  assert.deepEqual(task.artifacts[0].parts[0].data.items.map((c) => c.id), ["crt_test05"]);
  assert.equal(task.history[0].role, "ROLE_USER");
});

test("book-court books through the API with the caller's delegated token", async () => {
  api.requests.length = 0;
  const message = userMessage({
    skill: "book-court",
    courtId: "crt_test17",
    startTime: "2026-12-12T10:00:00+07:00",
    endTime: "2026-12-12T11:00:00+07:00"
  });

  const first = await rpc("SendMessage", { message });
  assert.equal(first.body.result.task.status.state, "TASK_STATE_COMPLETED");
  const booking = first.body.result.task.artifacts[0].parts[0].data;
  assert.equal(booking.courtId, "crt_test17");

  const post = api.requests.find((r) => r.method === "POST");
  assert.equal(post.auth, `Bearer ${agentToken}`, "the caller's token is forwarded, not one of the agent's own");
  assert.equal(post.idempotencyKey, idempotencyKeyFor("dlg_a2a1", message.messageId));

  // The same message delivered twice books once.
  const retry = await rpc("SendMessage", { message });
  assert.equal(retry.body.result.task.artifacts[0].parts[0].data.id, booking.id);
  assert.equal(api.bookings.filter((b) => b.courtId === "crt_test17").length, 1);
});

test("the derived idempotency key is a valid version-4 UUID", () => {
  const key = idempotencyKeyFor("dlg_x", "message-1");
  assert.match(key, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(key, idempotencyKeyFor("dlg_x", "message-1"));
  assert.notEqual(key, idempotencyKeyFor("dlg_y", "message-1"));
});

test("cancel-booking waits in TASK_STATE_INPUT_REQUIRED until the student approves", async () => {
  const made = await send({
    skill: "book-court",
    courtId: "crt_test19",
    startTime: "2026-12-12T12:00:00+07:00",
    endTime: "2026-12-12T13:00:00+07:00"
  });
  const bookingId = made.body.result.task.artifacts[0].parts[0].data.id;

  const asked = await send({ skill: "cancel-booking", bookingId, reason: "Exam moved" });
  const task = asked.body.result.task;
  assert.equal(task.status.state, "TASK_STATE_INPUT_REQUIRED");
  const confirmationId = task.status.message.parts[1].data.confirmation.id;
  assert.match(task.status.message.parts[0].text, /approve/);
  assert.equal(api.bookings.find((b) => b.id === bookingId).status, "confirmed");

  const stillWaiting = await rpc("GetTask", { id: task.id });
  assert.equal(stillWaiting.body.result.status.state, "TASK_STATE_INPUT_REQUIRED");

  api.decide(confirmationId, "approved");

  const done = await rpc("GetTask", { id: task.id });
  assert.equal(done.body.result.status.state, "TASK_STATE_COMPLETED");
  assert.equal(api.bookings.find((b) => b.id === bookingId).status, "cancelled");
});

test("a rejected cancellation ends the task as TASK_STATE_REJECTED", async () => {
  const made = await send({
    skill: "book-court",
    courtId: "crt_test21",
    startTime: "2026-12-12T14:00:00+07:00",
    endTime: "2026-12-12T15:00:00+07:00"
  });
  const bookingId = made.body.result.task.artifacts[0].parts[0].data.id;
  const asked = await send({ skill: "cancel-booking", bookingId, reason: "Changed plans" });
  const task = asked.body.result.task;

  api.decide(task.status.message.parts[1].data.confirmation.id, "rejected");

  // Following up on the task with a message works as well as GetTask.
  const followUp = await rpc("SendMessage", {
    message: { messageId: randomUUID(), role: "ROLE_USER", taskId: task.id, parts: [{ text: "Any news?" }] }
  });
  assert.equal(followUp.body.result.task.status.state, "TASK_STATE_REJECTED");
});

test("a refusal from the delegation's caps rejects the task, with the structured error", async () => {
  const capped = delegatedToken({ dlg: "dlg_capped", fake: "capped" });

  const { body } = await send(
    { skill: "book-court", courtId: "crt_test23", startTime: "2026-12-12T16:00:00+07:00", endTime: "2026-12-12T17:00:00+07:00" },
    {},
    { token: capped }
  );

  const { status } = body.result.task;
  assert.equal(status.state, "TASK_STATE_REJECTED");
  const error = status.message.parts[1].data;
  assert.equal(error.error, "delegation-cap-exceeded");
  assert.equal(error.cap, "maxBookingsPerDay");
  assert.equal(error.retryable, false);
});

test("a revoked delegation leaves the task in TASK_STATE_AUTH_REQUIRED", async () => {
  const revoked = delegatedToken({ dlg: "dlg_revoked", fake: "revoked" });

  const { body } = await send({ skill: "list-bookings" }, {}, { token: revoked });

  const { status } = body.result.task;
  assert.equal(status.state, "TASK_STATE_AUTH_REQUIRED");
  assert.match(status.message.parts[0].text, /revoked/);
});

test("a message without a skill gets a reply message, not a task", async () => {
  const { body } = await rpc("SendMessage", {
    message: { messageId: randomUUID(), role: "ROLE_USER", parts: [{ text: "Book me a court please" }] }
  });
  assert.ok(body.result.message, "a direct reply");
  assert.ok(!body.result.task);
  assert.match(body.result.message.parts[0].text, /search-courts/);
});

test("JSON-RPC errors: unknown method, bad params, unknown skill, task not found", async () => {
  const unknownMethod = await rpc("DeleteEverything", {});
  assert.equal(unknownMethod.body.error.code, -32601);

  const noMessage = await rpc("SendMessage", {});
  assert.equal(noMessage.body.error.code, -32602);

  const unknownSkill = await send({ skill: "teleport" });
  assert.equal(unknownSkill.body.error.code, -32602);
  assert.match(unknownSkill.body.error.message, /book-court/);

  const badInput = await send({ skill: "book-court", courtId: "nope" });
  assert.equal(badInput.body.error.code, -32602);

  const missing = await rpc("GetTask", { id: "no-such-task" });
  assert.equal(missing.body.error.code, -32001);
  assert.equal(missing.body.error.data[0].reason, "TASK_NOT_FOUND");
});

test("a task is visible only to the delegation that created it", async () => {
  const { body } = await send({ skill: "list-bookings" });
  const id = body.result.task.id;

  const other = delegatedToken({ sub: "student-2", dlg: "dlg_other" });
  const response = await rpc("GetTask", { id }, { token: other });
  assert.equal(response.body.error.code, -32001);
});

test("the agent refuses a missing token and a user's own token", async () => {
  const none = await rpc("SendMessage", { message: userMessage({ skill: "list-bookings" }) }, { token: null });
  assert.equal(none.status, 401);
  assert.match(none.headers.get("www-authenticate"), /Bearer/);

  const own = await rpc("SendMessage", { message: userMessage({ skill: "list-bookings" }) }, { token: "good" });
  assert.equal(own.status, 403);
  assert.match(own.body.error.message, /delegation/);
});

test("the v0.3 method names are accepted", async () => {
  const sent = await rpc("message/send", { message: userMessage({ skill: "list-bookings" }) });
  assert.equal(sent.body.result.task.status.state, "TASK_STATE_COMPLETED");

  const got = await rpc("tasks/get", { id: sent.body.result.task.id });
  assert.equal(got.body.result.id, sent.body.result.task.id);
});
