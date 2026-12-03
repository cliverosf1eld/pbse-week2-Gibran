// What an agent holding a delegated token may and may not do.
//
// Three rules live here, next to the three ownership rules in ownership.js:
//
//   1. Which scopes can be delegated at all. Never an administrative one:
//      an agent acting for an administrator still gets only what a student
//      could hold.
//   2. Which operations need the human in person. Granting and revoking
//      delegations, and approving what an agent asked for, cannot be done
//      with a delegated token; otherwise an agent could widen its own
//      authority or approve its own requests.
//   3. The caps: how many bookings the agent may make per day, and in which
//      hours. They are checked by the server on every booking, whatever the
//      agent's own instructions say.

const { problem } = require("../problem");

const DELEGABLE_SCOPES = ["courts:read", "bookings:read", "bookings:write"];

// How long a student has to approve what an agent asked for. Long enough to
// open the app and decide; short enough that an old request cannot be
// approved by accident days later.
const CONFIRMATION_TTL_MINUTES = 15;

// The sports hall's time zone. Indonesia has no daylight saving time, so a
// fixed offset is exact all year.
const WIB_OFFSET_MINUTES = 7 * 60;
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

function isDelegated(principal) {
  return Boolean(principal && principal.delegationId);
}

// Runs after requireScope, so a principal is always present here.
function requireHuman(req, res, next) {
  if (isDelegated(req.principal)) {
    return problem(res, 403, "delegated-token-not-allowed", {
      detail:
        "An agent's delegated token cannot do this. The user must do it " +
        "themselves, signed in with their own account."
    });
  }

  return next();
}

// --- time helpers -----------------------------------------------------

// The calendar date and minute of the day an instant falls on in WIB.
function inWib(instant) {
  const shifted = new Date(instant.getTime() + WIB_OFFSET_MINUTES * MINUTE_MS);
  return {
    date: shifted.toISOString().slice(0, 10),
    minute:
      shifted.getUTCHours() * 60 +
      shifted.getUTCMinutes() +
      shifted.getUTCSeconds() / 60 +
      shifted.getUTCMilliseconds() / MINUTE_MS
  };
}

// Midnight WIB at the start of the day `now` falls on, as a UTC instant.
function startOfWibDay(now) {
  const shifted = now.getTime() + WIB_OFFSET_MINUTES * MINUTE_MS;
  return new Date(Math.floor(shifted / DAY_MS) * DAY_MS - WIB_OFFSET_MINUTES * MINUTE_MS);
}

function minuteToTime(minute) {
  const hours = String(Math.floor(minute / 60)).padStart(2, "0");
  const minutes = String(minute % 60).padStart(2, "0");
  return `${hours}:${minutes}`;
}

function timeToMinute(time) {
  const [hours, minutes] = time.split(":").map(Number);
  return hours * 60 + minutes;
}

// --- the caps ---------------------------------------------------------

// The booking must start and end on one WIB day, inside the delegation's
// window. An end of exactly midnight counts as 24:00 of the start's day.
function bookingWindowRefusal(delegation, startTime, endTime) {
  const start = inWib(new Date(startTime));
  const end = inWib(new Date(endTime));

  let endMinute = end.minute;
  let sameDay = start.date === end.date;

  if (!sameDay && end.minute === 0 && Date.parse(end.date) - Date.parse(start.date) === DAY_MS) {
    endMinute = 24 * 60;
    sameDay = true;
  }

  const earliest = delegation.earliest_start_minute;
  const latest = delegation.latest_end_minute;

  if (sameDay && start.minute >= earliest && endMinute <= latest) {
    return null;
  }

  return {
    cap: "bookingWindow",
    detail:
      `This agent may only book between ${minuteToTime(earliest)} and ` +
      `${minuteToTime(latest)} WIB (UTC+07:00), within a single day. ` +
      "Ask the user to book this slot themselves, or to grant a wider window.",
    limit: {
      earliestStartTime: minuteToTime(earliest),
      latestEndTime: minuteToTime(latest)
    }
  };
}

function dailyCapRefusal(delegation, madeToday) {
  const max = delegation.max_bookings_per_day;

  if (madeToday < max) {
    return null;
  }

  return {
    cap: "maxBookingsPerDay",
    detail:
      `This agent may make at most ${max} booking(s) per day (WIB) and has ` +
      `already made ${madeToday} today. Ask the user to book it themselves, ` +
      "or to grant a new delegation with a higher cap.",
    limit: max
  };
}

module.exports = {
  DELEGABLE_SCOPES,
  CONFIRMATION_TTL_MINUTES,
  isDelegated,
  requireHuman,
  inWib,
  startOfWibDay,
  minuteToTime,
  timeToMinute,
  bookingWindowRefusal,
  dailyCapRefusal
};
