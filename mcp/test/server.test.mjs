// Tests for the MCP server. Each test starts server.mjs as a child process, as
// an MCP host does, and talks newline-delimited JSON-RPC over its stdin and
// stdout. The booking API is the fake in fake-api.mjs, on a random port, so no
// Keycloak, Postgres or real API is needed.
//
// Run from mcp/:  npm test

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { startFakeApi, delegatedToken } from "./fake-api.mjs";

const SERVER = fileURLToPath(new URL("../server.mjs", import.meta.url));
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// ---------------------------------------------------------------------------
// A minimal MCP client over the server's stdio.
// ---------------------------------------------------------------------------

let tmpDir;
let api;

// The server reads mcp/.env first. BOOKING_ENV_FILE points it at a file in a
// temp folder instead, so a developer's real mcp/.env is never read or touched.
async function startClient({ token = "good", baseUrl = api.base, envFile = "none.env" } = {}) {
  const child = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env,
      BOOKING_ENV_FILE: path.join(tmpDir, envFile),
      BOOKING_API_BASE_URL: baseUrl,
      BOOKING_ACCESS_TOKEN: token
    },
    stdio: ["pipe", "pipe", "pipe"]
  });

  const pending = new Map();
  const stray = [];
  let buffer = "";
  let nextId = 0;

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        stray.push(line);
        continue;
      }
      pending.get(message.id)?.(message);
    }
  });
  child.stderr.resume();

  const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

  const rpc = (method, params) =>
    new Promise((resolve, reject) => {
      const id = ++nextId;
      const timer = setTimeout(() => reject(new Error(`no answer to ${method}`)), 10_000);
      pending.set(id, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
      send({ id, method, params });
    });

  const init = await rpc("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-tests", version: "0" }
  });
  assert.ok(init.result?.serverInfo, `initialize failed: ${JSON.stringify(init.error)}`);
  send({ method: "notifications/initialized", params: {} });

  return {
    rpc,
    // Calls a tool and returns its parsed JSON payload.
    async call(name, args = {}) {
      const response = await rpc("tools/call", { name, arguments: args });
      assert.ok(response.result, `tools/call ${name} failed: ${JSON.stringify(response.error)}`);
      return {
        isError: Boolean(response.result.isError),
        data: JSON.parse(response.result.content[0].text)
      };
    },
    // Stops the server and checks it never wrote anything but JSON-RPC to stdout.
    async close() {
      child.stdin.end();
      child.kill();
      await new Promise((r) => (child.exitCode !== null ? r() : child.once("exit", r)));
      assert.deepEqual(stray, [], "stdout must carry only JSON-RPC messages");
    }
  };
}

async function withClient(options, work) {
  const client = await startClient(options);
  try {
    await work(client);
  } finally {
    await client.close();
  }
}

function assertErrorShape(data) {
  for (const field of ["error", "message", "retryable", "retryAfter", "suggestion"]) {
    assert.ok(field in data, `error result is missing "${field}"`);
  }
  assert.match(data.error, /^[a-z0-9-]+$/, "error must be a stable code, not prose");
  assert.equal(typeof data.retryable, "boolean");
}

const BOOKING = {
  courtId: "crt_test09",
  startTime: "2026-12-10T19:00:00+07:00",
  endTime: "2026-12-10T20:00:00+07:00",
  idempotencyKey: "0f7c1b9e-3d21-4a6f-9c05-8e2b7d41a9f0"
};

let client;

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "badminton-mcp-test-"));
  api = await startFakeApi();
  client = await startClient();
});

