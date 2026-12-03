// The booking API client shared by the MCP server (server.mjs) and the A2A
// agent (a2a-server.mjs).
//
// Both are adapters: they reach the service only over HTTP with a bearer
// token, and every permission and booking rule stays in the API. What lives
// here is transport, plus translating the API's RFC 9457 problems into the
// error shape the Meeting 13 slides ask for (slide 55): a stable code, a
// message, whether a retry can help, and what to do next.

const REQUEST_TIMEOUT_MS = 12_000;

// search_courts reads at most this many API pages per call when it filters.
export const MAX_FILTER_PAGES = 10;

export const TOKEN_FIX =
  "Ask the user to run `npm run token` in the mcp/ folder, which grants this agent a fresh delegated token, then retry this call once.";

export class ToolError extends Error {
  constructor({
    code,
    message,
    status = null,
    retryable = false,
    retryAfter = null,
    suggestion,
    details = {}
  }) {
    super(message);
    this.name = "ToolError";
    this.code = code;
    this.status = status;
    this.retryable = retryable;
    this.retryAfter = retryAfter;
    this.suggestion = suggestion;
    this.details = details;
  }

  // The slide-55 shape, as a plain object.
  toJSON() {
    return {
      error: this.code,
      message: this.message,
      retryable: this.retryable,
      retryAfter: this.retryAfter,
      suggestion: this.suggestion,
      ...(this.status !== null ? { httpStatus: this.status } : {}),
      ...this.details
    };
  }
}

// The claims of a JWT, read WITHOUT verifying it. Used only to know which
// delegation a token says it belongs to, for display and for scoping in-memory
// state. Whether the token is genuine is the API's decision on every call.
export function claimsOf(token) {
  try {
    const payload = String(token).split(".")[1];
    return JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) || {};
  } catch {
    return {};
  }
}

function makeUrl(apiBaseUrl, path, query = {}) {
  const url = new URL(`${apiBaseUrl}/${path.replace(/^\/+/, "")}`);

  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null && value !== "") {
      url.searchParams.set(key, String(value));
    }
  }

  return url;
}

// The API's RFC 9457 problem documents name the error in `type`, for example
// https://api.example.com/problems/insufficient-scope -> "insufficient-scope".
export function problemCode(problem, status) {
  const slug =
    typeof problem?.type === "string"
      ? problem.type.split("/").filter(Boolean).pop()
      : null;

  if (slug && slug !== "about:blank") return slug;
  if (status === 429) return "rate-limited";
  if (status >= 500) return "server-error";
  return `http-${status}`;
}

// Retry-After is either a number of seconds or an HTTP date. Always seconds here.
export function parseRetryAfter(header) {
  if (!header) return null;
  if (/^\d+$/.test(header.trim())) return Number(header.trim());

  const at = Date.parse(header);
  return Number.isNaN(at) ? null : Math.max(0, Math.ceil((at - Date.now()) / 1000));
}

