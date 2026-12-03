-- IF NOT EXISTS on every statement in this file, so it can be run against an
-- empty database to build the schema and against a deployed one to bring it
-- up to date. Without it `npm run db:setup` — the command docs/deployment.md
-- tells you to run — fails on the second run.
CREATE TABLE IF NOT EXISTS courts (
    id VARCHAR(50) PRIMARY KEY,
    name VARCHAR(100) NOT NULL,
    location VARCHAR(150) NOT NULL,
    court_type VARCHAR(20) NOT NULL,
    is_available BOOLEAN NOT NULL,
    status VARCHAR(20) NOT NULL,

    -- Retirement is terminal: a court leaves 'active' once and never
    -- returns. The reason and the moment are kept because the contract
    -- returns them as a record of their own.
    retired_at TIMESTAMPTZ,
    retire_reason TEXT
);

-- Written by POST /v1/courts/{courtId}/retirement. Added separately as well
-- as in the CREATE TABLE above, for the same reason as the booking columns
-- below: deployed databases already have this table.
ALTER TABLE courts ADD COLUMN IF NOT EXISTS retired_at TIMESTAMPTZ;
ALTER TABLE courts ADD COLUMN IF NOT EXISTS retire_reason TEXT;

-- Columns derived from the Booking schema in openapi.yaml, plus created_at
-- and the three columns authorisation needs.
CREATE TABLE IF NOT EXISTS bookings (
    id VARCHAR(50) PRIMARY KEY,
    court_id VARCHAR(50) NOT NULL REFERENCES courts(id),
    start_time TIMESTAMPTZ NOT NULL,
    end_time TIMESTAMPTZ NOT NULL,
    status VARCHAR(20) NOT NULL CHECK (status IN ('confirmed', 'cancelled')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),

    -- The `sub` claim of the token that created this booking. This is the
    -- column every object-level check in src/auth/ownership.js reads: without
    -- it a booking belongs to nobody, and any authenticated caller holding
    -- bookings:read could read every row by changing the id in the URL.
    booked_by VARCHAR(255),

    -- Written by POST /v1/bookings/{bookingId}/cancellation.
    cancelled_at TIMESTAMPTZ,
    cancel_reason TEXT,

    CHECK (end_time > start_time)
);

-- Session 4 added the three columns above to a table that already existed in
-- deployed databases, so they are also applied separately. Together with the
-- CREATE TABLE IF NOT EXISTS above, this file both builds the schema from
-- empty and brings an existing database up to date.
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS booked_by VARCHAR(255);
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS cancel_reason TEXT;

-- Supports the overlap lookup.
CREATE INDEX IF NOT EXISTS bookings_court_id_start_time_idx
    ON bookings (court_id, start_time);

-- Supports the owner-constrained listing in GET /v1/bookings. The sort key is
-- part of the index because the constraint and the pagination are one query:
-- filtering after the query would make a page of 20 yield fewer than 20
-- visible rows.
CREATE INDEX IF NOT EXISTS bookings_booked_by_id_idx
    ON bookings (booked_by, id);

