# Week 14 — AI booking assistant over MCP

## Objective

Add one AI-powered workflow to the Badminton Court Booking System using the Model Context Protocol (MCP). A student asks an AI host, in natural language, to find a court, check their bookings, or book a court. The host calls the existing booking API through a local MCP server.

## Workflow

1. The student asks the AI host to find courts, review their bookings, or book a court.
2. The host reads the MCP tool descriptions and chooses an appropriate tool.
3. The MCP server sends an HTTP request to the existing `/v1` API using the student's bearer token.
4. The API verifies the token, checks the required scope and applies the current ownership/visibility and booking rules.
5. The MCP server returns the API result to the host. On failure it returns a structured error that says whether a retry can help and what to do next.
6. The host answers the student from the returned data only.

For a booking, the host first finds a bookable court with `search_courts`, then repeats the court and time back to the student and waits for confirmation. Only then does it call `book_court` with a fresh `idempotencyKey`. If the slot is taken, the error points it back to `search_courts`. If the network fails, it retries with the same key, and the API returns the original booking instead of creating a second one.

## MCP tools

| Tool | Description | Existing API operation | Scope |
|---|---|---|---|
| `search_courts` | Searches courts by status, text and availability | `GET /v1/courts` | `courts:read` |
| `get_court_details` | Retrieves one court using its exact ID | `GET /v1/courts/{courtId}` | `courts:read` |
| `list_visible_bookings` | Lists bookings visible to the authenticated caller | `GET /v1/bookings` | `bookings:read` |
| `get_booking_details` | Retrieves one visible booking | `GET /v1/bookings/{bookingId}` | `bookings:read` |
| `book_court` | Books a court for the caller; idempotent per key | `POST /v1/bookings` | `bookings:write` |

### `search_courts` paging

`search_courts` uses the API's existing `status`, `limit`, and `cursor` parameters. The API has no text search, so the optional text and availability filters are applied in the adapter. A filter applied to one page alone would report "no courts found" whenever the matches were on a later page. So when a filter is set, the tool follows `nextCursor` itself until it has at least `limit` matches, with a cap of 10 pages per call. It always stops on a page boundary, so the `nextCursor` it returns never skips or repeats a court. If that cursor is present, the result says the search is incomplete, and the host is told to continue before telling the user that nothing matched.

### `book_court` description

The description follows the tool-description checklist from slide 3:

- **What it does:** creates one confirmed booking via `POST /v1/bookings`.
- **Preconditions:** the user has explicitly confirmed the court, date and times; `courtId` comes from `search_courts`; the court is active and available; the token carries `bookings:write`.
- **Side effects:** reserves the slot under the user's own account. The API takes the owner from the token's `sub`, never from an argument.
- **Units:** RFC 3339 date-times with an offset; WIB (`+07:00`) for local times at UGM.
- **Reversibility:** cancellable in the web app; there is no cancel tool.
- **Retry semantics:** one UUID v4 `idempotencyKey` per booking, reused unchanged on every retry. It is sent as the API's `Idempotency-Key` header.

Annotations: the read tools are `readOnlyHint: true`. `book_court` is `readOnlyHint: false`, `destructiveHint: false` and `idempotentHint: true`.

## Architecture

- **Host:** VS Code Copilot Agent, Claude Code, or another MCP-compatible host. The root `.mcp.json` registers the server.
- **MCP client:** the MCP client managed by the host.
- **MCP server:** `mcp/server.mjs`, using the MCP TypeScript SDK v2 (`@modelcontextprotocol/server`) over stdio.
- **Service:** the existing Express API under `service/`; it remains the source of truth for permissions and data.
- **Database:** the existing PostgreSQL database, accessed only by the service.

The MCP server is an adapter. It does not connect directly to PostgreSQL and does not reimplement business or authorization rules. It validates argument formats only, using the patterns from `openapi.yaml`.

## Authentication and safety

The MCP process reads a short-lived Keycloak access token from the git-ignored `mcp/.env`, falling back to its process environment. `npm run token` fetches one with the `test-cli` password grant, asking for `bookings:read` and `bookings:write`. The server re-reads the file on every call, so `npm run token` can replace an expired token in the middle of a demo without restarting the host. The token is not stored in the repository.

The service continues to enforce `courts:read`, `bookings:read` and `bookings:write`, plus the caller's booking visibility. There is no `ownerId` input to any tool.

The agent can create a booking but cannot cancel bookings or retire courts, because no tool for those is registered.

## Errors

Every failed call returns the four fields slide 55 asks for, plus `retryAfter`:

```json
{
  "error": "court-slot-unavailable",
  "message": "That court is already booked for an overlapping time slot",
  "retryable": false,
  "retryAfter": null,
  "suggestion": "Do not retry this booking. Call search_courts with availableOnly=true to offer the user another court, or ask the user for a different time. A new booking needs a new idempotencyKey.",
  "httpStatus": 409
}
```

`error` is the slug from the API's RFC 9457 problem `type`, so it is stable and matches `service/src/problem.js`. Failures that happen before the API answers get the adapter's own codes: `missing-token`, `api-unreachable` and `api-timeout`. Suggestions name a real tool where one helps; for example, a 404 from `get_court_details` points to `search_courts`. The full table is in [`../mcp/README.md`](../mcp/README.md#errors-and-retry-guidance).

## Tests

`cd mcp && npm test` runs 18 tests (`mcp/test/server.test.mjs`). Each starts the server as a child process over stdio, as a host does, against a fake API on a random port. They cover:

- `tools/list` and the annotations
- multi-page search
- booking, including a retry with the same key and key reuse
- every error code
- picking up a refreshed token without a restart
- a stdout that carries only JSON-RPC

CI runs them from `.github/workflows/mcp.yml`.

## Setup

See [`../mcp/README.md`](../mcp/README.md) for installation, token configuration, VS Code setup, example prompts, and troubleshooting. The root README has the steps for running the whole application.

## Example demonstration

Prompt: "Find an available court at UGM Sports Hall for tomorrow 19:00–20:00 and book it."

Expected flow:

- The host calls `search_courts` with `query` and `availableOnly: true`.
- The host shows the court and time and asks the student to confirm.
- The host calls `book_court` with that `courtId`, the two times and a new `idempotencyKey`.
- The host calls `list_visible_bookings` to show the new booking.
- If `book_court` returns `court-slot-unavailable`, the host goes back to `search_courts` instead of retrying.

## Coverage of the Meeting 13 agent design

| Steps | Element | Status |
|---|---|---|
| 1–4 | MCP server over the existing API, with intent-shaped tools | Built: `mcp/server.mjs`, five tools |
| 1–4 | Tool descriptions covering preconditions, side effects, units, reversibility and retries (slide 3) | Built: `book_court` description and annotations |
| 1–4 | Structured, retry-aware errors (slide 55) | Built: `error`, `message`, `retryable`, `retryAfter`, `suggestion` |
| 5–8 | A delegated token with an `act` claim, instead of the user's own token | Not built: the agent uses the student's own token |
| 5–8 | Server-side caps on what the agent may do | Not built |
| 5–8 | A human-confirmation gate for irreversible actions | Not built in the server: confirmation is an instruction in the tool description |
| 5–8 | An append-only audit log and a revocation check | Not built |
| 9 | An A2A agent (`agent-card.json`, `SendMessage`) | Not built |

The API also has no rate limiting yet, so the adapter's `429` handling (`rate-limited`, `retryAfter`) is tested only against the fake API.
