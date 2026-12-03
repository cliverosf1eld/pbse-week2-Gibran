# Badminton Court Booking — service

Implements the contract at [`../openapi.yaml`](../openapi.yaml). The contract is
the reference; this service follows it.

## Running it

```bash
cp .env.example .env        # then fill in the values
psql "$DATABASE_URL" -f db/schema.sql
psql "$DATABASE_URL" -f db/seed.sql
npm install
npm start
```

The service refuses to start if `DB_USER`, `DB_HOST`, `DB_NAME` or `DB_PORT` is
missing, and names the ones it could not find. `DB_PASSWORD` is not on that list
because an empty password is legitimate for a local trust-auth database.

`GET /health` returns `200` without touching the database, on purpose. A check
that queried Postgres would make one brief outage look like a total failure on
every instance at once, and the platform would restart all of them.

## Operations

| Operation | Served by | Remaining work |
|---|---|---|
| `GET /v1/courts` | service | — |
| `GET /v1/courts/{courtId}` | service | — |
| `POST /v1/bookings` | service | concurrent-overlap race not handled; see below |
| `POST /v1/courts/{courtId}/retirement` | **mock** | everything — no route exists yet |

`POST /v1/courts/{courtId}/retirement` has no handler. `store/` has no retirement
query and `courts` has no `retired_at` or `reason` column, so the `Retirement`
response in the contract cannot currently be produced by this service.

### Known gaps

- **Concurrent overlap on `POST /v1/bookings`.** The overlap check and the
  insert are two separate statements, so two simultaneous requests for the same
  slot can both pass the check. A unique index cannot express "overlapping
  range"; the fix is a `btree_gist` `EXCLUDE` constraint, which adds a Postgres
  extension dependency and has not been taken yet.
- **`idempotency_keys.created_at` is `TIMESTAMP`, not `TIMESTAMPTZ`.** The
  24-hour retention window compares it against `now()`. Correct as long as the
  database session timezone is stable, but not robust to a server in another
  zone.

## Failure catalogue

One function produces every failure response: `problem(res, status, slug, options)`
in [`src/problem.js`](src/problem.js). It owns the `application/problem+json`
media type, the `type` URI prefix, the title registry and the `instance`
identifier. The handler owns only the status, the slug and any extension members.

Every row below is documented in `openapi.yaml` on the operation that can
produce it.

| Cause in the handler | Status | `type` URI | Extension members |
|---|---:|---|---|
| Unknown query parameter | 400 | `…/problems/malformed-request` | `invalid-params` |
| Invalid `limit` value | 400 | `…/problems/malformed-request` | — |
| Invalid `status` filter value | 400 | `…/problems/malformed-request` | — |
| `courtId` fails its documented pattern | 400 | `…/problems/malformed-request` | — |
| `Idempotency-Key` missing or not a v4 UUID | 400 | `…/problems/malformed-request` | — |
| Request body is not valid JSON | 400 | `…/problems/malformed-request` | — |
| Body fails the `NewBooking` schema | 400 | `…/problems/malformed-request` | `invalid-params` |
| No route matches the request | 404 | `…/problems/not-found` | — |
| Court named by the URL does not exist | 404 | `…/problems/not-found` | — |
| `endTime` is not after `startTime` | 422 | `…/problems/validation-failed` | `invalid-params` |
| `courtId` in the body references no court | 422 | `…/problems/validation-failed` | `invalid-params` |
| Court is retired or unavailable | 409 | `…/problems/court-slot-unavailable` | `courtId`, `status` |
| Court already booked for an overlapping slot | 409 | `…/problems/court-slot-unavailable` | `courtId`, `conflictingBookingId` |
| Same idempotency key, different body | 409 | `…/problems/idempotency-key-reuse` | — |
| Delegated token: delegation revoked or expired | 401 | `…/problems/unauthenticated` | — (`detail` says why) |
| Delegated token: booking outside the delegation's caps | 403 | `…/problems/delegation-cap-exceeded` | `cap`, `limit` |
| Delegated token on a human-only operation | 403 | `…/problems/delegated-token-not-allowed` | — |
| Body fails the `NewDelegation` schema | 400 | `…/problems/malformed-request` | `invalid-params` |
| Delegating a scope the caller's own token lacks | 403 | `…/problems/insufficient-scope` | `requiredScopes` |
| Booking window ends before it starts | 422 | `…/problems/validation-failed` | `invalid-params` |
| Approving a confirmation that was rejected or expired | 409 | `…/problems/confirmation-not-pending` | `confirmationStatus` |
| Booking changed after the agent asked to cancel it | 412 | `…/problems/precondition-failed` | `currentVersion` |
| No `DELEGATION_SECRET` configured | 503 | `…/problems/delegation-unavailable` | — |
| Anything unplanned | 500 | `…/problems/internal-error` | — |