-- Keys live here rather than in process memory, so they survive a restart.
CREATE TABLE IF NOT EXISTS idempotency_keys (
    key VARCHAR(255) PRIMARY KEY,
    body_hash VARCHAR(255) NOT NULL,
    response_status INTEGER NOT NULL,
    response_body TEXT NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- ---------------------------------------------------------------------
-- Week 14: an AI agent acting for a student (Meeting 13, steps 5-8).
-- docs/decisions/0005-delegasi-agen-dan-audit.md explains the design.
-- ---------------------------------------------------------------------

-- A student's grant to one agent. POST /v1/delegations creates a row and
-- returns a token signed by this service that names both parties: `sub` is
-- the student and `act.sub` is the agent. Every request carrying such a
-- token reloads its row, so revoking it takes effect on the next request.
CREATE TABLE IF NOT EXISTS delegations (
    id VARCHAR(50) PRIMARY KEY,
    subject VARCHAR(255) NOT NULL,
    agent_id VARCHAR(64) NOT NULL,

    -- Never wider than the student's own token at the moment of granting,
    -- and never an administrative scope.
    scopes TEXT[] NOT NULL,

    -- Server-side caps, enforced on every booking the agent makes. Times
    -- are minutes after midnight in WIB (UTC+07:00), the sports hall's zone.
    max_bookings_per_day INTEGER NOT NULL
        CHECK (max_bookings_per_day BETWEEN 0 AND 20),
    earliest_start_minute INTEGER NOT NULL
        CHECK (earliest_start_minute BETWEEN 0 AND 1439),
    latest_end_minute INTEGER NOT NULL
        CHECK (latest_end_minute BETWEEN 1 AND 1440),

    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at TIMESTAMPTZ NOT NULL,
    revoked_at TIMESTAMPTZ,

    CHECK (latest_end_minute > earliest_start_minute)
);

CREATE INDEX IF NOT EXISTS delegations_subject_created_idx
    ON delegations (subject, created_at DESC);

-- Which delegation, if any, made a booking. Null for a booking the student
-- made themselves. The per-day cap counts rows by this column.
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS delegation_id VARCHAR(50)
    REFERENCES delegations(id);

CREATE INDEX IF NOT EXISTS bookings_delegation_created_idx
    ON bookings (delegation_id, created_at);

-- The human-confirmation gate. An agent asking for an irreversible action
-- (cancelling a booking) gets one of these instead of the action. Nothing
-- happens until the student approves it with their own sign-in.
CREATE TABLE IF NOT EXISTS confirmations (
    id VARCHAR(50) PRIMARY KEY,
    subject VARCHAR(255) NOT NULL,
    delegation_id VARCHAR(50) NOT NULL REFERENCES delegations(id),
    action VARCHAR(50) NOT NULL CHECK (action IN ('booking.cancel')),
    target_id VARCHAR(50) NOT NULL,
    reason TEXT NOT NULL,

    -- The ETag of the booking the agent saw. Approval re-checks it, so the
    -- student approves the version the agent asked about and no other.
    target_etag VARCHAR(100) NOT NULL,

    -- 'expired' is not stored: a pending row past expires_at reads as
    -- expired, so no job has to sweep the table for the rule to hold.
    status VARCHAR(20) NOT NULL
        CHECK (status IN ('pending', 'approved', 'rejected')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at TIMESTAMPTZ NOT NULL,
    decided_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS confirmations_subject_created_idx
    ON confirmations (subject, created_at DESC);

-- Append-only record of every consequential change, written in the SAME
-- transaction as the change it describes: if the change commits, so does its
-- record, and if either fails, neither exists.
CREATE TABLE IF NOT EXISTS audit_log (
    id BIGSERIAL PRIMARY KEY,
    occurred_at TIMESTAMPTZ NOT NULL DEFAULT now(),

    -- On whose behalf: the token's `sub`.
    subject VARCHAR(255) NOT NULL,
    -- Who acted, when it was not the subject in person: `agent:<id>`.
    actor VARCHAR(255),
    delegation_id VARCHAR(50),

    action VARCHAR(50) NOT NULL,
    target_type VARCHAR(30) NOT NULL,
    target_id VARCHAR(50) NOT NULL,
    outcome VARCHAR(20) NOT NULL CHECK (outcome IN ('succeeded', 'refused')),
    request_id VARCHAR(100),
    details JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS audit_log_subject_id_idx
    ON audit_log (subject, id DESC);

-- Two locks on the same door. REVOKE removes the privilege, but the service
-- connects as the table's owner, and an owner can grant it back to itself.
-- The triggers refuse the statement whoever runs it, the owner included; only
-- a superuser who disables triggers can get past them, and doing so is
-- itself a visible, deliberate act.
CREATE OR REPLACE FUNCTION audit_log_is_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'audit_log is append-only: % is not permitted', TG_OP
        USING ERRCODE = 'insufficient_privilege';
END;
$$;

DROP TRIGGER IF EXISTS audit_log_no_update_or_delete ON audit_log;
CREATE TRIGGER audit_log_no_update_or_delete
    BEFORE UPDATE OR DELETE ON audit_log
    FOR EACH ROW EXECUTE FUNCTION audit_log_is_append_only();

DROP TRIGGER IF EXISTS audit_log_no_truncate ON audit_log;
CREATE TRIGGER audit_log_no_truncate
    BEFORE TRUNCATE ON audit_log
    FOR EACH STATEMENT EXECUTE FUNCTION audit_log_is_append_only();

REVOKE UPDATE, DELETE, TRUNCATE ON audit_log FROM PUBLIC;
REVOKE UPDATE, DELETE, TRUNCATE ON audit_log FROM CURRENT_USER;
