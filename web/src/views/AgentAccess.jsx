// Week 14 — the human side of an AI agent acting for the student.
//
// The booking assistant (mcp/) acts under a delegation the student granted:
// its own token, with limited scopes and caps, never the student's. This page
// is where the student stays in charge of it:
//
//   - approve or reject what the agent asked to do that cannot be undone
//     (cancelling a booking waits here until the student decides);
//   - see which agents have access, and withdraw it;
//   - read the audit trail of everything done on their behalf.
//
// Every action here needs the student's own sign-in. The service refuses an
// agent's delegated token on all of them, so an agent cannot approve its own
// request or keep itself from being revoked.

import { useState } from "react";
import { Link } from "react-router-dom";

import {
  approveConfirmation,
  getBooking,
  listAuditEvents,
  listConfirmations,
  listDelegations,
  rejectConfirmation,
  revokeDelegation,
} from "../services/api";
import { useAuth } from "../auth/AuthContext";
import { useResource } from "../lib/useResource";
import { SkeletonList } from "../components/Skeleton";
import StaleNotice from "../components/StaleNotice";

const TITLE = "Agent access";

const ACTIONS = {
  "booking.create": "Booked a court",
  "booking.cancel": "Cancelled a booking",
  "court.retire": "Retired a court",
  "delegation.grant": "Gave an agent access",
  "delegation.revoke": "Withdrew an agent's access",
  "confirmation.request": "Asked for your approval",
  "confirmation.approve": "Approved a request",
  "confirmation.reject": "Rejected a request",
};

const CAPS_REFUSED = {
  maxBookingsPerDay: "over its daily booking limit",
  bookingWindow: "outside its permitted hours",
};

function formatWhen(value) {
  const date = new Date(value);

  if (Number.isNaN(date.getTime())) {
    return value ?? "—";
  }

  return new Intl.DateTimeFormat("en-GB", {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
}

function formatSlot(booking) {
  const start = new Date(booking.startTime);
  const end = new Date(booking.endTime);
  const day = new Intl.DateTimeFormat("en-GB", { dateStyle: "full" }).format(start);
  const time = new Intl.DateTimeFormat("en-GB", { timeStyle: "short" });

  return `${day}, ${time.format(start)} – ${time.format(end)}`;
}

function agentName(actor) {
  return actor ? actor.replace(/^agent:/, "") : "you";
}

// What went wrong with one action, in the student's terms.
function describeFailure(problem) {
  if (problem?.status === 409) {
    return "This request has already been decided, or it expired before you got to it. Nothing was changed.";
  }

  if (problem?.status === 412) {
    return "The booking changed after the agent asked. Nothing was cancelled; reject this request.";
  }

  return problem?.detail || problem?.message || "That did not work. Nothing was changed.";
}

function SectionFailure({ problem, retry, what }) {
  const { login } = useAuth();

  if (problem?.status === 401) {
    return (
      <>
        <p>Your session has expired. Please sign in again.</p>
        <button type="button" onClick={login}>Sign in</button>
      </>
    );
  }

  return (
    <>
      <p>We could not load {what} right now.</p>
      <button type="button" onClick={retry}>Retry</button>
    </>
  );
}

// The booking a request is about, so the student approves what they can see
// rather than an identifier.
function BookingSummary({ bookingId }) {
  const { state } = useResource(getBooking, bookingId);

  if (state.kind === "content") {
    return (
      <p>
        <strong>Booking:</strong>{" "}
        <Link to={`/bookings/${bookingId}`}>{formatSlot(state.data)}</Link>
        {state.data.status === "cancelled" && " (already cancelled)"}
      </p>
    );
  }

  return (
    <p>
      <strong>Booking:</strong> <Link to={`/bookings/${bookingId}`}>{bookingId}</Link>
    </p>
  );
}

// --- requests waiting for the student -------------------------------------

function PendingRequests({ onChange }) {
  const { state, retry, refresh } = useResource(
    () => listConfirmations("pending"),
    "pending",
    {
      collection: true,
      select: (body) => body?.items ?? [],
      // An agent may ask while this page is open.
      pollMs: 15_000,
    }
  );

  const [busy, setBusy] = useState(null);
  const [notice, setNotice] = useState(null);

  async function decide(confirmation, approve) {
    setBusy(confirmation.id);
    setNotice(null);

    try {
      if (approve) {
        await approveConfirmation(confirmation.id);
        setNotice("Approved. The booking is cancelled.");
      } else {
        await rejectConfirmation(confirmation.id);
        setNotice("Rejected. The booking stays as it is.");
      }
    } catch (problem) {
      setNotice(describeFailure(problem));
    } finally {
      setBusy(null);
      refresh();
      onChange();
    }
  }

  return (
    <section aria-labelledby="pending-heading">
      <h2 id="pending-heading">Waiting for your approval</h2>

      <p role="status" aria-live="polite">{notice}</p>

      {state.kind === "loading" && <SkeletonList rows={1} label="Loading requests" />}

      {state.kind === "error" && (
        <SectionFailure problem={state.problem} retry={retry} what="the agent's requests" />
      )}

      {state.kind === "empty" && <p>Nothing is waiting for you.</p>}

      {state.kind === "content" && (
        <>
          <StaleNotice state={state} noun="requests" />

          {state.data.map((confirmation) => (
            <article key={confirmation.id}>
              <h3>
                {agentName(confirmation.requestedBy)} asks to cancel a booking
              </h3>

              <BookingSummary bookingId={confirmation.target.id} />

              <p>
                <strong>Reason given:</strong> {confirmation.reason}
              </p>

              <p>
                Cancelling cannot be undone. If you do nothing, the request
                expires at {formatWhen(confirmation.expiresAt)}.
              </p>

              <button
                type="button"
                disabled={busy !== null}
                onClick={() => decide(confirmation, true)}
              >
                Approve cancellation
              </button>{" "}
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => decide(confirmation, false)}
              >
                Reject
              </button>
            </article>
          ))}
        </>
      )}
    </section>
  );
}

// --- agents that have access ----------------------------------------------

function Delegations({ onChange }) {
  const { state, retry, refresh } = useResource(listDelegations, "delegations", {
    collection: true,
    select: (body) => body?.items ?? [],
  });

  const [busy, setBusy] = useState(null);
  const [notice, setNotice] = useState(null);

  async function revoke(delegation) {
    setBusy(delegation.id);
    setNotice(null);

    try {
      await revokeDelegation(delegation.id);
      setNotice(
        `Access withdrawn. ${agentName(delegation.actor)} is refused from its next request.`
      );
    } catch (problem) {
      setNotice(describeFailure(problem));
    } finally {
      setBusy(null);
      refresh();
      onChange();
    }
  }

  return (
    <section aria-labelledby="delegations-heading">
      <h2 id="delegations-heading">Agents with access</h2>

      <p role="status" aria-live="polite">{notice}</p>

      {state.kind === "loading" && <SkeletonList rows={1} label="Loading agents" />}

      {state.kind === "error" && (
        <SectionFailure problem={state.problem} retry={retry} what="your agents" />
      )}

      {state.kind === "empty" && (
        <p>
          You have not given any agent access. To connect the booking
          assistant, run <code>npm run token</code> in the project's{" "}
          <code>mcp</code> folder.
        </p>
      )}

      {state.kind === "content" &&
        state.data.map((delegation) => (
          <article key={delegation.id}>
            <h3>
              {agentName(delegation.actor)} — {delegation.status}
            </h3>

            <p>
              <strong>May:</strong> {delegation.scopes.join(", ")}
            </p>

            <p>
              <strong>Limits:</strong> at most{" "}
              {delegation.caps.maxBookingsPerDay} booking(s) a day, between{" "}
              {delegation.caps.earliestStartTime} and{" "}
              {delegation.caps.latestEndTime} WIB. Cancelling always needs
              your approval.
            </p>

            <p>
              Granted {formatWhen(delegation.createdAt)}.{" "}
              {delegation.revokedAt
                ? `Withdrawn ${formatWhen(delegation.revokedAt)}.`
                : `Expires ${formatWhen(delegation.expiresAt)}.`}
            </p>

            {delegation.status === "active" && (
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => revoke(delegation)}
              >
                Withdraw access
              </button>
            )}
          </article>
        ))}
    </section>
  );
}

