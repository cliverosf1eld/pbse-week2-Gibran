# Badminton Booking MCP Server

A local, read-only Model Context Protocol (MCP) adapter for this repository's existing Badminton Court Booking API.

## What it does

The MCP server exposes four intent-shaped tools to an MCP host such as VS Code Copilot:

| Tool | Existing REST operation | Required API scope |
|---|---|---|
| `search_courts` | `GET /v1/courts` | `courts:read` |
| `get_court_details` | `GET /v1/courts/{courtId}` | `courts:read` |
| `list_visible_bookings` | `GET /v1/bookings` | `bookings:read` |
| `get_booking_details` | `GET /v1/bookings/{bookingId}` | `bookings:read` |

The MCP server is a thin adapter. It does not connect directly to PostgreSQL and does not copy booking or permission rules. The existing REST service remains responsible for authentication, authorization, object visibility, validation, and database access.

All four tools are read-only. The MCP server does not create, cancel, or retire bookings/courts.

`search_courts` applies its `query` and `availableOnly` filters in the adapter. When either is set, it reads up to 10 API pages and stops once it has at least `limit` matches, so a court on a later page is not reported as missing. If it returns a `nextCursor`, there are courts it did not search yet.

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

This runs the `test-cli` password grant against the local Keycloak and writes the new `BOOKING_ACCESS_TOKEN` into `mcp/.env`. The script rewrites the whole file, so comments in it are not kept.

Never commit `mcp/.env`. The repository's root `.gitignore` already ignores `.env` files and `node_modules/`.

## Token refresh

Local tokens live for 5 minutes. When a tool returns a 401, run `npm run token` in `mcp/` again and retry. The server re-reads `mcp/.env` on every tool call, so there is no need to restart VS Code or the MCP server.

The server reads `BOOKING_API_BASE_URL` and `BOOKING_ACCESS_TOKEN` from `mcp/.env` first, then from its process environment.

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

The seeded bookings (`bkg_ownedByA`, `bkg_ownedByB`) are owned by the literal strings `student-a` and `student-b`, which match the tokens the service tests mint. A real Keycloak token carries the user's UUID as `sub`, so those bookings are invisible to it. Sign in to the web app as `student-a` and book a court first, so `list_visible_bookings` has something to return.

## Example prompts

- "Find all active courts at UGM Sports Hall."
- "Which courts are active and available?"
- "Show me my confirmed bookings."
- "Show my bookings, then give me the details of the first one."

The model should call the MCP tools, read their results, and answer from the returned API data. It must not invent court or booking identifiers.

## Errors and retry guidance

Tool errors include `retryable` and `nextStep` fields:

- No token: copy `.env.example` to `.env`, fill in the test account, and run `npm run token`.
- `401`: run `npm run token` in `mcp/`, then retry once.
- `403`: obtain a token carrying the required read scope; repeating the same call with the same token will not help.
- `404`: verify the identifier. For bookings, the API intentionally hides whether a record is absent or owned by another caller.
- `400`/`422`: correct the request; do not repeat unchanged.
- `429`/`5xx`/network timeout: wait, check service availability, then retry once.

Diagnostics are written to stderr. Standard output is reserved for MCP protocol messages.

## Troubleshooting

**`npm run token` fails with `invalid_scope` for `bookings:read`.** The realm in the repository grants it, so the running Keycloak is probably on an older copy of the realm. `--import-realm` skips a realm that already exists in the `keycloak_data` volume, and the first realm export (18 September) had no `bookings:read` scope. Reset the volume so the current realm is imported. This deletes local Keycloak data only:

```bash
cd infra
docker compose -f docker-compose.auth.yml down -v
KC_ADMIN_PASSWORD=<any> docker compose -f docker-compose.auth.yml up
```

To confirm before resetting, open the Keycloak admin console and check Clients → `test-cli` → Client scopes for `bookings:read`.

## Security boundary

The MCP process reads a short-lived bearer token from the git-ignored `mcp/.env`. The token is not stored in the repository. The API verifies that token and enforces the same scope and object-visibility rules used by the web/mobile clients. The model cannot use tools that the MCP server does not register. This coursework version intentionally provides only read tools; consequential booking actions remain in the existing application.
