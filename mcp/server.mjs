import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import * as z from "zod/v4";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

import {
  MAX_FILTER_PAGES,
  ToolError,
  apiRequest,
  claimsOf,
  requestCancellation,
  searchCourts
} from "./lib/booking-api.mjs";

const SERVER_NAME = "badminton-booking";
const SERVER_VERSION = "1.2.0";
const DEFAULT_API_BASE_URL = "http://localhost:3000/v1";

// Argument formats copied from openapi.yaml, so a malformed argument is refused
// before any HTTP call. They check shape only: every booking rule (availability,
// overlaps, ownership, scopes, caps) stays in the API.
const COURT_ID = /^crt_[A-Za-z0-9]{3,}$/;
const BOOKING_ID = /^bkg_[A-Za-z0-9]{3,}$/;
const CONFIRMATION_ID = /^cnf_[A-Za-z0-9]{3,}$/;
const RFC3339 = /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/;
const UUID_V4 = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-4[0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$/;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// BOOKING_ENV_FILE lets the tests point the server at a throwaway file.
const ENV_PATH = process.env.BOOKING_ENV_FILE || path.join(__dirname, ".env");

// Re-read on every call, so `npm run token` can replace the token without
// restarting the MCP host. The token is the DELEGATED one `npm run token`
// obtained for this agent (POST /v1/delegations), never the student's own.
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

const api = (method, apiPath, options) => apiRequest(getConfig(), method, apiPath, options);
const apiGet = (apiPath, query) => api("GET", apiPath, { query });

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

  const result = known
    ? error.toJSON()
    : {
        error: "internal-error",
        message: error?.message || "Unexpected MCP server error",
        retryable: false,
        retryAfter: null,
        suggestion:
          "Do not repeat the same call automatically. Check the MCP server configuration and its stderr log."
      };

  if (known && error.status === 404 && hints.notFound) result.suggestion = hints.notFound;
  if (known && error.retryable && hints.retry) result.suggestion = `${result.suggestion} ${hints.retry}`;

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
    async (args) => runTool(() => searchCourts(getConfig(), args))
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
        "Read-only list of bookings visible to the user this agent acts for. Calls GET /v1/bookings. The API derives visibility from the token: the user's own bookings, including ones this agent made for them. There is deliberately no ownerId argument; never ask for or invent one. Supports status, limit, and opaque cursor pagination.",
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
        "Creates one confirmed booking of a badminton court for the user this agent acts for. Calls POST /v1/bookings.",
        "PRECONDITIONS: the user has explicitly confirmed the court, the date, the start time and the end time in this conversation; courtId comes from search_courts or get_court_details; the court is active and isAvailable.",
        "LIMITS: this agent acts under a delegation the user granted, and the server enforces its caps on every booking: a maximum number of bookings per day and a booking window (see get_agent_permissions). A booking outside them is refused with delegation-cap-exceeded; do not retry it.",
        "SIDE EFFECTS: reserves that court for that time slot under the user's own account. The owner is taken from the token by the API, never from an argument, and the booking is recorded in the audit log as made by this agent.",
        "UNITS: startTime and endTime are RFC 3339 date-times with an explicit offset, for example 2026-12-10T19:00:00+07:00. UGM is in WIB (+07:00), so use +07:00 when the user gives a local time without a zone. endTime must be after startTime.",
        "REVERSIBILITY: the booking can be cancelled later with cancel_booking, which the user must then approve.",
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
          const booking = await api("POST", "bookings", {
            body: { courtId, startTime, endTime },
            headers: { "Idempotency-Key": idempotencyKey }
          });

          return {
            booking,
            idempotencyKey,
            note: "The booking is confirmed. Calling book_court again with this idempotencyKey and the same arguments returns this same booking rather than a new one."
          };
        },
        {
          notFound: "Call search_courts and use a courtId exactly as it returns it.",
          retry: "Reuse the same idempotencyKey and the same arguments: if the first attempt did create the booking, the API returns that booking instead of creating a second one."
        }
      )
  );

  server.registerTool(
    "cancel_booking",
    {
      title: "Ask to cancel a booking",
      description: [
        "Asks to cancel one of the user's bookings. Reads the booking (GET /v1/bookings/{bookingId}) for its version, then calls POST /v1/bookings/{bookingId}/cancellation with If-Match.",
        "PRECONDITIONS: the user has asked, in this conversation, to cancel this specific booking; bookingId comes from list_visible_bookings or book_court.",
        "SIDE EFFECTS: none yet. Cancelling cannot be undone, so the server does not let this agent do it alone: it records a pending confirmation, and the booking stays confirmed until the user approves it themselves in the web app, on the Agent access page. Tell the user that, and give them the confirmationId.",
        "REVERSIBILITY: once the user approves, the cancellation is final; a cancelled booking is never restored.",
        "RETRIES: safe. Asking again for the same booking returns the request already waiting instead of a second one. Call get_confirmation to learn whether the user approved, rejected, or let it expire (after 15 minutes)."
      ].join(" "),
      inputSchema: z.object({
        bookingId: z.string().regex(BOOKING_ID)
          .describe("Exact booking ID returned by list_visible_bookings or book_court."),
        reason: z.string().trim().min(1).max(500)
          .describe("Why the user wants it cancelled, in a few words. Stored with the request and shown to the user when they approve.")
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async ({ bookingId, reason }) =>
      runTool(
        async () => {
          const outcome = await requestCancellation(getConfig(), bookingId, reason);

          if (outcome.state === "awaiting-approval") {
            return {
              status: "awaiting-approval",
              confirmation: outcome.confirmation,
              note: `Nothing is cancelled yet. The user must approve request ${outcome.confirmation.id} in the web app (Agent access page) within 15 minutes. Call get_confirmation with that id to see the outcome.`
            };
          }

          return {
            status: "cancelled",
            cancellation: outcome.cancellation,
            note: "The booking is cancelled."
          };
        },
        {
          notFound: "Call list_visible_bookings and use a bookingId exactly as it returns it.",
          retry: "Calling cancel_booking again is safe: it reads the current version first, and a request already waiting is returned rather than duplicated."
        }
      )
  );

  server.registerTool(
    "get_confirmation",
    {
      title: "Check a cancellation request",
      description:
        "Read-only. Calls GET /v1/confirmations/{confirmationId} to see whether the user approved, rejected, or let expire a request this agent made with cancel_booking. Statuses: pending (still waiting), approved (the action was carried out), rejected (the user declined; do not ask again unless they say so), expired (not decided within 15 minutes; ask the user before requesting again).",
      inputSchema: z.object({
        confirmationId: z.string().regex(CONFIRMATION_ID)
          .describe("The confirmation id cancel_booking returned, starting with cnf_.")
      }),
      annotations: readOnlyAnnotations
    },
    async ({ confirmationId }) =>
      runTool(() => apiGet(`confirmations/${encodeURIComponent(confirmationId)}`), {
        notFound: "No request of this agent has that id. Use the confirmationId cancel_booking returned."
      })
  );

  server.registerTool(
    "get_agent_permissions",
    {
      title: "What this agent may do",
      description:
        "Read-only. Describes the delegation the user granted this agent: its scopes, its booking caps (bookings per day, booking window in WIB), when it expires, and whether it is still active. Calls GET /v1/delegations/{delegationId} for the delegation named in this agent's own token. Use it to tell the user what you can and cannot do before you try, and after a delegation-cap-exceeded error.",
      inputSchema: z.object({}),
      annotations: readOnlyAnnotations
    },
    async () =>
      runTool(async () => {
        const { accessToken } = getConfig();
        const claims = claimsOf(accessToken);

        if (!claims.dlg) {
          throw new ToolError({
            code: "not-delegated",
            message: "This agent holds a token that is not a delegated one.",
            suggestion:
              "Ask the user to run `npm run token` in mcp/, which grants this agent its own delegated token instead of using theirs."
          });
        }

        const delegation = await apiGet(`delegations/${encodeURIComponent(claims.dlg)}`);
        return { actingFor: claims.sub, actingAs: claims.act?.sub, delegation };
      })
  );

  server.registerTool(
    "list_agent_activity",
    {
      title: "What this agent has done",
      description:
        "Read-only. Calls GET /v1/audit-events: the append-only audit trail of everything done under this agent's delegation, newest first, including attempts the server refused (outcome refused). Use it when the user asks what you have done for them.",
      inputSchema: z.object({
        limit: z.number().int().min(1).max(100).default(20)
          .describe("Maximum number of events; minimum 1, maximum 100."),
        cursor: z.string().optional()
          .describe("Opaque nextCursor from an earlier list_agent_activity result. Pass it unchanged.")
      }),
      annotations: readOnlyAnnotations
    },
    async ({ limit, cursor }) =>
      runTool(async () => {
        const page = await apiGet("audit-events", { limit, cursor });
        return {
          items: Array.isArray(page?.items) ? page.items : [],
          nextCursor: page?.nextCursor || null
        };
      })
  );

  return server;
}

await serveStdio(createServer);
