# Badminton Booking: MCP server and A2A agent

This folder lets AI agents use the Badminton Court Booking API on a student's
behalf. It holds three things:

- **`server.mjs`**: an MCP server, so an AI host can search, book and cancel
  courts.
- **`a2a-server.mjs`**: an A2A agent, so other AI agents can do the same over
  the Agent2Agent protocol.
- **`get-token.mjs`** (`npm run token`): grants the agent a delegated token.

Both agents act under a **delegated token**, never the student's own. The API
enforces what that token may do, makes cancellations wait for the student's
approval, records everything in an append-only audit log, and stops the agent
on its next request once the student withdraws its access. The student
manages all of this on the web app's **Agent access** page.

## What it does

The MCP server exposes nine intent-shaped tools:

| Tool | Existing REST operation | Kind |
|---|---|---|
| `search_courts` | `GET /v1/courts` | Read-only |
| `get_court_details` | `GET /v1/courts/{courtId}` | Read-only |
| `list_visible_bookings` | `GET /v1/bookings` | Read-only |
| `get_booking_details` | `GET /v1/bookings/{bookingId}` | Read-only |
| `book_court` | `POST /v1/bookings` | Creates a booking; idempotent per `idempotencyKey`; capped by the delegation |
| `cancel_booking` | `GET`, then `POST /v1/bookings/{bookingId}/cancellation` with `If-Match` | Asks to cancel; waits for the student's approval |
| `get_confirmation` | `GET /v1/confirmations/{confirmationId}` | Read-only |
| `get_agent_permissions` | `GET /v1/delegations/{delegationId}` | Read-only: the agent's own scopes, caps and expiry |
| `list_agent_activity` | `GET /v1/audit-events` | Read-only: what the agent has done and been refused |

Both servers are thin adapters. They reach the service only over HTTP with a
bearer token. They do not connect to PostgreSQL, and they do not copy booking
or permission rules. The REST service decides authentication, scopes, caps,
ownership, validation and the confirmation gate. The servers check argument
formats only (ID patterns, RFC 3339 times, UUID v4 keys), so a malformed call
fails before it reaches the API. The HTTP client and the error mapping they
share are in [`lib/booking-api.mjs`](lib/booking-api.mjs).

There is no tool to retire a court or to approve anything. An agent can only
*ask* to cancel, and the student decides.

### `search_courts`

`search_courts` applies its `query` and `availableOnly` filters in the adapter, because the API has no text search. When either is set, it reads up to 10 API pages and stops once it has at least `limit` matches, so a court on a later page is not reported as missing. If it returns a `nextCursor`, there are courts it did not search yet.

### `book_court`

`book_court` wraps `POST /v1/bookings`. Its description covers the checklist from the Meeting 13 slides:

- **Preconditions:** the user has confirmed the court, date and times; the `courtId` came from `search_courts`.
- **Limits:** the delegation's caps (bookings per day, a booking window in WIB) are enforced by the server. A booking outside them is `delegation-cap-exceeded`.
- **Side effects:** a confirmed booking under the user's own account. The API takes the owner from the token, and the audit log records the agent as the actor.
- **Units:** `startTime` and `endTime` are RFC 3339 with an offset, for example `2026-12-10T19:00:00+07:00`.
- **Reversibility:** it can be cancelled later with `cancel_booking`, which the user approves.
- **Retries:** the model generates one UUID v4 `idempotencyKey` per booking and reuses it for every retry. The API then returns the original booking instead of creating a second one.

### `cancel_booking`

`cancel_booking` reads the booking for its ETag, then asks to cancel it with `If-Match`.

- **With a delegated token:** the API answers `202` and a pending confirmation, and nothing is cancelled. The tool tells the model to have the user approve it on the Agent access page, and `get_confirmation` reports the outcome: `pending`, `approved`, `rejected` or `expired` (after 15 minutes).
- **Asking again:** returns the same pending request.
- **Annotations:** `readOnlyHint: false`, `destructiveHint: true`, `idempotentHint: true`.

## Requirements

- Node.js 20.12 or newer (the servers use `util.parseEnv`)
- The Badminton Booking API running locally at `http://localhost:3000`, with `DELEGATION_SECRET` set in `service/.env`
- The local Keycloak from `infra/` running on `http://localhost:8080`
- VS Code with an MCP-compatible agent host (or another MCP host)

## Install and grant the agent access

From the repository root:

```bash
cd mcp
npm ci
cp .env.example .env
```

Edit `mcp/.env` and fill in a local test account (see the root README for the list):

```dotenv
KEYCLOAK_USERNAME=student-a
KEYCLOAK_PASSWORD=password
```

Then grant the agent its delegated token:

```bash
npm run token
```

This does four things:

1. Signs the student in with the local Keycloak (`test-cli` password grant). The student's own token stays in memory.
2. Revokes the delegation the agent held before, if `BOOKING_DELEGATION_ID` names one.
3. Exchanges the student's token at `POST /v1/delegations` for a delegated token. In it, `sub` is the student, `act.sub` is `agent:badminton-mcp`, and the scopes are `courts:read`, `bookings:read` and `bookings:write`. The caps default to 2 bookings a day between 08:00 and 22:00 WIB, for 8 hours.
4. Writes only `BOOKING_ACCESS_TOKEN` (the delegated token) and `BOOKING_DELEGATION_ID` into `mcp/.env`.

The caps and lifetime can be changed with the optional `AGENT_*` settings in `.env.example`. The script rewrites the whole file, so comments in it are not kept.

Never commit `mcp/.env`. The repository's root `.gitignore` already ignores `.env` files and `node_modules/`.

The server re-reads `mcp/.env` on every tool call, so a new grant takes effect without restarting VS Code or the MCP server. `BOOKING_ENV_FILE` points both servers at a different file; the tests use this.

The password grant and the demo password are for local coursework testing only. Do not use them in a production environment, and do not paste tokens into chat, README files, screenshots, or GitHub.

## Configure the MCP host

### VS Code Copilot

The repository includes a root `.mcp.json` for the native Copilot MCP configuration. It starts `node mcp/server.mjs` and holds no token or environment values. Open the repository root as the workspace, open Copilot Chat in Agent mode, and make sure the `badminton-booking` MCP server is enabled.

The older `.vscode/mcp.json` editor-managed format is separate and should not be mixed with this configuration.

### Claude Code

Claude Code reads the same root `.mcp.json` when started from the repository root. If the server shows as failed to connect, check that `npm ci` has been run in `mcp/`.

### MCP Inspector

```bash
npx @modelcontextprotocol/inspector node mcp/server.mjs
```

## The A2A agent

```bash
npm run a2a    # http://localhost:4100 (A2A_PORT to change it)
```

It speaks A2A 1.0 over JSON-RPC:

| Endpoint | What it is |
|---|---|
| `GET /.well-known/agent-card.json` | The Agent Card: name, `supportedInterfaces` (`JSONRPC`, protocol `1.0`), skills, and the `delegatedBearer` security scheme |
| `POST /a2a`, method `SendMessage` | Starts a task and returns `{"task": …}` |
| `POST /a2a`, method `GetTask` | Returns a task's current state |

The A2A 0.3 method names `message/send` and `tasks/get` are accepted too. Each request is a message whose data part names a skill:

| Skill | Input | Task ends in |
|---|---|---|
| `search-courts` | `query`, `availableOnly`, `limit` | `TASK_STATE_COMPLETED`, courts as an artifact |
| `book-court` | `courtId`, `startTime`, `endTime`, optional `idempotencyKey` | `COMPLETED` with the booking, or `REJECTED` outside the caps |
| `list-bookings` | optional `status` | `COMPLETED` |
| `cancel-booking` | `bookingId`, `reason` | `TASK_STATE_INPUT_REQUIRED` until the student decides, then `COMPLETED` or `REJECTED` |

- **Credentials.** The A2A agent holds no credential of its own. The caller must send a **delegated** token as its Bearer token. A token without an `act` claim, such as a user's own, is refused, and a missing token is HTTP `401`. The token is forwarded to the API unchanged, so the delegation's scopes, caps, gate, audit log and revocation all apply. A revoked delegation leaves the task in `TASK_STATE_AUTH_REQUIRED`.
- **Duplicate messages.** Without an explicit `idempotencyKey`, `book-court` derives one from the delegation and the message's `messageId`. A message delivered twice therefore books once.
- **Tasks.** Tasks live in memory, scoped to the delegation that created them. A different delegation gets `-32001` Task not found.

## Before the demo

The seeded bookings (`bkg_ownedByA`, `bkg_ownedByB`) are owned by the literal strings `student-a` and `student-b`, which match the tokens the service tests mint. A real Keycloak token carries the user's UUID as `sub`, so those bookings are invisible to it. Let the assistant book a court first.

Keep the web app's **Agent access** page open, signed in as the same student, to approve cancellations.

## Example prompts

- "Find all active courts at UGM Sports Hall."
- "What are you allowed to do for me?"
- "Book an available court at UGM Sports Hall for tomorrow from 19:00 to 20:00."
- "Show me my confirmed bookings."
- "Cancel that booking, I have an exam."
- "Did I approve the cancellation yet?"
- "What have you done for me today?"

The model should call the MCP tools, read their results, and answer from the returned API data. It must not invent court or booking identifiers. Before calling `book_court` or `cancel_booking`, it should repeat what it is about to do and wait for a yes.

## Errors and retry guidance

Every failed tool call returns this shape (slide 55 of the Meeting 13 slides):