`…` stands for `https://api.example.com`. Every `type` is stable: the same cause
keeps the same URI across handlers and releases, and clients branch on `type`,
never on the wording of `title` or `detail`.

`500` is reserved for a genuine server failure. A `400`, `404`, `409` or `422`
condition never reaches it — each has its own branch in the handler. The global
handler in [`src/middleware/error.js`](src/middleware/error.js) logs the full
error with a `requestId` and returns a body containing no stack trace, no SQL,
no hostname and no connection string. The `instance` member in the response is
`urn:request:<id>`, and the same `<id>` appears in the log line, so a user's
report can be matched to the server's record of it.

### Why 400, 422 and 409 are different answers

| Status | The server's claim |
|---:|---|
| 400 | The request could not be read as the contract promised. |
| 422 | Every field is individually valid, but the request as a whole cannot be used. |
| 409 | The request is understood; the current state of the domain refuses it. |

`endTime` before `startTime` is a **422**, not a 400: both timestamps are
individually valid RFC 3339 values, so nothing about the request is unreadable —
it is the pair that cannot be used.

## Idempotency

`POST /v1/bookings` requires an `Idempotency-Key` header holding a version-4
UUID. Keys live in the `idempotency_keys` table, not in process memory: a retry
arrives exactly when something has already gone wrong, which is when the process
is most likely to have just restarted.

| Condition | Server action | Response |
|---|---|---|
| Header missing or malformed | Reject before doing any work | `400` |
| Key never seen before | Record key + body hash, do the work, store the response | `201` |
| Key seen, identical body | Do not reprocess; resend the stored response | `201`, same booking id |
| Key seen, different body | Reject — the key is being used for another purpose | `409 idempotency-key-reuse` |

The body hash is a SHA-256 over the canonicalised body, so key order in the
client's JSON does not change the comparison. Keys are retained 24 hours, as the
contract states; a key reused after that window is treated as new.

Verify it:

```bash
KEY=$(uuidgen)
for i in 1 2; do
  curl -s -o /tmp/r$i.json -w "%{http_code}\n" \
    -X POST "$BASE/v1/bookings" \
    -H "Idempotency-Key: $KEY" -H 'Content-Type: application/json' \
    -d '{"courtId":"crt_51Fa93cD","startTime":"2026-08-29T19:00:00+07:00","endTime":"2026-08-29T20:00:00+07:00"}'
done
diff /tmp/r1.json /tmp/r2.json && echo "identical responses"
```

Correct result: two `201`s, identical bodies, and exactly one new row in
`bookings`. Two rows means the key was never checked. A `409` on the second call
means the implementation is wrong — `409` is reserved for a *different* body
under the same key.

## Layout

| Directory | Responsibility |
|---|---|
| `src/routes/` | One file per resource. Binds method and path, then runs the five parts of the operation in order. |
| `src/schemas/` | Validation rules copied from `parameters` and `requestBody` in the contract. |
| `src/store/` | The only layer that runs SQL. |
| `src/representations/` | The only layer that decides which fields the caller sees. |
| `src/problem.js` | One failure shape for the whole API. |
| `src/middleware/error.js` | Catches what nobody planned for; details to the log, never to the body. |
| `src/store/transaction.js` | `withTransaction`: a change and its audit record commit together. |
| `src/auth/delegation*.js` | Delegated tokens, the caps, and the operations only a human may perform. |
| `db/schema.sql` | Every `CREATE TABLE`, runnable from an empty database. |

Column names are internal; response field names are the contract's. The
representation function connects the two — `bookings.created_at` exists in the
table and deliberately never appears in a response.

