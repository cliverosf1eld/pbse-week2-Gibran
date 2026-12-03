// Layer 1 — authentication. Answers one question: who sent this request?
//
// It decides nothing about permissions. A request arriving here either
// carries a token this service can verify, or it does not; what the caller
// is then allowed to do is Layer 2's question, and which objects they may
// touch is Layer 3's.

const { verifyAccessToken } = require("./verify");
const { buildPrincipal } = require("./principal");
const { findDelegationById } = require("../store/delegations");
const { unauthorized } = require("../problem");
const logger = require("../logger");

async function authenticate(req, res, next) {
  const authorization = req.get("Authorization");

  // Anonymous, not refused. /health is served above this middleware, and
  // every /v1 route sits behind requireScope, which turns a null principal
  // into a 401. Refusing here instead would make this file decide policy.
  if (!authorization) {
    req.principal = null;
    return next();
  }

  if (!authorization.startsWith("Bearer ")) {
    return unauthorized(res);
  }

  const token = authorization.slice("Bearer ".length).trim();

  if (!token) {
    return unauthorized(res);
  }

  let principal;

  try {
    const claims = await verifyAccessToken(token);
    principal = buildPrincipal(claims);
  } catch (err) {
    // The reason for the refusal is logged. The token never is — not even
    // a prefix of it, which is still a usable fraction of a credential.
    logger.warn(
      { requestId: req.id, reason: err.code || err.name },
      "token rejected"
    );
    return unauthorized(res);
  }

  // The revocation check, on every request an agent makes. A delegated
  // token is signed and has an expiry like any other, but the student can
  // withdraw it before then, so its signature alone is not enough: the row
  // it names must still exist, belong to the same student, and be neither
  // revoked nor expired. Revoking therefore takes effect on the agent's very
  // next request, not when the token runs out.
  //
  // Outside the try above on purpose. A database failure here is a 500, not
  // a reason to tell the caller their credentials are bad.
  if (principal.delegationId) {
    const delegation = await findDelegationById(principal.delegationId);

    const usable =
      delegation &&
      delegation.subject === principal.subject &&
      !delegation.revoked_at &&
      new Date(delegation.expires_at) > new Date();

    if (!usable) {
      logger.warn(
        { requestId: req.id, delegationId: principal.delegationId },
        "delegated token refused: delegation revoked, expired or unknown"
      );
      return unauthorized(
        res,
        "invalid_token",
        "The delegation behind this token has been revoked or has expired. " +
          "The user must grant a new one."
      );
    }

    principal.delegation = delegation;
  }

  req.principal = principal;
  return next();
}

module.exports = authenticate;