```json
{
  "error": "delegation-cap-exceeded",
  "message": "This agent may make at most 2 booking(s) per day (WIB) and has already made 2 today. …",
  "retryable": false,
  "retryAfter": null,
  "suggestion": "The user's delegation does not allow this, so retrying will not help. … Call get_agent_permissions to see all the limits.",
  "httpStatus": 403,
  "cap": "maxBookingsPerDay",
  "limit": 2
}
```

- `error` is a stable code: the slug from the API's problem `type`, or one of the adapter's own codes.
- `message` is the API's `detail`.
- `retryAfter` is in seconds and is set when the API sends `Retry-After`.
- `suggestion` names the tool or action to try next.
- Any `requiredScopes`, `invalidParams`, `conflictingBookingId`, `cap`, `limit` or `confirmationStatus` from the API is passed through.

| `error` | When | `retryable` | Suggestion |
|---|---|---|---|
| `missing-token` | No token in `mcp/.env` | false | Run `npm run token` |
| `unauthenticated` | 401: token expired, or the student revoked the delegation | false | Run `npm run token` / tell the user access was withdrawn |
| `delegation-cap-exceeded` | 403: outside the delegation's caps | false | Tell the user the limit; `get_agent_permissions` |
| `delegated-token-not-allowed` | 403: only the user in person may do this | false | Tell the user |
| `insufficient-scope` | 403 | false | A delegation with that scope is needed |
| `not-found` | 404 | false | Call `search_courts` or `list_visible_bookings` for a real ID. For bookings, the API hides whether a record is absent or someone else's |
| `court-slot-unavailable` | 409 from `book_court` | false | Call `search_courts`, or ask for another time |
| `idempotency-key-reuse` | 409: key reused with different details | false | Same details for a retry; new key for a new booking |
| `confirmation-not-pending` | 409 | false | Call `get_confirmation` |
| `precondition-failed` | 412: the booking changed while cancelling | true | Call `cancel_booking` again |
| `malformed-request` / `validation-failed` | 400 / 422 | false | Fix the fields in `invalidParams` |
| `rate-limited` | 429 | true | Wait `retryAfter` seconds, retry once |
| `server-error` (or the API's slug) | 5xx | true | Retry once; for `book_court`, with the same key |
| `api-unreachable` / `api-timeout` | Network failure | true | Check the API; for `book_court`, retry with the same key |
| `not-delegated` | `get_agent_permissions` with a non-delegated token | false | Run `npm run token` |

Diagnostics are written to stderr. Standard output is reserved for MCP protocol messages.

## Tests

```bash
npm test
```

42 tests, against a fake API on a random port and a fake Keycloak. They need no Keycloak, Postgres or running service.

- **[`test/server.test.mjs`](test/server.test.mjs)** starts `server.mjs` over stdio, as a host would. It covers the tool list and annotations, multi-page search, booking and its retries, the caps error, the cancellation gate and `get_confirmation`, the agent's permissions and activity, every error code, a refreshed token taking effect without a restart, and a stdout that carries nothing but JSON-RPC.
- **[`test/get-token.test.mjs`](test/get-token.test.mjs)** runs `npm run token`. It checks that the student's own token is never written down, that the previous delegation is revoked, and that a failed sign-in leaves `.env` untouched.
- **[`test/a2a.test.mjs`](test/a2a.test.mjs)** covers the Agent Card, `SendMessage` and `GetTask`, the task states (completed, input-required, rejected, auth-required), duplicate messages booking once, JSON-RPC errors, and that a user's own token is refused.

CI runs them from `.github/workflows/mcp.yml`. The service's own tests for delegations, caps, the gate, revocation and the audit log are in `service/tests/delegation/`.

## Troubleshooting

**`npm run token` fails with `invalid_scope` for `bookings:read`.** The realm in the repository grants it, so the running Keycloak is probably on an older copy of the realm. `--import-realm` skips a realm that already exists in the `keycloak_data` volume, and the first realm export (18 September) had no `bookings:read` scope. Reset the volume so the current realm is imported. This deletes local Keycloak data only:

```bash
cd infra
docker compose -f docker-compose.auth.yml down -v
KC_ADMIN_PASSWORD=<any> docker compose -f docker-compose.auth.yml up
```

To confirm before resetting, open the Keycloak admin console and check Clients → `test-cli` → Client scopes for `bookings:read`.

**`npm run token` says the API answered 503.** `DELEGATION_SECRET` is not set in `service/.env`. Set it (32 characters or more) and restart the API.

## Security boundary

The agents hold a delegated token from the git-ignored `mcp/.env`, never the student's own. The API verifies that token on every request:

- **Signature, expiry and revocation:** the delegation row is reloaded on every request.
- **Scopes:** the token's scopes, which can never include administrative ones.
- **Caps:** the delegation's caps on every booking.
- **Visibility:** the same object-visibility rules as the web and mobile clients.

Cancelling waits for the student's approval, given in person. Everything the agents do, including what they are refused, is written to an append-only audit log in the same transaction as the change, and the student can read it on the Agent access page.