## Running the authorisation server

This service is a *resource server*. It never receives a password and never
issues a token; it only verifies the ones it is given.

```bash
cd infra
KC_ADMIN_PASSWORD=<choose one> docker compose -f docker-compose.auth.yml up
```

The realm in `infra/keycloak/` is imported on start: the scopes from the table
below, two public clients using Authorization Code + PKCE with no secret, one
confidential client for the scheduled job, refresh-token rotation with reuse
detection, and six test users.

| User | Password | Used by |
|---|---|---|
| `student-a`, `student-b` | `password` | a student reading or cancelling another student's booking |
| `admin-a`, `admin-b` | `password` | administrative access across owners |
| `staff-a`, `staff-b` | `password` | the remaining boundary |

Those passwords are development values for a realm that only ever runs on
`localhost`. They are committed because they are not secrets — a credential
that is committed is a credential that is published, so nothing that guards
anything real is ever written here. The confidential client's secret is *not*
in the realm file for that reason; it is generated on import and read from the
Keycloak console.

Then point the service at it:

```bash
OIDC_ISSUER=http://localhost:8080/realms/badminton-booking
OIDC_JWKS_URI=http://localhost:8080/realms/badminton-booking/protocol/openid-connect/certs
OIDC_AUDIENCE=badminton-api
```

`OIDC_AUDIENCE` is what stops a token issued for a different API in the same
realm from being accepted here.

## Tests

```bash
npm run test:authz       # authorisation: needs a throwaway Postgres in DATABASE_URL
npm run test:delegation  # agents: delegated tokens, caps, confirmation gate, audit log, revocation
npm run test:contract    # schemathesis against openapi.yaml; needs TOKEN and a running service
```

`tests/authz/` needs no authorisation server. It generates its own key pair
and serves the JWKS from a server inside the test process, so CI needs no
network and the suite cannot go flaky because a container was slow. The issuer
under test is `https://test.local/`, so a token minted by the suite is refused
by any real deployment.

`DATABASE_URL` must point at a database you are willing to have rows written
into and deleted from. The suite creates its own fixtures and removes them
afterwards, but it is not the place to point at anything shared.

## Object-level access checks

Every handler that names an object checks the relationship between the caller
and that object, after the scope check and before the representation. A row
here without a written ownership rule would be an unfixed defect.

| Operation | Object named | Ownership rule |
|---|---|---|
| `GET /v1/bookings/{bookingId}` | booking | the booking's own student, or a caller holding `bookings:fulfil` |
| `POST /v1/bookings/{bookingId}/cancellation` | booking | the booking's own student, or a caller holding `bookings:fulfil`; checked **before** the update |
| `GET /v1/bookings` | collection | constrained inside the query — `WHERE booked_by = $1`, or unconstrained for `bookings:fulfil` |
| `POST /v1/bookings` | none | creates an object; `booked_by` is taken from the token, never from the body |
| `GET /v1/courts`, `GET /v1/courts/{courtId}` | court | none — courts are shared reference data, readable by any caller holding `courts:read` |
| `POST /v1/courts/{courtId}/retirement` | court | **mock** — no handler exists yet; `courts:write` is the only gate when it is written |

The rules themselves live in one file,
[`src/auth/ownership.js`](src/auth/ownership.js), so they can be read without
reading the handlers and tested without HTTP.

### Why a refused object check is 404 and not 403

`GET /v1/bookings/{bookingId}` answers identically whether the booking does
not exist or exists and belongs to somebody else — same status, same `type`,
same `detail`, same body. Both go through one `notFound()` function in
[`src/routes/bookings.js`](src/routes/bookings.js) precisely so they cannot
drift apart.

Two different statuses would let anyone holding any valid token walk the
identifier space and learn which booking ids are real, even though every
single request was refused. Matching the status but varying the wording
leaks the same information through the body, which is why the check is a
`diff` of the two responses and not a comparison of two status codes:

```bash
diff <(curl -s -H "Authorization: Bearer $TOKEN_A" "$BASE/v1/bookings/$OWNED_BY_B") \
     <(curl -s -H "Authorization: Bearer $TOKEN_A" "$BASE/v1/bookings/bkg_doesNotExist") \
  && echo "both responses are identical"
```

