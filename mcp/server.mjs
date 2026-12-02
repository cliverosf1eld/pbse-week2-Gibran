import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import * as z from "zod/v4";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

const SERVER_NAME = "badminton-booking";
const SERVER_VERSION = "1.1.0";
const DEFAULT_API_BASE_URL = "http://localhost:3000/v1";
const REQUEST_TIMEOUT_MS = 12_000;
// search_courts reads at most this many API pages per call when it filters.
const MAX_FILTER_PAGES = 10;

// Argument formats copied from openapi.yaml, so a malformed argument is refused
// before any HTTP call. They check shape only: every booking rule (availability,
// overlaps, ownership, scopes) stays in the API.
const COURT_ID = /^crt_[A-Za-z0-9]{3,}$/;
const BOOKING_ID = /^bkg_[A-Za-z0-9]{3,}$/;
const RFC3339 = /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/;
const UUID_V4 = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-4[0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$/;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// BOOKING_ENV_FILE lets the tests point the server at a throwaway file.
const ENV_PATH = process.env.BOOKING_ENV_FILE || path.join(__dirname, ".env");

// Re-read on every call, so `npm run token` can replace an expired token
// without restarting the MCP host.
function getConfig() {
  let fileEnv = {};

  try {
    fileEnv = parseEnv(fs.readFileSync(ENV_PATH, "utf8"));
  } catch {
    // Fall back to process.env if .env is unavailable.
  }

  return {
    apiBaseUrl: (
      fileEnv.BOOKING_API_BASE_URL ||
      process.env.BOOKING_API_BASE_URL ||
      DEFAULT_API_BASE_URL
    )
      .trim()
      .replace(/\/+$/, ""),

    accessToken: (
      fileEnv.BOOKING_ACCESS_TOKEN ||
      process.env.BOOKING_ACCESS_TOKEN ||
      ""
    ).trim()
  };
}

const TOKEN_FIX =
  "Ask the user to run `npm run token` in the mcp/ folder, which writes a fresh token into mcp/.env, then retry this call once.";

// A failed call, in the shape the Meeting 13 slides ask for (slide 55): a
// stable error code, a human-readable message, whether a retry can help, and a
// suggestion for the next step.
class ToolError extends Error {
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
function problemCode(problem, status) {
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
function parseRetryAfter(header) {
  if (!header) return null;
  if (/^\d+$/.test(header.trim())) return Number(header.trim());

  const at = Date.parse(header);
  return Number.isNaN(at) ? null : Math.max(0, Math.ceil((at - Date.now()) / 1000));
}

function errorFromResponse(response, problem) {
  const status = response.status;
  const code = problemCode(problem, status);
  const message = problem?.detail || problem?.title || `The API answered HTTP ${status}.`;

  const details = {};
  if (Array.isArray(problem?.requiredScopes)) details.requiredScopes = problem.requiredScopes;
  if (Array.isArray(problem?.["invalid-params"])) details.invalidParams = problem["invalid-params"];
  if (problem?.conflictingBookingId) details.conflictingBookingId = problem.conflictingBookingId;

  let retryable = false;
  let retryAfter = null;
  let suggestion = "Do not repeat the same call unchanged. Tell the user what the API said.";

  if (status === 401) {
    suggestion = TOKEN_FIX;
  } else if (status === 403) {
    const scopes = details.requiredScopes?.join(", ") || "the required scope";
    suggestion = `The token lacks ${scopes}, so retrying with the same token will not help. Ask the user to run \`npm run token\` in mcp/ (it requests bookings:read and bookings:write), then retry once.`;
  } else if (status === 404) {
    suggestion =
      "Use an identifier copied exactly from search_courts or list_visible_bookings. Do not guess another ID.";
  } else if (code === "court-slot-unavailable") {
    suggestion =
      "Do not retry this booking. Call search_courts with availableOnly=true to offer the user another court, or ask the user for a different time. A new booking needs a new idempotencyKey.";
  } else if (code === "idempotency-key-reuse") {
    suggestion =
      "This idempotencyKey was already used for a different booking. For a retry of the same booking, send exactly the same courtId, startTime and endTime. For a new booking, generate a new UUID v4 key.";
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

async function apiRequest(method, path, { query, body, headers = {} } = {}) {
  const { apiBaseUrl, accessToken } = getConfig();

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

  return payload;
}

const apiGet = (path, query) => apiRequest("GET", path, { query });

function success(data) {
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }]
  };
}

// hints.notFound replaces the generic 404 suggestion with one that names the
// tool to call instead. hints.retry is added to the suggestion of any
// retryable error.
function failure(error, hints = {}) {
  const known = error instanceof ToolError;

  let suggestion = known
    ? error.suggestion
    : "Do not repeat the same call automatically. Check the MCP server configuration and its stderr log.";
  if (known && error.status === 404 && hints.notFound) suggestion = hints.notFound;
  if (known && error.retryable && hints.retry) suggestion = `${suggestion} ${hints.retry}`;

  const result = {
    error: known ? error.code : "internal-error",
    message: error?.message || "Unexpected MCP server error",
    retryable: known ? error.retryable : false,
    retryAfter: known ? error.retryAfter : null,
    suggestion,
    ...(known && error.status !== null ? { httpStatus: error.status } : {}),
    ...(known ? error.details : {})
  };

  // Stdio reserves stdout for MCP protocol messages. Diagnostics go to stderr.
  console.error(`[${SERVER_NAME}] ${result.error}: ${result.message}`);

  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify(result, null, 2) }]
  };
}

