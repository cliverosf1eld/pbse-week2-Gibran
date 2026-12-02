// Tests for the MCP server. Each test starts server.mjs as a child process, as
// an MCP host does, and talks newline-delimited JSON-RPC over its stdin and
// stdout. The booking API is a small fake HTTP server on a random port, so no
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

const SERVER = fileURLToPath(new URL("../server.mjs", import.meta.url));
const PROBLEMS = "https://api.example.com/problems";
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// ---------------------------------------------------------------------------
// The fake API. 24 courts: crt_test05 is the only "Hall C" one, even indexes
// are retired, and crt_test07 is active but not available. Cursors are offsets.
// ---------------------------------------------------------------------------

const courts = Array.from({ length: 24 }, (_, i) => ({
  id: `crt_test${String(i).padStart(2, "0")}`,
  name: i === 5 ? "Hall C Court 9" : `Court ${i}`,
  location: "UGM Sports Hall",
  courtType: "indoor",
  status: i % 2 === 0 ? "retired" : "active",
  isAvailable: i !== 7
}));

function startFakeApi() {
  const requests = [];
  const bookings = [];
  const keys = new Map();

  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const url = new URL(req.url, "http://fake");
    const auth = req.headers.authorization;
    requests.push({
      method: req.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      auth,
      idempotencyKey: req.headers["idempotency-key"],
      body: raw ? JSON.parse(raw) : undefined
    });

    const send = (status, body, headers = {}) => {
      res.writeHead(status, { "Content-Type": "application/json", ...headers });
      res.end(body === undefined ? "" : JSON.stringify(body));
    };
    const problem = (status, slug, extra = {}) =>
      send(status, { type: `${PROBLEMS}/${slug}`, title: slug, status, ...extra });

    if (!auth || auth === "Bearer expired") return problem(401, "unauthenticated");
    if (auth === "Bearer busy") return send(429, undefined, { "Retry-After": "30" });

    if (req.method === "GET" && url.pathname === "/v1/courts") {
      const status = url.searchParams.get("status");
      const limit = Number(url.searchParams.get("limit") || 20);
      const offset = Number(url.searchParams.get("cursor") || 0);
      const all = status ? courts.filter((c) => c.status === status) : courts;
      const body = { items: all.slice(offset, offset + limit) };
      if (offset + limit < all.length) body.nextCursor = String(offset + limit);
      return send(200, body);
    }

    const courtMatch = url.pathname.match(/^\/v1\/courts\/([^/]+)$/);
    if (req.method === "GET" && courtMatch) {
      const court = courts.find((c) => c.id === courtMatch[1]);
      return court ? send(200, court) : problem(404, "not-found", { detail: "Court not found" });
    }

    if (req.method === "GET" && url.pathname === "/v1/bookings") {
      return send(200, { items: bookings });
    }

    const bookingMatch = url.pathname.match(/^\/v1\/bookings\/([^/]+)$/);
    if (req.method === "GET" && bookingMatch) {
      const booking = bookings.find((b) => b.id === bookingMatch[1]);
      return booking ? send(200, booking) : problem(404, "not-found", { detail: "Booking not found" });
    }

    if (req.method === "POST" && url.pathname === "/v1/bookings") {
      if (auth === "Bearer readonly") {
        return problem(403, "insufficient-scope", {
          detail: "This operation requires the bookings:write scope",
          requiredScopes: ["bookings:write"]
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
        (b) => b.courtId === body.courtId && Date.parse(b.startTime) < end && start < Date.parse(b.endTime)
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
      return send(201, booking, { Location: `/v1/bookings/${booking.id}` });
    }

    return problem(404, "not-found");
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        base: `http://127.0.0.1:${server.address().port}/v1`,
        requests,
        close: () => new Promise((r) => server.close(r))
      });
    });
  });
}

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

test("tools/list advertises five tools with honest annotations", async () => {
  const { result } = await client.rpc("tools/list", {});
  const tools = Object.fromEntries(result.tools.map((t) => [t.name, t]));

  assert.deepEqual(Object.keys(tools).sort(), [
    "book_court",
    "get_booking_details",
    "get_court_details",
    "list_visible_bookings",
    "search_courts"
  ]);

  for (const name of ["search_courts", "get_court_details", "list_visible_bookings", "get_booking_details"]) {
    assert.equal(tools[name].annotations.readOnlyHint, true, `${name} should be read-only`);
  }

  const book = tools.book_court;
  assert.equal(book.annotations.readOnlyHint, false);
  assert.equal(book.annotations.destructiveHint, false);
  assert.equal(book.annotations.idempotentHint, true);
  assert.ok(book.inputSchema.required.includes("idempotencyKey"));
  // The slide-3 checklist: every heading must be in the description.
  for (const part of ["PRECONDITIONS", "SIDE EFFECTS", "UNITS", "REVERSIBILITY", "RETRIES"]) {
    assert.match(book.description, new RegExp(part));
  }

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

test("book_court with a read-only token is insufficient-scope and names the scope", async () => {
  const readOnly = await startClient({ token: "readonly" });
  try {
    const { data } = await readOnly.call("book_court", BOOKING);
    assertErrorShape(data);
    assert.equal(data.error, "insufficient-scope");
    assert.equal(data.retryable, false);
    assert.deepEqual(data.requiredScopes, ["bookings:write"]);
    assert.match(data.suggestion, /npm run token/);
  } finally {
    await readOnly.close();
  }
});

// ---------------------------------------------------------------------------
// The error shape (slide 55) for the other failures
// ---------------------------------------------------------------------------

test("401 is unauthenticated and tells the user to run npm run token", async () => {
  const expired = await startClient({ token: "expired" });
  try {
    const { isError, data } = await expired.call("list_visible_bookings", {});
    assert.equal(isError, true);
    assertErrorShape(data);
    assert.equal(data.error, "unauthenticated");
    assert.equal(data.httpStatus, 401);
    assert.equal(data.retryable, false);
    assert.match(data.suggestion, /npm run token/);
  } finally {
    await expired.close();
  }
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
  const busy = await startClient({ token: "busy" });
  try {
    const { data } = await busy.call("search_courts", {});
    assertErrorShape(data);
    assert.equal(data.error, "rate-limited");
    assert.equal(data.retryable, true);
    assert.equal(data.retryAfter, 30);
  } finally {
    await busy.close();
  }
});

test("API down is api-unreachable, and book_court says to reuse the same key", async () => {
  // A port that was free a moment ago, so nothing is listening on it.
  const port = await new Promise((resolve) => {
    const probe = http.createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
  const down = await startClient({ baseUrl: `http://127.0.0.1:${port}/v1` });
  try {
    const { data } = await down.call("book_court", BOOKING);
    assertErrorShape(data);
    assert.equal(data.error, "api-unreachable");
    assert.equal(data.retryable, true);
    assert.match(data.suggestion, /same idempotencyKey/);
  } finally {
    await down.close();
  }
});

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

test("a token written to the env file later is used without restarting the server", async () => {
  const envFile = "refresh.env";
  const fresh = await startClient({ token: "", baseUrl: "", envFile });
  try {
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
  } finally {
    await fresh.close();
  }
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