// --- the audit trail ---------------------------------------------------------

function Activity({ version }) {
  const { state, retry } = useResource(() => listAuditEvents(30), `activity-${version}`, {
    collection: true,
    select: (body) => body?.items ?? [],
  });

  return (
    <section aria-labelledby="activity-heading">
      <h2 id="activity-heading">Activity</h2>

      <p>
        Everything done on your behalf, newest first, from a log that cannot
        be edited. Attempts an agent made and was stopped from are included.
      </p>

      {state.kind === "loading" && <SkeletonList rows={3} label="Loading activity" />}

      {state.kind === "error" && (
        <SectionFailure problem={state.problem} retry={retry} what="your activity" />
      )}

      {state.kind === "empty" && <p>Nothing has happened yet.</p>}

      {state.kind === "content" && (
        <table>
          <thead>
            <tr>
              <th scope="col">When</th>
              <th scope="col">Who</th>
              <th scope="col">What</th>
              <th scope="col">Result</th>
            </tr>
          </thead>
          <tbody>
            {state.data.map((event) => (
              <tr key={event.id}>
                <td>{formatWhen(event.occurredAt)}</td>
                <td>{event.actor ? agentName(event.actor) : "You"}</td>
                <td>
                  {ACTIONS[event.action] ?? event.action}{" "}
                  <small>({event.target.id})</small>
                </td>
                <td>
                  {event.outcome === "refused"
                    ? `Refused: ${CAPS_REFUSED[event.details?.cap] ?? "not allowed"}`
                    : "Done"}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

export default function AgentAccess() {
  const { authenticated, login } = useAuth();

  // Bumped after an approval, a rejection or a revocation, so the activity
  // list re-reads and shows what just happened.
  const [version, setVersion] = useState(0);
  const changed = () => setVersion((v) => v + 1);

  if (!authenticated) {
    return (
      <main>
        <h1>{TITLE}</h1>

        <p>Sign in to see and manage the AI agents acting for you.</p>

        <button type="button" onClick={login}>Sign in</button>
      </main>
    );
  }

  return (
    <main>
      <h1>{TITLE}</h1>

      <p>
        An AI agent books courts for you with its own limited access, never
        your sign-in. You decide what it may do, approve anything it cannot
        undo, and can withdraw its access at any time.
      </p>

      <PendingRequests onChange={changed} />
      <Delegations onChange={changed} />
      <Activity version={version} />
    </main>
  );
}
