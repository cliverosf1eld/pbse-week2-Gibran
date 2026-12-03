// Delegated tokens: what an AI agent presents instead of the student's own.
//
// POST /v1/delegations works like an OAuth 2.0 token exchange (RFC 8693):
// the student presents their own access token, and gets back a narrower one
// for the agent. That token carries both identities. `sub` is the student,
// on whose behalf the agent acts, and `act.sub` is the agent that is acting
// (RFC 8693 section 4.1). Every handler can therefore tell "the student did
// this" apart from "an agent did this for the student".
//
// This service signs these tokens itself, with HS256 and DELEGATION_SECRET.
// Only this service ever issues or verifies them, so a shared secret is
// enough, and the token's lifetime, scopes and caps come from a row this
// service controls. docs/decisions/0005-delegasi-agen-dan-audit.md records
// why Keycloak's own token exchange was not used.

const { randomUUID } = require("node:crypto");
const { SignJWT, jwtVerify } = require("jose");
const config = require("../config");

// Not a URL, so it can never collide with Keycloak's issuer.
const DELEGATION_ISSUER = "urn:badminton-booking:delegation";
const MIN_SECRET_LENGTH = 32;

function signingKey() {
  const secret = process.env.DELEGATION_SECRET;

  if (!secret || secret.length < MIN_SECRET_LENGTH) {
    return null;
  }

  return new TextEncoder().encode(secret);
}

// Without a secret the service still runs; it just cannot grant delegations,
// and any delegated token is refused. A deployment that has not been given a
// secret keeps working for every other caller.
function delegationAvailable() {
  return signingKey() !== null;
}

async function issueDelegatedToken({ subject, agentId, scopes, delegationId, expiresAt }) {
  const key = signingKey();

  if (!key) {
    throw new Error("DELEGATION_SECRET is not configured");
  }

  return new SignJWT({
    scope: scopes.join(" "),
    act: { sub: `agent:${agentId}` },
    dlg: delegationId
  })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setIssuer(DELEGATION_ISSUER)
    .setAudience(config.oidcAudience)
    .setSubject(subject)
    .setJti(randomUUID())
    .setIssuedAt()
    .setExpirationTime(Math.floor(expiresAt.getTime() / 1000))
    .sign(key);
}

async function verifyDelegatedToken(token) {
  const key = signingKey();

  if (!key) {
    const err = new Error("delegated token presented, but delegation is not configured");
    err.code = "ERR_DELEGATION_UNAVAILABLE";
    throw err;
  }

  const { payload } = await jwtVerify(token, key, {
    issuer: DELEGATION_ISSUER,
    audience: config.oidcAudience,
    // HS256 only for this issuer, and RS256 only for Keycloak's: verify.js
    // picks the path by issuer and each path allows exactly one algorithm,
    // so neither key can be used to forge a token for the other.
    algorithms: ["HS256"],
    clockTolerance: 5
  });

  if (typeof payload.act?.sub !== "string" || typeof payload.dlg !== "string") {
    const err = new Error("delegated token is missing act.sub or dlg");
    err.code = "ERR_DELEGATION_CLAIMS";
    throw err;
  }

  return payload;
}

module.exports = {
  DELEGATION_ISSUER,
  delegationAvailable,
  issueDelegatedToken,
  verifyDelegatedToken
};
