# Week 14 — AI booking assistant over MCP

## Objective

Add one AI-powered workflow to the Badminton Court Booking System using the Model Context Protocol (MCP). A student asks an AI assistant, in natural language, to find a court, book it, or cancel it. The assistant uses the existing booking API through a local MCP server, and other AI agents can use the same skills through an A2A agent.

Both act under a delegation the student granted, never with the student's own credentials, and within limits the API enforces. This covers the full agent design of Meeting 13, steps 1–9.

## Workflow

1. **Grant.** The student runs `npm run token`. Their own token is exchanged at `POST /v1/delegations` for a delegated token for the agent. The delegated token has `sub` = the student, `act.sub` = `agent:badminton-mcp`, limited scopes and caps. Only that token is stored.
2. **Discover.** The student asks the AI host for something. The host reads the MCP tool descriptions and chooses a tool.
3. **Call.** The MCP server sends an HTTP request to the existing `/v1` API with the delegated token.
4. **Enforce.** The API checks the token, the delegation (is it still active?), the scope, the delegation's caps, and object ownership.
5. **Return.** The MCP server returns the result, or a structured error that says whether a retry can help and what to do next.
6. **Gate.** For an irreversible action (cancelling), the API answers `202` with a pending confirmation instead. The student approves or rejects it on the web app's Agent access page, with their own sign-in, and only then does the cancellation happen.
7. **Audit.** Every change is recorded, with the agent as actor, in an append-only audit log in the same transaction as the change. The student can withdraw the agent's access at any time; its next request is refused.

## MCP tools

| Tool | Description | Existing API operation |
|---|---|---|
| `search_courts` | Searches courts by status, text and availability | `GET /v1/courts` |
| `get_court_details` | Retrieves one court using its exact ID | `GET /v1/courts/{courtId}` |
| `list_visible_bookings` | Lists the student's bookings | `GET /v1/bookings` |
| `get_booking_details` | Retrieves one visible booking | `GET /v1/bookings/{bookingId}` |
| `book_court` | Books a court; idempotent per key; capped by the delegation | `POST /v1/bookings` |
| `cancel_booking` | Asks to cancel; waits for the student's approval | `GET` + `POST /v1/bookings/{bookingId}/cancellation` |
| `get_confirmation` | Whether the student approved a request | `GET /v1/confirmations/{confirmationId}` |
| `get_agent_permissions` | The agent's own scopes, caps and expiry | `GET /v1/delegations/{delegationId}` |
| `list_agent_activity` | The agent's audit trail, including refusals | `GET /v1/audit-events` |

### `search_courts` paging

`search_courts` uses the API's existing `status`, `limit`, and `cursor` parameters. The API has no text search, so the optional text and availability filters are applied in the adapter. A filter applied to one page alone would report "no courts found" whenever the matches were on a later page. So when a filter is set, the tool follows `nextCursor` itself until it has at least `limit` matches, with a cap of 10 pages per call. It always stops on a page boundary, so the `nextCursor` it returns never skips or repeats a court. If that cursor is present, the result says the search is incomplete, and the host is told to continue before telling the user that nothing matched.

### Write tool descriptions

`book_court` and `cancel_booking` follow the tool-description checklist from slide 3.

| | `book_court` | `cancel_booking` |
|---|---|---|
| What it does | Creates one confirmed booking via `POST /v1/bookings` | Asks to cancel one booking |
| Preconditions | The user has confirmed the court, date and times; `courtId` comes from `search_courts` | The user asked to cancel this booking; `bookingId` comes from `list_visible_bookings` |
| Limits | The delegation's caps, enforced by the server | Always needs the user's approval |
| Side effects | A booking under the user's account, audited with the agent as actor | None until the user approves; then the booking is cancelled |
| Units | RFC 3339 with an offset; WIB (`+07:00`) for local times | — |
| Reversibility | Can be cancelled later | Final once approved |
| Retries | One UUID v4 `idempotencyKey` per booking, reused on every retry | Safe: asking again returns the same pending request |