This is separate from the `403` that `requireScope` returns. That refusal is
decided entirely by the contents of the caller's own token, without loading a
single row, so it cannot reveal whether any particular booking exists. The
two statuses answer two different questions and are consistent, not
contradictory:

| Condition | Layer | Status |
|---|:--:|---:|
| No token, or the token cannot be verified | 1 | `401` |
| Valid token, required scope absent | 2 | `403` |
| The object does not exist | 3 | `404` |
| The object exists but is not the caller's | 3 | `404` |

## Authentication Scopes

| Scope | Permits | Student | Admin | Job |
| :--- | :--- | :--- | :--- | :--- |
| `courts:read` | Browse badminton courts and availability | yes | yes | yes |
| `courts:write` | Create, update, or retire badminton courts | | yes | |
| `bookings:read` | Read bookings visible to the principal | yes | yes | yes |
| `bookings:write` | Create and cancel own bookings | yes | | |
| `bookings:fulfil` | Confirm, reject, or manage all bookings | | yes | yes |

## Agents acting for a student (Week 14)

Meeting 13 asks that an AI agent never hold the user's own credentials, and
that what it does be bounded, confirmed and recorded. This service does that
in four parts. [`docs/decisions/0005-delegasi-agen-dan-audit.md`](../docs/decisions/0005-delegasi-agen-dan-audit.md)
records why it is built this way.

**1. A delegated token with an `act` claim.** `POST /v1/delegations` is a token
exchange in the sense of RFC 8693: the student sends their own token and gets
back a narrower one for the agent, signed by this service with
`DELEGATION_SECRET`.

| Claim | Value |
|---|---|
| `sub` | the student, on whose behalf the agent acts |
| `act.sub` | `agent:<agentId>`, the agent that is acting |
| `scope` | a subset of the student's own scopes; never `courts:write` or `bookings:fulfil` |
| `dlg` | the delegation's id |
| `exp` | at most 24 hours ahead |

[`src/auth/verify.js`](src/auth/verify.js) accepts both kinds of token, choosing
the check by `iss`. Each check allows exactly one algorithm with its own key:
RS256 against Keycloak's JWKS, or HS256 with the delegation secret. A delegated
token can never be passed off as a Keycloak one, or the other way round.

**2. Caps the server enforces.** Each delegation stores a maximum number of
bookings per day and a booking window in WIB. `POST /v1/bookings` with a
delegated token locks the delegation row, counts what the agent made today,
checks the window, and refuses with `403 delegation-cap-exceeded` before any
booking is written. A student booking in person is not affected.

**3. A human-confirmation gate.** Cancelling cannot be undone. A delegated
token calling `POST /v1/bookings/{id}/cancellation` gets `202` and a pending
Confirmation instead, and the booking stays as it is. The student approves
it with their own token at `POST /v1/confirmations/{id}/approval`, and the
cancellation runs then. A delegated token is refused on approval, rejection,
granting and revocation (`403 delegated-token-not-allowed`), so an agent can
neither approve its own request nor widen its own authority.

**4. An append-only audit log and revocation.**

- **Written with the change.** Every change writes an `audit_log` row through
  the same transaction client ([`src/store/transaction.js`](src/store/transaction.js)),
  so the record and the change commit together or not at all. The changes
  covered are a booking made or cancelled, a court retired, a delegation
  granted or revoked, and a confirmation requested or decided. Refused agent
  attempts are recorded too.
- **Append-only.** `UPDATE`, `DELETE` and `TRUNCATE` on the table are revoked.
  They are also refused by triggers, which bind the table owner as well.
- **Revocation.** `POST /v1/delegations/{id}/revocation` withdraws access, and
  [`src/auth/authenticate.js`](src/auth/authenticate.js) reloads the delegation
  on every request a delegated token makes. The agent's next request after
  revocation is `401`.
- **Reading the trail.** `GET /v1/audit-events` gives the caller their own
  trail. An agent sees only what its own delegation did.

`DELEGATION_SECRET` must be set for delegations to be granted. Without it the
service runs as before and `POST /v1/delegations` answers `503`.
