const { createRemoteJWKSet, jwtVerify, decodeJwt } = require("jose");
const config = require("../config");
const {
  DELEGATION_ISSUER,
  verifyDelegatedToken
} = require("./delegation-token");

const JWKS = createRemoteJWKSet(new URL(config.oidcJwksUri));

// Two kinds of token reach this service: a user's or a job's own token from
// Keycloak, and a delegated token this service issued to an agent. The
// unverified `iss` only chooses which check to run. Each check then verifies
// the signature with its own key and its own single algorithm, so reading
// `iss` before verifying gives an attacker nothing: a token claiming the
// delegation issuer must still carry a valid HS256 signature under
// DELEGATION_SECRET.
async function verifyAccessToken(token) {
  let unverified;

  try {
    unverified = decodeJwt(token);
  } catch (err) {
    err.code = err.code || "ERR_JWT_MALFORMED";
    throw err;
  }

  if (unverified.iss === DELEGATION_ISSUER) {
    return verifyDelegatedToken(token);
  }

  const { payload } = await jwtVerify(token, JWKS, {
    issuer: config.oidcIssuer,
    audience: config.oidcAudience,

    // An allowlist, not a preference. Without it a token could arrive
    // signed with "none", or with a symmetric algorithm whose "key" is the
    // public key everybody already has.
    algorithms: ["RS256"],

    // Five seconds of clock skew between this host and the authorisation
    // server, so a freshly issued token is not refused as not-yet-valid.
    clockTolerance: 5
  });

  return payload;
}

module.exports = {
  verifyAccessToken,
};
