// Validation rules copied from the NewDelegation schema in openapi.yaml.
// Keep the two in step: the contract suite sends bodies the document calls
// valid and expects them accepted, and bodies it calls invalid and expects
// them refused.

const { invalidParam } = require("../problem");
const { DELEGABLE_SCOPES, timeToMinute } = require("../auth/delegation");

const DELEGATION_ID_PATTERN = /^dlg_[A-Za-z0-9]{3,}$/;
const CONFIRMATION_ID_PATTERN = /^cnf_[A-Za-z0-9]{3,}$/;

const AGENT_ID_PATTERN = /^[a-z][a-z0-9-]{1,39}$/;
const START_TIME_PATTERN = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;
const END_TIME_PATTERN = /^(([01][0-9]|2[0-3]):[0-5][0-9]|24:00)$/;

const DEFAULTS = {
  expiresInMinutes: 480,
  maxBookingsPerDay: 2,
  earliestStartTime: "08:00",
  latestEndTime: "22:00"
};

const TOP_LEVEL_FIELDS = ["agentId", "scopes", "expiresInMinutes", "caps"];
const CAP_FIELDS = ["maxBookingsPerDay", "earliestStartTime", "latestEndTime"];

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isIntegerBetween(value, min, max) {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

// Shape only. Whether the caller may delegate these scopes, and whether the
// window is the right way round, are answered by the handler (403 and 422).
function parseNewDelegation(body) {
  if (!isPlainObject(body)) {
    return { ok: false, invalidParams: [invalidParam("body", "A JSON object is required")] };
  }

  const invalidParams = [];

  for (const key of Object.keys(body)) {
    if (!TOP_LEVEL_FIELDS.includes(key)) {
      invalidParams.push(invalidParam(key, "This field is not part of the request"));
    }
  }

  if (typeof body.agentId !== "string" || !AGENT_ID_PATTERN.test(body.agentId)) {
    invalidParams.push(
      invalidParam(
        "agentId",
        "Name the agent: 2 to 40 characters, lower-case letters, digits and hyphens, starting with a letter"
      )
    );
  }

  const scopes = body.scopes;
  const scopesValid =
    Array.isArray(scopes) &&
    scopes.length >= 1 &&
    scopes.length <= DELEGABLE_SCOPES.length &&
    scopes.every((s) => typeof s === "string" && DELEGABLE_SCOPES.includes(s)) &&
    new Set(scopes).size === scopes.length;

  if (!scopesValid) {
    invalidParams.push(
      invalidParam("scopes", `List each scope once, from: ${DELEGABLE_SCOPES.join(", ")}`)
    );
  }

  if (
    body.expiresInMinutes !== undefined &&
    !isIntegerBetween(body.expiresInMinutes, 5, 1440)
  ) {
    invalidParams.push(
      invalidParam("expiresInMinutes", "A whole number of minutes from 5 to 1440")
    );
  }

  const caps = body.caps;

  if (caps !== undefined) {
    if (!isPlainObject(caps)) {
      invalidParams.push(invalidParam("caps", "An object, or leave it out for the defaults"));
    } else {
      for (const key of Object.keys(caps)) {
        if (!CAP_FIELDS.includes(key)) {
          invalidParams.push(invalidParam(`caps.${key}`, "This field is not part of the request"));
        }
      }

      if (caps.maxBookingsPerDay !== undefined && !isIntegerBetween(caps.maxBookingsPerDay, 0, 20)) {
        invalidParams.push(
          invalidParam("caps.maxBookingsPerDay", "A whole number from 0 to 20")
        );
      }

      if (
        caps.earliestStartTime !== undefined &&
        (typeof caps.earliestStartTime !== "string" || !START_TIME_PATTERN.test(caps.earliestStartTime))
      ) {
        invalidParams.push(
          invalidParam("caps.earliestStartTime", "A time of day as HH:MM, from 00:00 to 23:59")
        );
      }

      if (
        caps.latestEndTime !== undefined &&
        (typeof caps.latestEndTime !== "string" || !END_TIME_PATTERN.test(caps.latestEndTime))
      ) {
        invalidParams.push(
          invalidParam("caps.latestEndTime", "A time of day as HH:MM, from 00:01 to 24:00")
        );
      }
    }
  }

  if (invalidParams.length > 0) {
    return { ok: false, invalidParams };
  }

  const givenCaps = caps || {};
  const earliestStartTime = givenCaps.earliestStartTime ?? DEFAULTS.earliestStartTime;
  const latestEndTime = givenCaps.latestEndTime ?? DEFAULTS.latestEndTime;

  return {
    ok: true,
    data: {
      agentId: body.agentId,
      scopes: [...scopes],
      expiresInMinutes: body.expiresInMinutes ?? DEFAULTS.expiresInMinutes,
      maxBookingsPerDay: givenCaps.maxBookingsPerDay ?? DEFAULTS.maxBookingsPerDay,
      earliestStartTime,
      latestEndTime,
      earliestStartMinute: timeToMinute(earliestStartTime),
      latestEndMinute: timeToMinute(latestEndTime)
    }
  };
}

module.exports = {
  DELEGATION_ID_PATTERN,
  CONFIRMATION_ID_PATTERN,
  parseNewDelegation
};
