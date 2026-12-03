// Tests for `npm run token` (get-token.mjs): the student signs in, the
// student's token is exchanged for a delegated one, and only the delegated
// token is written down. A fake Keycloak and the fake API stand in for the
// real ones.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

import { startFakeApi, STUDENT_TOKEN } from "./fake-api.mjs";

const SCRIPT = fileURLToPath(new URL("../get-token.mjs", import.meta.url));

let tmpDir;
let api;
let keycloak;
let signIns;

function startFakeKeycloak() {
  signIns = [];

  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const form = Object.fromEntries(new URLSearchParams(raw));
    signIns.push({ path: req.url, form });

    res.setHeader("Content-Type", "application/json");

    if (req.url !== "/realms/badminton-booking/protocol/openid-connect/token") {
      res.statusCode = 404;
      return res.end("{}");
    }

    if (form.username !== "student-a" || form.password !== "password") {
      res.statusCode = 401;
      return res.end(JSON.stringify({ error: "invalid_grant", error_description: "Invalid user credentials" }));
    }

    return res.end(JSON.stringify({ access_token: STUDENT_TOKEN, token_type: "Bearer", expires_in: 300 }));
  });

  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () =>
      resolve({ url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) })
    )
  );
}

function runScript(envFile) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT], {
      env: { ...process.env, BOOKING_ENV_FILE: envFile },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("exit", (code) => resolve({ code, out, err }));
  });
}

function writeEnv(name, values) {
  const file = path.join(tmpDir, name);
  fs.writeFileSync(file, Object.entries(values).map(([k, v]) => `${k}=${v}`).join("\n") + "\n");
  return file;
}

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "badminton-token-test-"));
  api = await startFakeApi();
  keycloak = await startFakeKeycloak();
});

after(async () => {
  await api?.close();
  await keycloak?.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("npm run token stores a delegated token, never the student's own", async () => {
  const envFile = writeEnv("grant.env", {
    BOOKING_API_BASE_URL: api.base,
    BOOKING_ACCESS_TOKEN: "",
    BOOKING_DELEGATION_ID: "dlg_old1",
    KEYCLOAK_URL: keycloak.url,
    KEYCLOAK_USERNAME: "student-a",
    KEYCLOAK_PASSWORD: "password",
    AGENT_MAX_BOOKINGS_PER_DAY: "1"
  });
  api.requests.length = 0;

  const { code, out, err } = await runScript(envFile);
  assert.equal(code, 0, err);

  // Signed in as the student, asking for the scopes it will delegate.
  assert.equal(signIns[0].form.grant_type, "password");
  assert.match(signIns[0].form.scope, /bookings:write/);

  // Revoked the old grant, then asked for a new one, both as the student.
  const [revoke, grant] = api.requests;
  assert.equal(revoke.path, "/v1/delegations/dlg_old1/revocation");
  assert.equal(revoke.auth, `Bearer ${STUDENT_TOKEN}`);
  assert.equal(grant.path, "/v1/delegations");
  assert.equal(grant.auth, `Bearer ${STUDENT_TOKEN}`);
  assert.deepEqual(grant.body, {
    agentId: "badminton-mcp",
    scopes: ["courts:read", "bookings:read", "bookings:write"],
    caps: { maxBookingsPerDay: 1 }
  });

  const written = fs.readFileSync(envFile, "utf8");
  const env = parseEnv(written);

  assert.ok(!written.includes(STUDENT_TOKEN), "the student's own token must never be written down");
  assert.equal(env.BOOKING_DELEGATION_ID, "dlg_new1");

  const claims = JSON.parse(Buffer.from(env.BOOKING_ACCESS_TOKEN.split(".")[1], "base64url").toString());
  assert.equal(claims.act.sub, "agent:badminton-mcp");
  assert.equal(claims.dlg, "dlg_new1");

  // The rest of the file is kept, so the next run can sign in again.
  assert.equal(env.KEYCLOAK_USERNAME, "student-a");
  assert.equal(env.KEYCLOAK_PASSWORD, "password");
  assert.match(out, /Your own token was not saved/);
});

test("a failed sign-in leaves the env file untouched", async () => {
  const envFile = writeEnv("bad.env", {
    BOOKING_API_BASE_URL: api.base,
    BOOKING_ACCESS_TOKEN: "previous-token",
    KEYCLOAK_URL: keycloak.url,
    KEYCLOAK_USERNAME: "student-a",
    KEYCLOAK_PASSWORD: "wrong"
  });
  const before = fs.readFileSync(envFile, "utf8");

  const { code, err } = await runScript(envFile);
  assert.notEqual(code, 0);
  assert.match(err, /Keycloak refused the sign-in/);
  assert.equal(fs.readFileSync(envFile, "utf8"), before);
});

test("values that need quoting survive being written and read back", async () => {
  const envFile = writeEnv("quoted.env", {
    BOOKING_API_BASE_URL: api.base,
    KEYCLOAK_URL: keycloak.url,
    KEYCLOAK_USERNAME: "student-a",
    KEYCLOAK_PASSWORD: "password",
    AGENT_ID: "badminton-mcp"
  });
  fs.appendFileSync(envFile, "NOTE='two words # not a comment'\n");

  const { code, err } = await runScript(envFile);
  assert.equal(code, 0, err);
  assert.equal(parseEnv(fs.readFileSync(envFile, "utf8")).NOTE, "two words # not a comment");
});