after(async () => {
  await client?.close();
  await api?.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

const READ_TOOLS = [
  "search_courts",
  "get_court_details",
  "list_visible_bookings",
  "get_booking_details",
  "get_confirmation",
  "get_agent_permissions",
  "list_agent_activity"
];

test("tools/list advertises nine tools with honest annotations", async () => {
  const { result } = await client.rpc("tools/list", {});
  const tools = Object.fromEntries(result.tools.map((t) => [t.name, t]));

  assert.deepEqual(Object.keys(tools).sort(), [...READ_TOOLS, "book_court", "cancel_booking"].sort());

  for (const name of READ_TOOLS) {
    assert.equal(tools[name].annotations.readOnlyHint, true, `${name} should be read-only`);
  }

  const book = tools.book_court;
  assert.equal(book.annotations.readOnlyHint, false);
  assert.equal(book.annotations.destructiveHint, false);
  assert.equal(book.annotations.idempotentHint, true);
  assert.ok(book.inputSchema.required.includes("idempotencyKey"));

  const cancel = tools.cancel_booking;
  assert.equal(cancel.annotations.readOnlyHint, false);
  assert.equal(cancel.annotations.destructiveHint, true, "cancelling cannot be undone");
  assert.equal(cancel.annotations.idempotentHint, true);

  // The slide-3 checklist: every heading must be in both write tools.
  for (const tool of [book, cancel]) {
    for (const part of ["PRECONDITIONS", "SIDE EFFECTS", "REVERSIBILITY", "RETRIES"]) {
      assert.match(tool.description, new RegExp(part), `${tool.name}: ${part}`);
    }
  }
  assert.match(book.description, /UNITS/);
  assert.match(book.description, /LIMITS/);

  // No tool takes an owner: the API derives it from the token.
  for (const tool of result.tools) {
    assert.ok(!("ownerId" in (tool.inputSchema.properties || {})), `${tool.name} must not take ownerId`);
  }
});

// ---------------------------------------------------------------------------
// search_courts paging
// ---------------------------------------------------------------------------

test("search_courts without a filter reads exactly one page and passes the cursor through", async () => {
  api.requests.length = 0;
  const first = await client.call("search_courts", { limit: 5 });
  assert.equal(api.requests.length, 1);
  assert.equal(first.data.count, 5);
  assert.equal(first.data.nextCursor, "5");

  const last = await client.call("search_courts", { limit: 5, cursor: "20" });
  assert.equal(api.requests[1].query.cursor, "20");
  assert.equal(last.data.count, 4);
  assert.equal(last.data.nextCursor, null);
});

test("search_courts finds a match that is not on the first page", async () => {
  api.requests.length = 0;
  const { isError, data } = await client.call("search_courts", { query: "hall c", limit: 2 });
  assert.equal(isError, false);
  assert.deepEqual(data.items.map((c) => c.id), ["crt_test05"]);
  assert.ok(api.requests.length > 1, "the match is on page 3, so more than one page must be read");
});

test("search_courts stops after 10 pages and says the search is incomplete", async () => {
  api.requests.length = 0;
  const { data } = await client.call("search_courts", { query: "nonexistent", limit: 1 });
  assert.equal(api.requests.length, 10);
  assert.equal(data.count, 0);
  assert.equal(data.nextCursor, "10");
  assert.match(data.note, /before concluding that nothing matches/);
});

test("search_courts availableOnly asks for active courts and stops on a page boundary", async () => {
  api.requests.length = 0;
  // Active courts are 1,3,5,7,...; from offset 3 the pages are [7,9,11] and
  // [13,15,17]. Court 7 is unavailable, so page one gives two matches and the
  // whole of page two is kept rather than cut at three.
  const { data } = await client.call("search_courts", { availableOnly: true, limit: 3, cursor: "3" });
  assert.ok(api.requests.every((r) => r.query.status === "active"));
  assert.deepEqual(data.items.map((c) => c.id), [
    "crt_test09", "crt_test11", "crt_test13", "crt_test15", "crt_test17"
  ]);
  assert.equal(data.nextCursor, "9");
});

// ---------------------------------------------------------------------------
// book_court
// ---------------------------------------------------------------------------

test("book_court creates a booking and sends the Idempotency-Key header", async () => {
  api.requests.length = 0;
  const { isError, data } = await client.call("book_court", BOOKING);
  assert.equal(isError, false);
  assert.equal(data.booking.status, "confirmed");
  assert.equal(data.idempotencyKey, BOOKING.idempotencyKey);

  const [request] = api.requests;
  assert.equal(request.method, "POST");
  assert.equal(request.path, "/v1/bookings");
  assert.equal(request.idempotencyKey, BOOKING.idempotencyKey);
  assert.equal(request.auth, "Bearer good");
  assert.deepEqual(request.body, {
    courtId: BOOKING.courtId,
    startTime: BOOKING.startTime,
    endTime: BOOKING.endTime
  });
});

test("book_court retried with the same key returns the same booking, not a second one", async () => {
  const first = await client.call("book_court", BOOKING);
  const retry = await client.call("book_court", BOOKING);
  assert.equal(retry.isError, false);
  assert.equal(retry.data.booking.id, first.data.booking.id);

  const list = await client.call("list_visible_bookings", {});
  assert.equal(list.data.items.filter((b) => b.courtId === BOOKING.courtId).length, 1);
});

test("book_court with a reused key for a different slot is idempotency-key-reuse", async () => {
  const { isError, data } = await client.call("book_court", {
    ...BOOKING,
    startTime: "2026-12-11T19:00:00+07:00",
    endTime: "2026-12-11T20:00:00+07:00"
  });
  assert.equal(isError, true);
  assertErrorShape(data);
  assert.equal(data.error, "idempotency-key-reuse");
  assert.equal(data.retryable, false);
  assert.match(data.suggestion, /new UUID v4/);
});

test("book_court on a taken slot is court-slot-unavailable and points to search_courts", async () => {
  const { isError, data } = await client.call("book_court", {
    ...BOOKING,
    idempotencyKey: "8b5d1c3a-2f4e-4a6b-8c7d-9e0f1a2b3c4d"
  });
  assert.equal(isError, true);
  assertErrorShape(data);
  assert.equal(data.error, "court-slot-unavailable");
  assert.equal(data.httpStatus, 409);
  assert.equal(data.retryable, false);
  assert.match(data.suggestion, /search_courts/);
  assert.ok(data.conflictingBookingId);
});

test("book_court on an unknown court passes the API's invalidParams through", async () => {
  const { data } = await client.call("book_court", {
    ...BOOKING,
    courtId: "crt_nothere",
    idempotencyKey: "1a2b3c4d-5e6f-4a1b-9c2d-3e4f5a6b7c8d"
  });
  assert.equal(data.error, "validation-failed");
  assert.equal(data.invalidParams[0].name, "courtId");
  assert.match(data.suggestion, /search_courts/);
});

test("book_court refuses a malformed key or time before calling the API", async () => {
  api.requests.length = 0;
  for (const bad of [
    { ...BOOKING, idempotencyKey: "not-a-uuid" },
    { ...BOOKING, idempotencyKey: "0f7c1b9e-3d21-1a6f-9c05-8e2b7d41a9f0" }, // version 1
    { ...BOOKING, startTime: "2026-12-10 19:00" }
  ]) {
    const response = await client.rpc("tools/call", { name: "book_court", arguments: bad });
    assert.ok(response.error || response.result?.isError, `should refuse ${JSON.stringify(bad)}`);
  }
  assert.equal(api.requests.length, 0);
});

test("book_court outside the delegation's caps is refused and names the cap", async () => {
  await withClient({ token: "capped" }, async (capped) => {
    const { isError, data } = await capped.call("book_court", BOOKING);
    assert.equal(isError, true);
    assertErrorShape(data);
    assert.equal(data.error, "delegation-cap-exceeded");
    assert.equal(data.retryable, false);
    assert.equal(data.cap, "maxBookingsPerDay");
    assert.equal(data.limit, 2);
    assert.match(data.suggestion, /get_agent_permissions/);
  });
});

test("book_court with a read-only token is insufficient-scope and names the scope", async () => {
  await withClient({ token: "readonly" }, async (readOnly) => {
    const { data } = await readOnly.call("book_court", BOOKING);
    assertErrorShape(data);
    assert.equal(data.error, "insufficient-scope");
    assert.equal(data.retryable, false);
    assert.deepEqual(data.requiredScopes, ["bookings:write"]);
    assert.match(data.suggestion, /npm run token/);
  });
});

// ---------------------------------------------------------------------------
// cancel_booking and the confirmation gate
// ---------------------------------------------------------------------------

test("cancel_booking with a delegated token waits for the user's approval", async () => {
  const token = delegatedToken();

  await withClient({ token }, async (agent) => {
    const made = await agent.call("book_court", {
      ...BOOKING,
      courtId: "crt_test11",
      idempotencyKey: "2b3c4d5e-6f70-4a1b-8c2d-3e4f5a6b7c8e"
    });
    const bookingId = made.data.booking.id;

    api.requests.length = 0;
    const asked = await agent.call("cancel_booking", { bookingId, reason: "Exam moved" });
    assert.equal(asked.isError, false);
    assert.equal(asked.data.status, "awaiting-approval");
    assert.match(asked.data.confirmation.id, /^cnf_/);
    assert.match(asked.data.note, /Nothing is cancelled yet/);

    // It read the booking first and cancelled against that exact version.
    const [read, cancel] = api.requests;
    assert.equal(read.method, "GET");
    assert.equal(cancel.method, "POST");
    assert.equal(cancel.ifMatch, `"etag-${bookingId}-confirmed"`);
    assert.deepEqual(cancel.body, { reason: "Exam moved" });

    assert.equal(api.bookings.find((b) => b.id === bookingId).status, "confirmed");

    const again = await agent.call("cancel_booking", { bookingId, reason: "Exam moved" });
    assert.equal(again.data.confirmation.id, asked.data.confirmation.id);

    const waiting = await agent.call("get_confirmation", { confirmationId: asked.data.confirmation.id });
    assert.equal(waiting.data.status, "pending");

    api.decide(asked.data.confirmation.id, "approved");

    const decided = await agent.call("get_confirmation", { confirmationId: asked.data.confirmation.id });
    assert.equal(decided.data.status, "approved");
  });
});

test("cancel_booking with the user's own token cancels at once", async () => {
  const made = await client.call("book_court", {
    ...BOOKING,
    courtId: "crt_test13",
    idempotencyKey: "3c4d5e6f-7081-4a1b-8c2d-3e4f5a6b7c8f"
  });

  const { data } = await client.call("cancel_booking", { bookingId: made.data.booking.id, reason: "No longer needed" });
  assert.equal(data.status, "cancelled");
  assert.equal(data.cancellation.bookingId, made.data.booking.id);
});

test("get_confirmation on an unknown id points back to cancel_booking", async () => {
  const { data } = await client.call("get_confirmation", { confirmationId: "cnf_missing" });
  assert.equal(data.error, "not-found");
  assert.match(data.suggestion, /cancel_booking/);
});

// ---------------------------------------------------------------------------
// The agent's own delegation and activity
// ---------------------------------------------------------------------------

test("get_agent_permissions reads the delegation named in the agent's token", async () => {
  const token = delegatedToken({ sub: "student-7", dlg: "dlg_perm1" });

  await withClient({ token }, async (agent) => {
    const { isError, data } = await agent.call("get_agent_permissions");
    assert.equal(isError, false);
    assert.equal(data.actingFor, "student-7");
    assert.equal(data.actingAs, "agent:badminton-mcp");
    assert.equal(data.delegation.id, "dlg_perm1");
    assert.equal(data.delegation.caps.maxBookingsPerDay, 2);
  });
});

test("get_agent_permissions says so when the agent holds a non-delegated token", async () => {
  const { isError, data } = await client.call("get_agent_permissions");
  assert.equal(isError, true);
  assert.equal(data.error, "not-delegated");
  assert.match(data.suggestion, /npm run token/);
});

test("list_agent_activity returns the agent's audit trail", async () => {
  const token = delegatedToken({ dlg: "dlg_activity1" });

  await withClient({ token }, async (agent) => {
    await agent.call("book_court", {
      ...BOOKING,
      courtId: "crt_test15",
      idempotencyKey: "4d5e6f70-8192-4a1b-8c2d-3e4f5a6b7c90"
    });

    const { data } = await agent.call("list_agent_activity", { limit: 10 });
    assert.ok(data.items.length >= 1);
    assert.ok(data.items.every((e) => e.delegationId === "dlg_activity1"));
    assert.equal(data.items[0].action, "booking.create");
  });
});

// ---------------------------------------------------------------------------
// The error shape (slide 55) for the other failures
// ---------------------------------------------------------------------------

test("401 is unauthenticated and tells the user to run npm run token", async () => {
  await withClient({ token: "expired" }, async (expired) => {
    const { isError, data } = await expired.call("list_visible_bookings", {});
    assert.equal(isError, true);
    assertErrorShape(data);
    assert.equal(data.error, "unauthenticated");
    assert.equal(data.httpStatus, 401);
    assert.equal(data.retryable, false);
    assert.match(data.suggestion, /npm run token/);
  });
});

test("a revoked delegation is reported as revoked, not retried", async () => {
  await withClient({ token: "revoked" }, async (revoked) => {
    const { data } = await revoked.call("list_visible_bookings", {});
    assert.equal(data.error, "unauthenticated");
    assert.equal(data.retryable, false);
    assert.match(data.suggestion, /revoked/);
  });
});

test("404s name the tool to call instead", async () => {
  const court = await client.call("get_court_details", { courtId: "crt_missing" });
  assertErrorShape(court.data);
  assert.equal(court.data.error, "not-found");
  assert.match(court.data.suggestion, /search_courts/);

  const booking = await client.call("get_booking_details", { bookingId: "bkg_missing" });
  assert.equal(booking.data.error, "not-found");
  assert.match(booking.data.suggestion, /list_visible_bookings/);
});

test("429 is retryable and carries retryAfter in seconds", async () => {
  await withClient({ token: "busy" }, async (busy) => {
    const { data } = await busy.call("search_courts", {});
    assertErrorShape(data);
    assert.equal(data.error, "rate-limited");
    assert.equal(data.retryable, true);
    assert.equal(data.retryAfter, 30);
  });
});

test("API down is api-unreachable, and book_court says to reuse the same key", async () => {
  // A port that was free a moment ago, so nothing is listening on it.
  const port = await new Promise((resolve) => {
    const probe = http.createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });

  await withClient({ baseUrl: `http://127.0.0.1:${port}/v1` }, async (down) => {
    const { data } = await down.call("book_court", BOOKING);
    assertErrorShape(data);
    assert.equal(data.error, "api-unreachable");
    assert.equal(data.retryable, true);
    assert.match(data.suggestion, /same idempotencyKey/);
  });
});

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

test("a token written to the env file later is used without restarting the server", async () => {
  const envFile = "refresh.env";

  await withClient({ token: "", baseUrl: "", envFile }, async (fresh) => {
    const before = await fresh.call("list_visible_bookings", {});
    assertErrorShape(before.data);
    assert.equal(before.data.error, "missing-token");
    assert.match(before.data.suggestion, /npm run token/);

    // What `npm run token` does: write the token into the env file.
    fs.writeFileSync(
      path.join(tmpDir, envFile),
      `BOOKING_API_BASE_URL=${api.base}\nBOOKING_ACCESS_TOKEN=fromfile\n`
    );
    api.requests.length = 0;
    const after = await fresh.call("list_visible_bookings", {});
    assert.equal(after.isError, false);
    assert.equal(api.requests[0].auth, "Bearer fromfile");
  });
});

test("the example idempotency key in book_court's schema is a valid UUID v4", async () => {
  // A model copies the format of the example it is shown, so the example must
  // pass the API's own pattern.
  const { result } = await client.rpc("tools/list", {});
  const book = result.tools.find((t) => t.name === "book_court");
  const example = book.inputSchema.properties.idempotencyKey.description.match(/[0-9a-f-]{36}/i)?.[0];
  assert.ok(example, "the idempotencyKey description should show an example key");
  assert.match(example, UUID_V4);
});
