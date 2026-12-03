// npm run token: grant this agent a delegated token.
//
//   1. Sign the student in with Keycloak (the test-cli password grant). The
//      student's own token is held in memory only and never written anywhere.
//   2. Revoke the delegation this agent held before, if any, so an old token
//      does not stay usable alongside the new one.
//   3. Exchange the student's token at POST /v1/delegations for a delegated
//      token: `sub` is the student, `act.sub` is this agent, with limited
//      scopes and server-enforced caps.
//   4. Write only the delegated token, and its delegation id, into mcp/.env.
//
// The agent therefore never holds the student's own credential (Meeting 13,
// step 5), and the student can withdraw its access at any time from the web
// app's Agent access page.
//
// This is a command-line tool, not the MCP server, so it prints to stdout.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ENV_PATH = process.env.BOOKING_ENV_FILE || path.join(__dirname, ".env");

const DEFAULTS = {
  KEYCLOAK_URL: "http://localhost:8080",
  KEYCLOAK_REALM: "badminton-booking",
  KEYCLOAK_CLIENT_ID: "test-cli",
  BOOKING_API_BASE_URL: "http://localhost:3000/v1",
  AGENT_ID: "badminton-mcp"
};

// The student's token must carry every scope the agent is to receive:
// courts:read is a default scope on test-cli, the other two are optional
// and have to be asked for.
const STUDENT_SCOPE = "openid bookings:read bookings:write";
const AGENT_SCOPES = ["courts:read", "bookings:read", "bookings:write"];

function fail(message) {
  console.error(message);
  process.exit(1);
}

function setting(env, key) {
  return (env[key] || DEFAULTS[key] || "").trim();
}

// Quotes a value that would not survive being read back by parseEnv.
function formatValue(value) {
  const text = String(value);
  if (!/[\s#'"]/.test(text)) return text;
  return text.includes("'") ? `"${text}"` : `'${text}'`;
}

async function readJson(response) {
  return response.json().catch(() => ({}));
}

async function studentToken(env) {
  const username = env.KEYCLOAK_USERNAME;
  const password = env.KEYCLOAK_PASSWORD;

  if (!username || !password) {
    fail(`Set KEYCLOAK_USERNAME and KEYCLOAK_PASSWORD in ${ENV_PATH}`);
  }

  const url =
    `${setting(env, "KEYCLOAK_URL").replace(/\/+$/, "")}/realms/` +
    `${setting(env, "KEYCLOAK_REALM")}/protocol/openid-connect/token`;

  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: setting(env, "KEYCLOAK_CLIENT_ID"),
      grant_type: "password",
      username,
      password,
      scope: STUDENT_SCOPE
    })
  }).catch((error) => fail(`Could not reach Keycloak at ${url}: ${error.message}`));

  const body = await readJson(response);

  if (!response.ok) {
    fail(
      `Keycloak refused the sign-in: ${body.error_description || body.error || response.status}. ` +
        "If it says invalid_scope, the local realm is out of date; see Troubleshooting in mcp/README.md."
    );
  }

  return body.access_token;
}

async function revokePrevious(apiBase, ownToken, delegationId) {
  if (!delegationId) return;

  const response = await fetch(
    `${apiBase}/delegations/${encodeURIComponent(delegationId)}/revocation`,
    { method: "POST", headers: { Authorization: `Bearer ${ownToken}` } }
  ).catch(() => null);

  if (response?.ok) {
    console.log(`Revoked the previous delegation ${delegationId}.`);
  } else if (response && response.status !== 404) {
    console.warn(
      `Could not revoke the previous delegation ${delegationId} (HTTP ${response.status}). ` +
        "Revoke it on the Agent access page if it is still active."
    );
  }
}

function capsFrom(env) {
  const caps = {};

  if (env.AGENT_MAX_BOOKINGS_PER_DAY) caps.maxBookingsPerDay = Number(env.AGENT_MAX_BOOKINGS_PER_DAY);
  if (env.AGENT_EARLIEST_START_TIME) caps.earliestStartTime = env.AGENT_EARLIEST_START_TIME;
  if (env.AGENT_LATEST_END_TIME) caps.latestEndTime = env.AGENT_LATEST_END_TIME;

  return Object.keys(caps).length > 0 ? caps : undefined;
}

async function main() {
  if (!fs.existsSync(ENV_PATH)) {
    fail(`${ENV_PATH} does not exist. Copy mcp/.env.example to mcp/.env and fill it in.`);
  }

  const env = parseEnv(fs.readFileSync(ENV_PATH, "utf8"));
  const apiBase = setting(env, "BOOKING_API_BASE_URL").replace(/\/+$/, "");

  const ownToken = await studentToken(env);

  await revokePrevious(apiBase, ownToken, env.BOOKING_DELEGATION_ID);

  const request = {
    agentId: setting(env, "AGENT_ID"),
    scopes: AGENT_SCOPES,
    ...(env.AGENT_EXPIRES_IN_MINUTES && { expiresInMinutes: Number(env.AGENT_EXPIRES_IN_MINUTES) }),
    ...(capsFrom(env) && { caps: capsFrom(env) })
  };

  const response = await fetch(`${apiBase}/delegations`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${ownToken}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(request)
  }).catch((error) => fail(`Could not reach the booking API at ${apiBase}: ${error.message}`));

  const grant = await readJson(response);

  if (response.status !== 201) {
    fail(
      `The booking API refused the delegation (HTTP ${response.status}): ` +
        `${grant.detail || grant.title || "no detail"}`
    );
  }

  const updated = {
    ...env,
    BOOKING_ACCESS_TOKEN: grant.accessToken,
    BOOKING_DELEGATION_ID: grant.id
  };

  const content = Object.entries(updated)
    .map(([key, value]) => `${key}=${formatValue(value)}`)
    .join("\n");

  fs.writeFileSync(ENV_PATH, `${content}\n`);

  const { caps } = grant;
  console.log(`Granted delegation ${grant.id} to ${grant.actor}.`);
  console.log(`  Scopes:  ${grant.scopes.join(", ")}`);
  console.log(
    `  Caps:    ${caps.maxBookingsPerDay} booking(s) per day, ` +
      `${caps.earliestStartTime}-${caps.latestEndTime} WIB (UTC${caps.timeZone})`
  );
  console.log(`  Expires: ${grant.expiresAt}`);
  console.log("Wrote the delegated token to mcp/.env. Your own token was not saved.");
}

main().catch((error) => fail(error.message));