Annotations: the read tools are `readOnlyHint: true`. `book_court` is `destructiveHint: false, idempotentHint: true`. `cancel_booking` is `destructiveHint: true, idempotentHint: true`.

## A2A agent

`mcp/a2a-server.mjs` (`npm run a2a`, port 4100) offers the same skills to other AI agents over A2A 1.0 JSON-RPC:

- **Agent Card:** at `/.well-known/agent-card.json`, with `supportedInterfaces` (`JSONRPC`, `1.0`), four skills and a bearer security scheme.
- **`SendMessage`:** returns `{"task": …}`. The task has a `TASK_STATE_*` status, the result as an artifact, and its history.
- **`GetTask`:** returns the task's current state. The 0.3 names `message/send` and `tasks/get` are accepted too.

Skills:

- **`search-courts`** finds courts.
- **`book-court`** books a slot. A message delivered twice books once, because the idempotency key is derived from the delegation and the `messageId`.
- **`list-bookings`** lists the student's bookings.
- **`cancel-booking`** asks to cancel. Its task waits in `TASK_STATE_INPUT_REQUIRED` until the student approves (then `COMPLETED`) or rejects (`REJECTED`).

A booking outside the caps ends `REJECTED`, and a revoked delegation leaves the task in `TASK_STATE_AUTH_REQUIRED`.

The A2A agent holds no credential. The calling agent must present a delegated token, and a user's own token is refused. That token is forwarded to the API, so every rule below applies to it unchanged.

## Architecture

- **Hosts:** VS Code Copilot Agent, Claude Code, or another MCP host (through `.mcp.json`); other AI agents (through A2A).
- **MCP server:** `mcp/server.mjs`, using the MCP TypeScript SDK v2 (`@modelcontextprotocol/server`) over stdio.
- **A2A agent:** `mcp/a2a-server.mjs`, a plain Node HTTP server.
- **Shared client:** `mcp/lib/booking-api.mjs`: HTTP, the slide-55 error mapping, and the court search.
- **Service:** the existing Express API under `service/`. It is the source of truth for permissions, delegations, caps, the confirmation gate and the audit log.
- **Database:** PostgreSQL, accessed only by the service: the `delegations`, `confirmations` and append-only `audit_log` tables.
- **Web app:** the **Agent access** page (`web/src/views/AgentAccess.jsx`), where the student approves requests, withdraws access and reads the audit trail.

The MCP server and the A2A agent are adapters. They do not connect to PostgreSQL and do not reimplement business or authorization rules.

## Authentication and safety

- **Delegated token (step 5).** `POST /v1/delegations` exchanges the student's own Keycloak token for an HS256 token signed by the service. It carries `sub` (the student), `act.sub` (the agent), `scope` (a subset of the student's, never `courts:write` or `bookings:fulfil`), `dlg` (the delegation) and `exp`. `npm run token` stores only this token. An agent's token is refused when it tries to grant or revoke delegations, or to approve or reject requests.
- **Caps (step 6).** These are a maximum number of bookings per day and a booking window in WIB, stored on the delegation. `POST /v1/bookings` checks them inside its transaction, with the delegation row locked, and refuses with `403 delegation-cap-exceeded`.
- **Confirmation gate (step 7).** A cancellation by an agent answers `202` with a pending confirmation. The student approves it with their own token, and approval re-checks ownership and the booking's ETag. Unanswered requests expire after 15 minutes.
- **Audit log (step 8).** Every change and its `audit_log` row are written in one transaction. `UPDATE`, `DELETE` and `TRUNCATE` on the table are revoked and also blocked by triggers. Refused agent attempts are logged too.
- **Revocation (step 8).** Every request with a delegated token reloads the delegation, so a revoked or expired one is refused with `401` on the agent's very next request.