async function runTool(work, hints) {
  try {
    return success(await work());
  } catch (error) {
    return failure(error, hints);
  }
}

function createServer() {
  const server = new McpServer({
    name: SERVER_NAME,
    version: SERVER_VERSION
  });

  const readOnlyAnnotations = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false
  };

  server.registerTool(
    "search_courts",
    {
      title: "Search badminton courts",
      description:
        `Read-only search of the Badminton Court Booking System. Calls GET /v1/courts using the API's supported status, limit, and cursor parameters. The optional query text (case-insensitive match on court name, location, or courtType) and availableOnly filter are applied by this MCP adapter. When either filter is set, the tool reads up to ${MAX_FILTER_PAGES} API pages of \`limit\` courts each and stops once it has at least \`limit\` matches, so it can return slightly more than \`limit\`. Only courts with status=active AND isAvailable=true are bookable. If nextCursor is returned, more courts exist that this call did not search: call this tool again with the same filters and that cursor before telling the user that nothing matched. Use only court IDs returned by this tool; never invent an ID.`,
      inputSchema: z.object({
        query: z.string().trim().max(120).optional()
          .describe("Optional case-insensitive text matched against court name, location, and court type."),
        status: z.enum(["active", "retired"]).optional()
          .describe("Optional server-side status filter. Omit to include both active and retired courts."),
        availableOnly: z.boolean().default(false)
          .describe("When true, keep only courts whose status is active and isAvailable is true."),
        limit: z.number().int().min(1).max(100).default(20)
          .describe("API page size; minimum 1, maximum 100. When query or availableOnly is set, the tool keeps reading pages until it has at least this many matches."),
        cursor: z.string().optional()
          .describe("Opaque nextCursor returned by a previous search_courts call. Pass it unchanged to read the next page.")
      }),
      annotations: readOnlyAnnotations
    },
    async ({ query, status, availableOnly, limit, cursor }) =>
      runTool(async () => {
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

        // Without a filter, one API page is the answer. With one, a page can hold
        // no matches while later pages do, so keep reading whole pages until there
        // are enough matches. Stopping on a page boundary means nextCursor never
        // skips or repeats a court.
        const items = [];
        let nextCursor = cursor;
        let pagesScanned = 0;

        do {
          const page = await apiGet("courts", { status: apiStatus, limit, cursor: nextCursor });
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
      })
  );

  server.registerTool(
    "get_court_details",
    {
      title: "Get badminton court details",
      description:
        "Read-only lookup of one badminton court. Calls GET /v1/courts/{courtId}. The courtId must be copied exactly from search_courts. A 404 means the court was not found; do not guess alternative IDs.",
      inputSchema: z.object({
        courtId: z.string().regex(COURT_ID)
          .describe("Exact court ID returned by search_courts, for example crt_51Fa93cD.")
      }),
      annotations: readOnlyAnnotations
    },
    async ({ courtId }) =>
      runTool(() => apiGet(`courts/${encodeURIComponent(courtId)}`), {
        notFound: "No court has that ID. Call search_courts and use a courtId exactly as it returns it. Do not guess another ID."
      })
  );

  server.registerTool(
    "list_visible_bookings",
    {
      title: "List visible bookings",
      description:
        "Read-only list of bookings visible to the authenticated API caller. Calls GET /v1/bookings. The API derives visibility from the bearer token: a normal student sees their own bookings, while a caller with bookings:fulfil may see all bookings. There is deliberately no ownerId argument; never ask for or invent one. Supports status, limit, and opaque cursor pagination.",
      inputSchema: z.object({
        status: z.enum(["confirmed", "cancelled"]).optional()
          .describe("Optional booking status filter."),
        limit: z.number().int().min(1).max(100).default(20)
          .describe("Number of bookings requested from the API page; minimum 1, maximum 100."),
        cursor: z.string().optional()
          .describe("Opaque nextCursor from an earlier list_visible_bookings result. Pass it unchanged.")
      }),
      annotations: readOnlyAnnotations
    },
    async ({ status, limit, cursor }) =>
      runTool(async () => {
        const page = await apiGet("bookings", { status, limit, cursor });
        return {
          items: Array.isArray(page?.items) ? page.items : [],
          count: Array.isArray(page?.items) ? page.items.length : 0,
          nextCursor: page?.nextCursor || null
        };
      })
  );

  server.registerTool(
    "get_booking_details",
    {
      title: "Get booking details",
      description:
        "Read-only lookup of one booking. Calls GET /v1/bookings/{bookingId}. The bookingId must come from list_visible_bookings or book_court. The API intentionally returns the same 404 for a booking that does not exist and one the caller is not allowed to read; do not infer which case occurred.",
      inputSchema: z.object({
        bookingId: z.string().regex(BOOKING_ID)
          .describe("Exact booking ID returned by list_visible_bookings or book_court. It starts with bkg_; copy it unchanged.")
      }),
      annotations: readOnlyAnnotations
    },
    async ({ bookingId }) =>
      runTool(() => apiGet(`bookings/${encodeURIComponent(bookingId)}`), {
        notFound: "Call list_visible_bookings and use a bookingId exactly as it returns it. The API gives the same 404 for a booking that does not exist and one this user may not see, so do not tell the user which it was."
      })
  );

  server.registerTool(
    "book_court",
    {
      title: "Book a badminton court",
      description: [
        "Creates one confirmed booking of a badminton court for the signed-in user. Calls POST /v1/bookings.",
        "PRECONDITIONS: the user has explicitly confirmed the court, the date, the start time and the end time in this conversation; courtId comes from search_courts or get_court_details; the court is active and isAvailable; the token carries bookings:write.",
        "SIDE EFFECTS: reserves that court for that time slot under the user's own account. The owner is taken from the token by the API, never from an argument.",
        "UNITS: startTime and endTime are RFC 3339 date-times with an explicit offset, for example 2026-12-10T19:00:00+07:00. UGM is in WIB (+07:00), so use +07:00 when the user gives a local time without a zone. endTime must be after startTime.",
        "REVERSIBILITY: the booking can be cancelled later in the web app. This MCP server has no cancel tool.",
        "RETRIES: generate one new UUID v4 idempotencyKey when the user confirms, and reuse that exact key with the same courtId, startTime and endTime for every retry of that booking, including after a timeout. The API then returns the original booking instead of creating a second one. Use a new key only for a different booking.",
        "ERRORS: 409 court-slot-unavailable means the court is retired, unavailable or already booked at an overlapping time. Do not retry it; call search_courts instead."
      ].join(" "),
      inputSchema: z.object({
        courtId: z.string().regex(COURT_ID)
          .describe("Exact court ID returned by search_courts or get_court_details, for example crt_51Fa93cD."),
        startTime: z.string().regex(RFC3339)
          .describe("Start of the booking as an RFC 3339 date-time with offset, for example 2026-12-10T19:00:00+07:00."),
        endTime: z.string().regex(RFC3339)
          .describe("End of the booking as an RFC 3339 date-time with offset; must be after startTime."),
        idempotencyKey: z.string().regex(UUID_V4)
          .describe("A version-4 UUID, for example 0f7c1b9e-3d21-4a6f-9c05-8e2b7d41a9f0. Generate it once when the user confirms this booking and reuse it unchanged on every retry.")
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async ({ courtId, startTime, endTime, idempotencyKey }) =>
      runTool(
        async () => {
          const booking = await apiRequest("POST", "bookings", {
            body: { courtId, startTime, endTime },
            headers: { "Idempotency-Key": idempotencyKey }
          });

          return {
            booking,
            idempotencyKey,
            note: "The booking is confirmed. Calling book_court again with this idempotencyKey and the same arguments returns this same booking rather than a new one. To cancel it, the user uses the web app; this server has no cancel tool."
          };
        },
        {
          notFound: "Call search_courts and use a courtId exactly as it returns it.",
          retry: "Reuse the same idempotencyKey and the same arguments: if the first attempt did create the booking, the API returns that booking instead of creating a second one."
        }
      )
  );

  return server;
}

await serveStdio(createServer);