export function errorFromResponse(response, problem) {
  const status = response.status;
  const code = problemCode(problem, status);
  const message = problem?.detail || problem?.title || `The API answered HTTP ${status}.`;

  const details = {};
  for (const key of ["requiredScopes", "conflictingBookingId", "cap", "limit", "confirmationStatus"]) {
    if (problem?.[key] !== undefined) details[key] = problem[key];
  }
  if (Array.isArray(problem?.["invalid-params"])) details.invalidParams = problem["invalid-params"];

  let retryable = false;
  let retryAfter = null;
  let suggestion = "Do not repeat the same call unchanged. Tell the user what the API said.";

  if (status === 401) {
    suggestion = /delegation/i.test(message)
      ? "The user has revoked this agent's access, or it has expired. Do not retry. Tell the user; if they want the agent to continue, they run `npm run token` in mcp/ to grant a new delegation."
      : TOKEN_FIX;
  } else if (code === "delegation-cap-exceeded") {
    suggestion =
      "The user's delegation does not allow this, so retrying will not help. Tell the user which limit applies (see cap and limit), and that they can do it themselves in the web app or grant a delegation with a wider limit. Call get_agent_permissions to see all the limits.";
  } else if (code === "delegated-token-not-allowed") {
    suggestion =
      "Only the user can do this, signed in to the web app. Tell them so; do not retry.";
  } else if (status === 403) {
    const scopes = details.requiredScopes?.join(", ") || "the required scope";
    suggestion = `This agent's token lacks ${scopes}, so retrying with the same token will not help. Tell the user; they can grant a delegation that includes it by running \`npm run token\` in mcp/.`;
  } else if (status === 404) {
    suggestion =
      "Use an identifier copied exactly from search_courts or list_visible_bookings. Do not guess another ID.";
  } else if (code === "court-slot-unavailable") {
    suggestion =
      "Do not retry this booking. Call search_courts with availableOnly=true to offer the user another court, or ask the user for a different time. A new booking needs a new idempotencyKey.";
  } else if (code === "idempotency-key-reuse") {
    suggestion =
      "This idempotencyKey was already used for a different booking. For a retry of the same booking, send exactly the same courtId, startTime and endTime. For a new booking, generate a new UUID v4 key.";
  } else if (code === "confirmation-not-pending") {
    suggestion =
      "That request was already decided or has expired. Call get_confirmation to see what happened.";
  } else if (status === 412) {
    retryable = true;
    suggestion =
      "The booking changed after it was read. Read it again (cancel_booking does this itself), then retry once.";
  } else if (status === 400 || status === 422) {
    suggestion = details.invalidParams
      ? "Correct the arguments named in invalidParams and call again. If the courtId is wrong, call search_courts to get a valid one."
      : "Correct the arguments and call again. Do not repeat the same request unchanged.";
  } else if (status === 429) {
    retryable = true;
    retryAfter = parseRetryAfter(response.headers.get("Retry-After"));
    suggestion =
      retryAfter !== null
        ? `The API rate limit was reached. Wait ${retryAfter} seconds, then retry the same call once.`
        : "The API rate limit was reached. Wait before retrying the same call once. Do not retry in a tight loop.";
  } else if (status >= 500) {
    retryable = true;
    retryAfter = parseRetryAfter(response.headers.get("Retry-After"));
    suggestion =
      "The API reported a temporary failure. Wait briefly, then retry the same call once. If it fails again, tell the user instead of looping.";
  }

  return new ToolError({ code, message, status, retryable, retryAfter, suggestion, details });
}

