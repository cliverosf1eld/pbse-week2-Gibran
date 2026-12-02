# Badminton Booking MCP Server

A local Model Context Protocol (MCP) adapter for this repository's existing Badminton Court Booking API. It lets an AI assistant search courts, read the student's bookings and book a court.

## What it does

The MCP server exposes five intent-shaped tools to an MCP host such as VS Code Copilot or Claude Code:

| Tool | Existing REST operation | Required API scope | Kind |
|---|---|---|---|
| `search_courts` | `GET /v1/courts` | `courts:read` | Read-only |
| `get_court_details` | `GET /v1/courts/{courtId}` | `courts:read` | Read-only |
| `list_visible_bookings` | `GET /v1/bookings` | `bookings:read` | Read-only |
| `get_booking_details` | `GET /v1/bookings/{bookingId}` | `bookings:read` | Read-only |
| `book_court` | `POST /v1/bookings` | `bookings:write` | Creates a booking; idempotent per `idempotencyKey` |

The MCP server is a thin adapter. It does not connect directly to PostgreSQL and does not copy booking or permission rules. The existing REST service remains responsible for authentication, authorization, object visibility, validation, and database access. The server checks argument formats only (ID patterns, RFC 3339 times, UUID v4 keys), so a malformed call fails before it reaches the API.

There is no cancel or retire tool. The assistant can create a booking but cannot cancel one; that stays in the web app.

### `search_courts`

`search_courts` applies its `query` and `availableOnly` filters in the adapter, because the API has no text search. When either is set, it reads up to 10 API pages and stops once it has at least `limit` matches, so a court on a later page is not reported as missing. If it returns a `nextCursor`, there are courts it did not search yet.

### `book_court`

`book_court` wraps `POST /v1/bookings`. Its description covers the checklist from the Meeting 13 slides:

- **Preconditions:** the user has confirmed the court, date and times; the `courtId` came from `search_courts`; the token carries `bookings:write`.
- **Side effects:** a confirmed booking is created under the user's own account. The API takes the owner from the token.
- **Units:** `startTime` and `endTime` are RFC 3339 with an offset, for example `2026-12-10T19:00:00+07:00`.
- **Reversibility:** the booking can be cancelled in the web app.
- **Retries:** the model generates one UUID v4 `idempotencyKey` per booking and reuses it for every retry. The API then returns the original booking instead of creating a second one.

The tool's MCP annotations are `readOnlyHint: false`, `destructiveHint: false` and `idempotentHint: true`.

## Requirements

- Node.js 20.12 or newer (the server uses `util.parseEnv`)
- The Badminton Booking API running locally at `http://localhost:3000`, or another API URL that accepts the same Keycloak token
- The local Keycloak from `infra/` running on `http://localhost:8080`
- VS Code with an MCP-compatible agent host (or another MCP host)

## Install

From the repository root:

```bash
cd mcp
npm ci
cp .env.example .env
```

Edit `mcp/.env` and fill in a local test account (see the root README for the list):

```dotenv
BOOKING_API_BASE_URL=http://localhost:3000/v1
BOOKING_ACCESS_TOKEN=
KEYCLOAK_USERNAME=student-a
KEYCLOAK_PASSWORD=password
```

Then fetch a token:

```bash
npm run token
```

This runs the `test-cli` password grant against the local Keycloak, asking for `bookings:read` and `bookings:write` (`courts:read` is a default scope on that client). It writes the new `BOOKING_ACCESS_TOKEN` into `mcp/.env`. The script rewrites the whole file, so comments in it are not kept.

Never commit `mcp/.env`. The repository's root `.gitignore` already ignores `.env` files and `node_modules/`.

## Token refresh

Local tokens live for 5 minutes. When a tool returns `unauthenticated`, run `npm run token` in `mcp/` again and retry. The server re-reads `mcp/.env` on every tool call, so there is no need to restart VS Code or the MCP server.

The server reads `BOOKING_API_BASE_URL` and `BOOKING_ACCESS_TOKEN` from `mcp/.env` first, then from its process environment. `BOOKING_ENV_FILE` points it at a different file; the tests use this.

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

## Before the demo

The seeded bookings (`bkg_ownedByA`, `bkg_ownedByB`) are owned by the literal strings `student-a` and `student-b`, which match the tokens the service tests mint. A real Keycloak token carries the user's UUID as `sub`, so those bookings are invisible to it. Either book a court with `book_court` during the demo, or sign in to the web app as `student-a` and book one first.