The design is recorded in [`decisions/0005-delegasi-agen-dan-audit.md`](decisions/0005-delegasi-agen-dan-audit.md), and the operations in `openapi.yaml` (version 1.3.0, tag `Agents`).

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

`error` is the slug from the API's RFC 9457 problem `type`, so it is stable and matches `service/src/problem.js`. Failures that happen before the API answers get the adapter's own codes, such as `missing-token`, `api-unreachable` and `api-timeout`. Suggestions name a real tool where one helps. The full table is in [`../mcp/README.md`](../mcp/README.md#errors-and-retry-guidance).

## Tests

| Suite | What it covers |
|---|---|
| `service/tests/delegation/` (40 tests, in CI) | The token exchange and its `act` claim; no escalation (admin scopes, unheld scopes, an agent granting or approving); forged tokens; both caps; the gate (202, approval, rejection, expiry, an agent unable to approve); revocation on the next request; a transactional audit log; edits to the log refused |
| `mcp/test/server.test.mjs` (26 tests, in CI) | The MCP server over stdio: tools and annotations, paging, booking and retries, the caps error, the cancellation gate, permissions and activity, every error code, a token refreshed without a restart |
| `mcp/test/get-token.test.mjs` (3 tests, in CI) | `npm run token` never writes the student's own token, and it revokes the previous delegation |
| `mcp/test/a2a.test.mjs` (13 tests, in CI) | The Agent Card, `SendMessage` and `GetTask`, every task state, duplicate messages booking once, JSON-RPC errors, a user's own token refused |
| `tests/contract/` (Schemathesis, in CI) | Every operation in `openapi.yaml`, the new ones included, against the running service |

Beyond the CI suites, the MCP server, `npm run token` and the A2A agent were also run end to end against the real service and a throwaway database. That run covered the token exchange, booking within and outside the caps, a cancellation approved by the student, an A2A cancellation rejected by the student, and revocation stopping both agents. A real Keycloak was not available for that run: a stand-in handed out a token signed by the service's test key.

## Setup

See [`../mcp/README.md`](../mcp/README.md) for installation, the token exchange, VS Code setup, the A2A agent, example prompts, and troubleshooting. The root README has the steps for running the whole application.

## Example demonstration

Prompt: "Find an available court at UGM Sports Hall for tomorrow 19:00–20:00 and book it."

Expected flow:

- The host calls `search_courts` with `query` and `availableOnly: true`.
- The host shows the court and time and asks the student to confirm.
- The host calls `book_court` with that `courtId`, the two times and a new `idempotencyKey`.
- Asked to cancel, the host calls `cancel_booking`. It tells the student to approve the request on the Agent access page, then checks it with `get_confirmation`.
- Asked "what have you done for me?", the host calls `list_agent_activity`.

## Coverage of the Meeting 13 agent design

| Steps | Element | Status |
|---|---|---|
| 1–4 | MCP server over the existing API, with intent-shaped tools | Built: `mcp/server.mjs`, nine tools |
| 1–4 | Tool descriptions covering preconditions, side effects, units, reversibility and retries (slide 3) | Built: `book_court` and `cancel_booking` |
| 1–4 | Structured, retry-aware errors (slide 55) | Built: `error`, `message`, `retryable`, `retryAfter`, `suggestion` |
| 5–8 | A delegated token with an `act` claim, instead of the user's own token | Built: `POST /v1/delegations`; `npm run token` stores only the delegated token |
| 5–8 | Server-side caps on what the agent may do | Built: bookings per day and a WIB booking window |
| 5–8 | A human-confirmation gate for irreversible actions | Built: agent cancellations wait for the student's approval |
| 5–8 | An append-only audit log, and a revocation check on every request | Built: `audit_log` (same transaction; REVOKE and triggers); delegation reloaded on every request |
| 9 | An A2A agent (Agent Card, `SendMessage` returning a task) | Built: `mcp/a2a-server.mjs` |

What is not built: rate limiting in the API. The adapters handle `429`, but that is tested only against a fake API.