// One HTTP call to the booking API with `accessToken`. Returns the parsed
// body, or with `withResponse` { status, headers, body }, for callers that
// need a header such as ETag. Any non-2xx answer is thrown as a ToolError.
export async function apiRequest(
  { apiBaseUrl, accessToken },
  method,
  path,
  { query, body, headers = {}, withResponse = false } = {}
) {
  if (!accessToken) {
    throw new ToolError({
      code: "missing-token",
      message: "BOOKING_ACCESS_TOKEN is not set in mcp/.env.",
      suggestion:
        "Ask the user to copy mcp/.env.example to mcp/.env, fill in KEYCLOAK_USERNAME and KEYCLOAK_PASSWORD, and run `npm run token` in mcp/. Then retry this call once. The server re-reads mcp/.env on every call, so the MCP host does not need a restart."
    });
  }

  let response;
  try {
    response = await fetch(makeUrl(apiBaseUrl, path, query), {
      method,
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${accessToken}`,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...headers
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });
  } catch (error) {
    const timedOut = error?.name === "TimeoutError" || error?.name === "AbortError";
    throw new ToolError({
      code: timedOut ? "api-timeout" : "api-unreachable",
      message: timedOut
        ? `The booking API did not respond within ${REQUEST_TIMEOUT_MS / 1000} seconds.`
        : `Could not reach the booking API: ${error?.message || "network error"}`,
      retryable: true,
      suggestion:
        "Check that the API is running and that BOOKING_API_BASE_URL in mcp/.env points to its /v1 base URL, then retry this call once."
    });
  }

  const payload = await response.json().catch(() => null);

  if (!response.ok) {
    throw errorFromResponse(response, payload);
  }

  return withResponse
    ? { status: response.status, headers: response.headers, body: payload }
    : payload;
}

// Court search with the adapter's own text and availability filters. The API
// has no text search, so a filter applied to one page would report "nothing
// found" whenever the matches were on a later page. With a filter set, this
// keeps reading whole pages until it has at least `limit` matches, up to
// MAX_FILTER_PAGES; stopping on a page boundary means the nextCursor it
// returns never skips or repeats a court.
export async function searchCourts(config, { query, status, availableOnly = false, limit = 20, cursor } = {}) {
  const normalizedQuery = query?.toLocaleLowerCase();
  const filtering = Boolean(normalizedQuery) || availableOnly;
  // An available court is always active, so let the API drop retired ones.
  const apiStatus = availableOnly && !status ? "active" : status;

  const matches = (court) => {
    if (availableOnly && !(court.status === "active" && court.isAvailable === true)) {
      return false;
    }

    if (!normalizedQuery) return true;

    const searchable = [court.name, court.location, court.courtType]
      .filter(Boolean)
      .join(" ")
      .toLocaleLowerCase();

    return searchable.includes(normalizedQuery);
  };

  const items = [];
  let nextCursor = cursor;
  let pagesScanned = 0;

  do {
    const page = await apiRequest(config, "GET", "courts", {
      query: { status: apiStatus, limit, cursor: nextCursor }
    });
    pagesScanned += 1;
    const pageItems = Array.isArray(page?.items) ? page.items : [];
    items.push(...(filtering ? pageItems.filter(matches) : pageItems));
    nextCursor = page?.nextCursor || null;
  } while (filtering && nextCursor && items.length < limit && pagesScanned < MAX_FILTER_PAGES);

  let note;
  if (nextCursor && items.length === 0) {
    note = `No matching courts in the ${pagesScanned} API page(s) searched, but more courts exist. Call search_courts again with the same filters and this nextCursor before concluding that nothing matches.`;
  } else if (nextCursor) {
    note = "More courts exist after these results. To see them, call search_courts again with the same filters and the returned nextCursor.";
  } else {
    note = `Searched to the end of the court list (${pagesScanned} API page(s)).`;
  }

  return {
    items,
    count: items.length,
    appliedFilters: {
      query: query || null,
      status: status || null,
      availableOnly,
      limit
    },
    pagesScanned,
    nextCursor,
    note
  };
}

// Asks to cancel a booking. Reads it first for its ETag, as the API requires
// (If-Match). With a delegated token the API answers 202 and a pending
// Confirmation: nothing is cancelled until the user approves it in person.
export async function requestCancellation(config, bookingId, reason) {
  const read = await apiRequest(config, "GET", `bookings/${encodeURIComponent(bookingId)}`, {
    withResponse: true
  });

  // Never `*`: that would tell the API not to care which version it cancels.
  const etag = read.headers.get("ETag");

  if (!etag) {
    throw new ToolError({
      code: "missing-etag",
      message: "The booking API returned the booking without an ETag, so it cannot be cancelled safely.",
      suggestion: "Do not retry. Tell the user to cancel it in the web app."
    });
  }

  const answer = await apiRequest(
    config,
    "POST",
    `bookings/${encodeURIComponent(bookingId)}/cancellation`,
    {
      body: { reason },
      headers: { "If-Match": etag },
      withResponse: true
    }
  );

  if (answer.status === 202) {
    return { state: "awaiting-approval", confirmation: answer.body };
  }

  return { state: "cancelled", cancellation: answer.body };
}