## Example prompts

- "Find all active courts at UGM Sports Hall."
- "Which courts are active and available?"
- "Book an available court at UGM Sports Hall for tomorrow from 19:00 to 20:00."
- "Show me my confirmed bookings."
- "Show my bookings, then give me the details of the first one."

The model should call the MCP tools, read their results, and answer from the returned API data. It must not invent court or booking identifiers. Before calling `book_court`, it should repeat the court and time back to the user and wait for a yes.

## Errors and retry guidance

Every failed tool call returns this shape (slide 55 of the Meeting 13 slides):

```json
{
  "error": "insufficient-scope",
  "message": "This operation requires the bookings:write scope",
  "retryable": false,
  "retryAfter": null,
  "suggestion": "The token lacks bookings:write, so retrying with the same token will not help. Ask the user to run `npm run token` in mcp/ (it requests bookings:read and bookings:write), then retry once.",
  "httpStatus": 403,
  "requiredScopes": ["bookings:write"]
}
```

- `error` is a stable code: the slug from the API's problem `type`, or one of the adapter's own codes.
- `message` is the API's `detail`.
- `retryAfter` is in seconds and is set when the API sends `Retry-After`.
- `suggestion` names the tool or action to try next.
- Any `requiredScopes`, `invalidParams` or `conflictingBookingId` from the API are passed through.

| `error` | When | `retryable` | Suggestion |
|---|---|---|---|
| `missing-token` | No token in `mcp/.env` | false | Run `npm run token` |
| `unauthenticated` | 401: token expired or from another realm | false | Run `npm run token`, retry once |
| `insufficient-scope` | 403 | false | Get a token with the scope; the same token will not help |
| `not-found` | 404 | false | Call `search_courts` or `list_visible_bookings` for a real ID. For bookings, the API hides whether a record is absent or someone else's |
| `court-slot-unavailable` | 409 from `book_court` | false | Call `search_courts`, or ask for another time |
| `idempotency-key-reuse` | 409: key reused with different details | false | Same details for a retry; new key for a new booking |
| `malformed-request` / `validation-failed` | 400 / 422 | false | Fix the fields in `invalidParams` |
| `rate-limited` | 429 | true | Wait `retryAfter` seconds, retry once |
| `server-error` (or the API's slug) | 5xx | true | Retry once; for `book_court`, with the same key |
| `api-unreachable` / `api-timeout` | Network failure | true | Check the API; for `book_court`, retry with the same key |

Diagnostics are written to stderr. Standard output is reserved for MCP protocol messages.

## Tests

```bash
npm test
```

[`test/server.test.mjs`](test/server.test.mjs) starts `server.mjs` over stdio as a host would, against a fake API on a random port. It needs no Keycloak, Postgres or running service. It covers:

- `tools/list` and the tool annotations
- multi-page search
- booking, including a retry on the same key and key reuse
- every error code above
- picking up a refreshed token without a restart
- a stdout that carries nothing but JSON-RPC

CI runs it from `.github/workflows/mcp.yml`.

## Troubleshooting

**`npm run token` fails with `invalid_scope` for `bookings:read`.** The realm in the repository grants it, so the running Keycloak is probably on an older copy of the realm. `--import-realm` skips a realm that already exists in the `keycloak_data` volume, and the first realm export (18 September) had no `bookings:read` scope. Reset the volume so the current realm is imported. This deletes local Keycloak data only:

```bash
cd infra
docker compose -f docker-compose.auth.yml down -v
KC_ADMIN_PASSWORD=<any> docker compose -f docker-compose.auth.yml up
```

To confirm before resetting, open the Keycloak admin console and check Clients → `test-cli` → Client scopes for `bookings:read`.

## Security boundary

The MCP process reads a short-lived bearer token from the git-ignored `mcp/.env`. The token is not stored in the repository. The API verifies that token and enforces the same scope and object-visibility rules used by the web/mobile clients. The model cannot use tools that the MCP server does not register: it can create a booking, but it cannot cancel bookings or retire courts.

This version uses the student's own token. It does not use a delegated token, server-side caps, a confirmation gate enforced by the server, or an audit log. Those are steps 5–9 of the Meeting 13 agent design and are not built.
