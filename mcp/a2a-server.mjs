// An A2A (Agent2Agent) agent for booking badminton courts (Meeting 13, step 9).
//
// Another agent, such as a campus assistant, discovers this one from its Agent
// Card at /.well-known/agent-card.json and sends it work over JSON-RPC:
//
//   SendMessage  starts a task and returns it: {"task": {...}}
//   GetTask      returns the task's current state
//
// (The A2A 0.3 names `message/send` and `tasks/get` are accepted as well.)
//
// It holds no credential of its own. The calling agent must present a
// DELEGATED token from POST /v1/delegations (one with an `act` claim), and
// that token is forwarded to the booking API on every call. The API then
// applies the same rules as for the MCP server: the delegation's scopes and
// caps, revocation on the next request, the human-confirmation gate, and the
// audit log. Like server.mjs, this file is an adapter and decides nothing.
//
// Run with `npm run a2a` (port A2A_PORT, default 4100).

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseEnv } from "node:util";

import {
  ToolError,
  apiRequest,
  claimsOf,
  requestCancellation,
  searchCourts
} from "./lib/booking-api.mjs";

export const PROTOCOL_VERSION = "1.0";
const AGENT_VERSION = "1.0.0";
const MAX_BODY_BYTES = 1_000_000;
const MAX_TASKS = 500;

const STATE = {
  SUBMITTED: "TASK_STATE_SUBMITTED",
  WORKING: "TASK_STATE_WORKING",
  COMPLETED: "TASK_STATE_COMPLETED",
  FAILED: "TASK_STATE_FAILED",
  REJECTED: "TASK_STATE_REJECTED",
  INPUT_REQUIRED: "TASK_STATE_INPUT_REQUIRED",
  AUTH_REQUIRED: "TASK_STATE_AUTH_REQUIRED"
};

// JSON-RPC 2.0 error codes, plus A2A's TaskNotFoundError.
const RPC = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  SERVER_ERROR: -32000,
  TASK_NOT_FOUND: -32001
};

