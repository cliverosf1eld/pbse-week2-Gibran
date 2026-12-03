# 0005. An Agent Acts Under a Delegation, Not as the Student

Status: accepted
Date: 2026-12-02
Builds on: 0003 (three-layer authorisation), 0004 (roles decide issuance).

## Context

Week 14 added an MCP server so an AI assistant can search courts and book them
for a student. Its first version sent the student's own Keycloak token to the
API. That worked, and it is exactly what the Meeting 13 rubric (slide 116)
marks as a fail: an agent holding the user's own credential is
indistinguishable from the user, cannot be limited separately, cannot be
switched off without signing the user out, and leaves no record of which
actions were the agent's.

Meeting 13's steps 5–8 name what is missing:

- a delegated token that says an agent is acting, and for whom;
- caps the server enforces, whatever the agent's own instructions say;
- a human confirmation before anything irreversible;
- an append-only audit log, and revocation checked on every request.

## Decision

### 1. This service issues the delegated token

`POST /v1/delegations` is a token exchange in the RFC 8693 sense. The student
presents their own Keycloak token and receives a JWT for the agent:

- **`sub`** is the student;
- **`act.sub`** is `agent:<agentId>`;
- **`scope`** is a subset of the student's own scopes, never `courts:write` or
  `bookings:fulfil`;
- **`dlg`** names the delegation row;
- **`exp`** is at most 24 hours ahead.

The service signs it with HS256 and `DELEGATION_SECRET`.

`verify.js` reads the unverified `iss` only to choose which check to run.
Each check then verifies with its own key and exactly one algorithm: RS256
with Keycloak's JWKS, or HS256 with the delegation secret. A forged `iss`
therefore buys nothing.

### 2. The delegation row is the source of truth

The token is signed, but the row decides. `authenticate.js` reloads the
delegation on every request a delegated token makes, and refuses with `401`
once it is revoked or expired. Revocation therefore applies on the agent's
next request, not when the token runs out.

### 3. Caps are columns, checked in the booking transaction

The caps are a maximum number of bookings per WIB day and a booking window in
WIB. `POST /v1/bookings` locks the delegation row with `SELECT … FOR UPDATE`
before counting. Two concurrent requests from one agent are therefore counted
one after the other, and a burst cannot exceed the cap. A student booking in
person is never capped.

### 4. Cancellation goes through a confirmation

A booking can be cancelled later, so creating one is capped but not gated.
Cancelling cannot be undone: there is no un-cancel, and the slot may be taken
at once. A delegated token asking to cancel therefore gets `202` and a
pending Confirmation. The Confirmation stores the ETag of the version the
agent saw.

The student approves with their own token, and the cancellation and its
audit records run in one transaction. Approval rechecks ownership and the
ETag. A delegated token is refused on approval, rejection, granting and
revocation, so an agent can neither approve its own request nor widen its own
authority.

### 5. The audit log is written in the change's transaction

`withTransaction` hands one client to the handler's work. The change and its
`audit_log` row are written through it, so they commit together or not at
all. The table is append-only in two ways:

- `UPDATE`, `DELETE` and `TRUNCATE` are revoked;
- triggers refuse those statements for every role, including the table
  owner. The owner is the role the service connects as, and an owner can
  grant a revoked privilege back to itself.

## Why not Keycloak's token exchange

Keycloak 26 supports RFC 8693, so it was the obvious first choice. It was set
aside for four reasons:

- **The `act` claim.** Keycloak's standard token exchange does not issue it.
  Adding it needs a custom protocol mapper, which this realm export does not
  have and the course has not covered.
- **The caps.** They are per delegation and change per grant. Keycloak would
  hold none of them, so the service would still need its own table, and with
  it its own revocation check.
- **Testing.** Exchange needs a confidential client and realm changes,
  neither of which CI's local test key can exercise. The service's
  own token is tested end to end in `tests/delegation/` with no Keycloak at
  all.
- **Scope of the change.** The service already owns the rules being enforced.
  Issuing the token where the rules live keeps the change in one place.

The cost is a second signing key to manage. It is one secret in the
deployment's settings, like `DATABASE_URL`. Without it the service still runs,
and only `POST /v1/delegations` answers `503`.

## Consequences

- **The agent never holds the student's token.** `npm run token` in `mcp/`
  exchanges the student's token and stores only the delegated one
  (`mcp/get-token.mjs`). The A2A agent (`mcp/a2a-server.mjs`) goes further:
  it refuses any token without an `act` claim.
- **Delegated tokens can live for hours.** The 5-minute Keycloak lifetime no
  longer interrupts a demo.
- **A database read per agent request.** This is the price of immediate
  revocation, and it is a primary-key lookup.
- **One new response on cancellation.** `POST /v1/bookings/{id}/cancellation`
  can now answer `202`, but only to a delegated token. Existing clients, which
  hold students' own tokens, see no change.
- **The audit log grows without bound.** Retention is a later decision.
  Removing rows would mean dropping the triggers in a migration, which is
  deliberately a visible act.