const COURT_ID = /^crt_[A-Za-z0-9]{3,}$/;
const BOOKING_ID = /^bkg_[A-Za-z0-9]{3,}$/;
const RFC3339 = /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/;
const UUID_V4 = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-4[0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$/;

// --- the Agent Card ------------------------------------------------------

const SKILLS = [
  {
    id: "search-courts",
    name: "Search courts",
    description:
      "Finds badminton courts by name, location or type. Set availableOnly to keep only courts that can be booked now.",
    tags: ["badminton", "courts", "search", "read-only"],
    examples: ['{"skill": "search-courts", "query": "UGM Sports Hall", "availableOnly": true}'],
    inputModes: ["application/json"],
    outputModes: ["application/json"]
  },
  {
    id: "book-court",
    name: "Book a court",
    description:
      "Books one court for one slot for the student who delegated to the calling agent. Times are RFC 3339 with an offset (WIB is +07:00). The student's delegation caps apply: bookings per day and a booking window. Retrying the same message (same messageId) never books twice.",
    tags: ["badminton", "booking", "write", "idempotent"],
    examples: [
      '{"skill": "book-court", "courtId": "crt_51Fa93cD", "startTime": "2026-12-10T19:00:00+07:00", "endTime": "2026-12-10T20:00:00+07:00"}'
    ],
    inputModes: ["application/json"],
    outputModes: ["application/json"]
  },
  {
    id: "list-bookings",
    name: "List bookings",
    description: "Lists the student's own bookings, optionally only confirmed or cancelled ones.",
    tags: ["badminton", "booking", "read-only"],
    examples: ['{"skill": "list-bookings", "status": "confirmed"}'],
    inputModes: ["application/json"],
    outputModes: ["application/json"]
  },
  {
    id: "cancel-booking",
    name: "Ask to cancel a booking",
    description:
      "Asks to cancel one of the student's bookings. Cancelling cannot be undone, so the task stops in TASK_STATE_INPUT_REQUIRED until the student approves the request themselves in the booking web app. Call GetTask to follow it; it completes when they approve.",
    tags: ["badminton", "booking", "write", "human-confirmation"],
    examples: ['{"skill": "cancel-booking", "bookingId": "bkg_51Fa93cD", "reason": "Exam moved to Friday"}'],
    inputModes: ["application/json"],
    outputModes: ["application/json", "text/plain"]
  }
];

export function agentCard(endpointUrl) {
  return {
    name: "Badminton Court Booking Agent",
    description:
      "Searches and books badminton courts at the university sports hall on behalf of a student who has delegated to the calling agent. Send each request as a JSON data part naming a skill. Every action is limited by the student's delegation, recorded in an append-only audit log, and cancellations wait for the student's own approval.",
    version: AGENT_VERSION,
    supportedInterfaces: [
      { url: endpointUrl, protocolBinding: "JSONRPC", protocolVersion: PROTOCOL_VERSION }
    ],
    capabilities: { streaming: false, pushNotifications: false },
    securitySchemes: {
      delegatedBearer: {
        httpAuthSecurityScheme: {
          scheme: "Bearer",
          bearerFormat: "JWT",
          description:
            "A delegated token issued by the booking API's POST /v1/delegations: sub is the student, act.sub the calling agent. A user's own token is refused."
        }
      }
    },
    securityRequirements: [{ schemes: { delegatedBearer: { list: [] } } }],
    defaultInputModes: ["application/json"],
    defaultOutputModes: ["application/json", "text/plain"],
    skills: SKILLS
  };
}

// --- messages, tasks, artifacts -------------------------------------------

const now = () => new Date().toISOString();

function textPart(text) {
  return { text, mediaType: "text/plain" };
}

function dataPart(data) {
  return { data, mediaType: "application/json" };
}

function agentMessage({ contextId, taskId }, text, data) {
  return {
    messageId: randomUUID(),
    role: "ROLE_AGENT",
    contextId,
    ...(taskId && { taskId }),
    parts: [textPart(text), ...(data !== undefined ? [dataPart(data)] : [])]
  };
}

function setStatus(task, state, text, data) {
  task.status = {
    state,
    timestamp: now(),
    ...(text && { message: agentMessage({ contextId: task.contextId, taskId: task.id }, text, data) })
  };
}

function addArtifact(task, name, data) {
  task.artifacts = [...(task.artifacts || []), { artifactId: randomUUID(), name, parts: [dataPart(data)] }];
}

// A refusal by the API becomes the task's terminal (or interrupted) state.
// The structured error rides along as a data part.
function applyError(task, error) {
  if (!(error instanceof ToolError)) {
    setStatus(task, STATE.FAILED, `Unexpected error: ${error?.message || error}`);
    return;
  }

  let state = STATE.FAILED;
  if (error.status === 401 || error.code === "missing-token") state = STATE.AUTH_REQUIRED;
  else if (["delegation-cap-exceeded", "delegated-token-not-allowed", "insufficient-scope"].includes(error.code)) {
    state = STATE.REJECTED;
  }

  setStatus(task, state, `${error.message} ${error.suggestion}`, error.toJSON());
}

// Same messageId from the same delegation -> same key, so a client retrying
// a message it is not sure was delivered can never book twice. Shaped as a
// version-4 UUID because that is what the API's Idempotency-Key requires.
export function idempotencyKeyFor(delegationId, messageId) {
  const hex = createHash("sha256").update(`${delegationId}:${messageId}`).digest("hex").slice(0, 32).split("");
  hex[12] = "4";
  hex[16] = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  const h = hex.join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

// --- skills ------------------------------------------------------------------

class RpcError extends Error {
  constructor(code, message, data, httpStatus = 200) {
    super(message);
    this.code = code;
    this.data = data;
    this.httpStatus = httpStatus;
  }
}

function invalidParams(message) {
  return new RpcError(RPC.INVALID_PARAMS, message);
}

// Checks the skill's input before a task exists. Shape only; the rules are
// the API's.
function checkInput(input) {
  switch (input.skill) {
    case "search-courts":
      if (input.query !== undefined && (typeof input.query !== "string" || input.query.length > 120)) {
        throw invalidParams("query must be a string of at most 120 characters");
      }
      if (input.availableOnly !== undefined && typeof input.availableOnly !== "boolean") {
        throw invalidParams("availableOnly must be true or false");
      }
      if (input.limit !== undefined && !(Number.isInteger(input.limit) && input.limit >= 1 && input.limit <= 100)) {
        throw invalidParams("limit must be a whole number from 1 to 100");
      }
      return;
    case "book-court":
      if (!COURT_ID.test(input.courtId ?? "")) throw invalidParams("courtId must be a court id from search-courts, like crt_51Fa93cD");
      if (!RFC3339.test(input.startTime ?? "")) throw invalidParams("startTime must be RFC 3339 with an offset, like 2026-12-10T19:00:00+07:00");
      if (!RFC3339.test(input.endTime ?? "")) throw invalidParams("endTime must be RFC 3339 with an offset, like 2026-12-10T20:00:00+07:00");
      if (input.idempotencyKey !== undefined && !UUID_V4.test(input.idempotencyKey)) {
        throw invalidParams("idempotencyKey, when given, must be a version-4 UUID");
      }
      return;
    case "list-bookings":
      if (input.status !== undefined && !["confirmed", "cancelled"].includes(input.status)) {
        throw invalidParams("status must be confirmed or cancelled");
      }
      return;
    case "cancel-booking":
      if (!BOOKING_ID.test(input.bookingId ?? "")) throw invalidParams("bookingId must be a booking id from list-bookings, like bkg_51Fa93cD");
      if (typeof input.reason !== "string" || !input.reason.trim() || input.reason.length > 500) {
        throw invalidParams("reason must be 1 to 500 characters");
      }
      return;
    default:
      throw invalidParams(
        `Unknown skill "${input.skill}". This agent's skills are: ${SKILLS.map((s) => s.id).join(", ")}.`
      );
  }
}

async function runSkill(entry, input, message, caller) {
  const { task } = entry;
  const config = caller.config;

  switch (input.skill) {
    case "search-courts": {
      const result = await searchCourts(config, {
        query: input.query,
        availableOnly: input.availableOnly ?? false,
        limit: input.limit ?? 20
      });
      addArtifact(task, "courts", result);
      setStatus(task, STATE.COMPLETED, `Found ${result.count} court(s). ${result.note}`);
      return;
    }

    case "book-court": {
      const key = input.idempotencyKey || idempotencyKeyFor(caller.delegationId, message.messageId);
      const booking = await apiRequest(config, "POST", "bookings", {
        body: { courtId: input.courtId, startTime: input.startTime, endTime: input.endTime },
        headers: { "Idempotency-Key": key }
      });
      addArtifact(task, "booking", booking);
      setStatus(task, STATE.COMPLETED, `Booked ${booking.courtId} from ${booking.startTime} to ${booking.endTime}.`);
      return;
    }

    case "list-bookings": {
      const page = await apiRequest(config, "GET", "bookings", { query: { status: input.status } });
      const items = Array.isArray(page?.items) ? page.items : [];
      addArtifact(task, "bookings", { items, nextCursor: page?.nextCursor || null });
      setStatus(task, STATE.COMPLETED, `The student has ${items.length} booking(s) on this page.`);
      return;
    }

    case "cancel-booking": {
      const outcome = await requestCancellation(config, input.bookingId, input.reason.trim());

      if (outcome.state === "cancelled") {
        addArtifact(task, "cancellation", outcome.cancellation);
        setStatus(task, STATE.COMPLETED, "The booking is cancelled.");
        return;
      }

      entry.confirmationId = outcome.confirmation.id;
      setStatus(
        task,
        STATE.INPUT_REQUIRED,
        `Waiting for the student to approve request ${outcome.confirmation.id} in the booking web app (Agent access page). Nothing is cancelled yet. Call GetTask to follow it.`,
        { confirmation: outcome.confirmation }
      );
      return;
    }
  }
}

// A cancellation task waits on the student. Each look at it asks the API how
// their decision went.
async function refresh(entry, caller) {
  const { task } = entry;

  if (task.status.state !== STATE.INPUT_REQUIRED || !entry.confirmationId) {
    return;
  }

  try {
    const confirmation = await apiRequest(
      caller.config,
      "GET",
      `confirmations/${encodeURIComponent(entry.confirmationId)}`
    );

    if (confirmation.status === "approved") {
      addArtifact(task, "confirmation", confirmation);
      setStatus(task, STATE.COMPLETED, "The student approved the request, and the booking is cancelled.");
    } else if (confirmation.status === "rejected") {
      setStatus(task, STATE.REJECTED, "The student declined the request. The booking was not cancelled.", { confirmation });
    } else if (confirmation.status === "expired") {
      setStatus(task, STATE.FAILED, "The student did not decide within 15 minutes, so the request expired. The booking was not cancelled.", { confirmation });
    }
  } catch (error) {
    applyError(task, error);
  }
}

// --- the JSON-RPC server ---------------------------------------------------

export function createA2AServer({ apiBaseUrl, publicUrl } = {}) {
  const tasks = new Map();

  function remember(entry) {
    tasks.set(entry.task.id, entry);
    if (tasks.size > MAX_TASKS) tasks.delete(tasks.keys().next().value);
  }

  // The caller must hold a delegated token. Its claims are read without
  // verifying them, only to scope tasks to one delegation; the API verifies
  // the token itself on every call it is forwarded with.
  function callerFrom(req) {
    const authorization = req.headers.authorization || "";
    const token = authorization.startsWith("Bearer ") ? authorization.slice(7).trim() : "";

    if (!token) {
      throw new RpcError(
        RPC.SERVER_ERROR,
        "Authentication required: send a delegated token from POST /v1/delegations as a Bearer token.",
        undefined,
        401
      );
    }

    const claims = claimsOf(token);

    if (!claims.act?.sub || !claims.dlg) {
      throw new RpcError(
        RPC.SERVER_ERROR,
        "This agent acts only under a delegation. Ask the student to grant one (POST /v1/delegations) and send that token, not their own.",
        undefined,
        403
      );
    }

    return {
      config: { apiBaseUrl, accessToken: token },
      delegationId: claims.dlg,
      owner: `${claims.sub}|${claims.dlg}`
    };
  }

  function ownedTask(id, caller) {
    const entry = typeof id === "string" ? tasks.get(id) : undefined;

    if (!entry || entry.owner !== caller.owner) {
      throw new RpcError(RPC.TASK_NOT_FOUND, "Task not found", [
        {
          "@type": "type.googleapis.com/google.rpc.ErrorInfo",
          reason: "TASK_NOT_FOUND",
          domain: "a2a-protocol.org",
          metadata: { taskId: String(id) }
        }
      ]);
    }

    return entry;
  }

  function withHistory(task, historyLength) {
    if (historyLength === undefined) return task;
    const n = Math.max(0, Number(historyLength) || 0);
    return { ...task, history: n === 0 ? [] : task.history.slice(-n) };
  }

  async function sendMessage(params, caller) {
    const message = params?.message;

    if (
      !message ||
      typeof message.messageId !== "string" ||
      !Array.isArray(message.parts) ||
      message.parts.length === 0
    ) {
      throw invalidParams("params.message needs a messageId and at least one part");
    }

    // A follow-up on an existing task, for example to check on a cancellation.
    if (message.taskId) {
      const entry = ownedTask(message.taskId, caller);
      entry.task.history.push(message);
      await refresh(entry, caller);
      return { task: withHistory(entry.task, params.configuration?.historyLength) };
    }

    const input = message.parts.find(
      (p) => p && typeof p.data === "object" && p.data !== null && !Array.isArray(p.data)
    )?.data;

    // No structured request: answer with a message, not a task.
    if (!input || typeof input.skill !== "string") {
      return {
        message: agentMessage(
          { contextId: message.contextId || randomUUID() },
          `I act on structured requests. Send a data part naming a skill, for example ${SKILLS[0].examples[0]}. My skills are: ${SKILLS.map((s) => s.id).join(", ")}.`
        )
      };
    }

    checkInput(input);

    const task = {
      id: randomUUID(),
      contextId: message.contextId || randomUUID(),
      status: { state: STATE.SUBMITTED, timestamp: now() },
      history: [message],
      metadata: { skill: input.skill }
    };
    const entry = { task, owner: caller.owner, confirmationId: null };
    remember(entry);

    setStatus(task, STATE.WORKING);

    try {
      await runSkill(entry, input, message, caller);
    } catch (error) {
      applyError(task, error);
    }

    return { task: withHistory(task, params.configuration?.historyLength) };
  }

  async function getTask(params, caller) {
    if (typeof params?.id !== "string") {
      throw invalidParams("params.id must be the task's id");
    }

    const entry = ownedTask(params.id, caller);
    await refresh(entry, caller);
    return withHistory(entry.task, params.historyLength);
  }

  const METHODS = {
    SendMessage: sendMessage,
    "message/send": sendMessage,
    GetTask: getTask,
    "tasks/get": getTask
  };

  function reply(res, httpStatus, body) {
    res.writeHead(httpStatus, {
      "Content-Type": "application/json",
      "A2A-Version": PROTOCOL_VERSION,
      ...(httpStatus === 401 && { "WWW-Authenticate": 'Bearer realm="badminton-booking"' })
    });
    res.end(JSON.stringify(body));
  }

  function rpcError(res, id, error) {
    reply(res, error.httpStatus || 200, {
      jsonrpc: "2.0",
      id: id ?? null,
      error: {
        code: error.code,
        message: error.message,
        ...(error.data !== undefined && { data: error.data })
      }
    });
  }

  async function readBody(req) {
    let size = 0;
    const chunks = [];

    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) throw new RpcError(RPC.INVALID_REQUEST, "Request too large");
      chunks.push(chunk);
    }

    return Buffer.concat(chunks).toString("utf8");
  }

  return http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    const endpoint = publicUrl || `http://${req.headers.host}/a2a`;

    if (req.method === "GET" && url.pathname === "/.well-known/agent-card.json") {
      return reply(res, 200, agentCard(endpoint));
    }

    if (url.pathname !== "/a2a") {
      return reply(res, 404, { error: "Not found. The Agent Card is at /.well-known/agent-card.json." });
    }

    if (req.method !== "POST") {
      return reply(res, 405, { error: "Send JSON-RPC requests with POST." });
    }

    let request;

    try {
      request = JSON.parse(await readBody(req));
    } catch (error) {
      return rpcError(res, null, error instanceof RpcError ? error : new RpcError(RPC.PARSE_ERROR, "Parse error"));
    }

    const id = request?.id;

    if (!request || typeof request !== "object" || Array.isArray(request) || request.jsonrpc !== "2.0" || typeof request.method !== "string") {
      return rpcError(res, id, new RpcError(RPC.INVALID_REQUEST, "Invalid JSON-RPC 2.0 request"));
    }

    const method = METHODS[request.method];

    if (!method) {
      return rpcError(res, id, new RpcError(RPC.METHOD_NOT_FOUND, `Method not found: ${request.method}`));
    }

    try {
      const caller = callerFrom(req);
      const result = await method(request.params ?? {}, caller);
      return reply(res, 200, { jsonrpc: "2.0", id: id ?? null, result });
    } catch (error) {
      if (error instanceof RpcError) {
        return rpcError(res, id, error);
      }

      console.error("[a2a] unexpected error:", error);
      return rpcError(res, id, new RpcError(RPC.SERVER_ERROR, "Internal error"));
    }
  });
}

// --- run as a program ------------------------------------------------------

function settings() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  let fileEnv = {};

  try {
    fileEnv = parseEnv(fs.readFileSync(process.env.BOOKING_ENV_FILE || path.join(here, ".env"), "utf8"));
  } catch {
    // No mcp/.env: environment variables and defaults.
  }

  const get = (key, fallback) => fileEnv[key] || process.env[key] || fallback;

  return {
    apiBaseUrl: get("BOOKING_API_BASE_URL", "http://localhost:3000/v1").trim().replace(/\/+$/, ""),
    port: Number(get("A2A_PORT", "4100"))
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { apiBaseUrl, port } = settings();
  const server = createA2AServer({ apiBaseUrl, publicUrl: `http://localhost:${port}/a2a` });

  server.listen(port, "127.0.0.1", () => {
    console.log(`A2A agent on http://localhost:${port}`);
    console.log(`  Agent Card: http://localhost:${port}/.well-known/agent-card.json`);
    console.log(`  JSON-RPC:   POST http://localhost:${port}/a2a (SendMessage, GetTask)`);
    console.log(`  Booking API: ${apiBaseUrl}`);
  });
}
