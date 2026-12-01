"use strict";
/*
 * Signature deadlines and credential helpers.
 *   - Every clinician signs their own note within SIGN_HOURS (default 24, EHR_SIGN_HOURS) of the end of the visit.
 *   - ChartReady TRT has no supervisor co-signature. (A medical-director chart review for NP/PA collaborative
 *     agreements may come later as its own feature.)
 */
const { TZ } = require("./views");

const SIGN_HOURS = () => Number(process.env.EHR_SIGN_HOURS || 24);

/** Independently licensed (may practice and sign on their own). Fallback when a token isn't in options.CREDENTIALS. */
const INDEPENDENT_RE = /\b(MD|DO|NP|FNP|FNP-C|AGNP|AGNP-C|DNP|PA-C|APRN)\b/i;

/*
 * Credential tokens. A saved credentials string ("FNP-C, DNP", or older free text like "F.N.P.-C") is split into tokens;
 * a token that matches a value in the shared credential list (options.CREDENTIALS, case-insensitive, dots ignored) uses
 * that entry's flags (independent / prescriber). Anything else falls back to INDEPENDENT_RE.
 * options.js is required lazily: it requires views.js, so loading it at the top here could create a require cycle.
 */
const normCred = (s) => String(s || "").toUpperCase().replace(/\./g, "").trim();
let credIndex = null;
function credentialIndex() {
  if (!credIndex) credIndex = new Map(require("./options").CREDENTIALS.map((c) => [normCred(c.value), c]));
  return credIndex;
}
/** [{ token, cred }] for a credentials string; cred is the matching options.CREDENTIALS entry or null. */
function credentialTokens(credentials) {
  const idx = credentialIndex();
  return String(credentials || "").split(/[\s,;/()|&+]+/).map(normCred).filter(Boolean).map((token) => ({ token, cred: idx.get(token) || null }));
}
/** Does this credentials string include an independent license? */
function isIndependentCredential(credentials) {
  return credentialTokens(credentials).some(({ token, cred }) => (cred ? !!cred.independent : INDEPENDENT_RE.test(token)));
}

/*
 * Compatibility shims (no co-signature in ChartReady TRT). Kept only so modules still calling the old API keep working
 * until they drop those calls; the integrator deletes them afterwards. Do not use in new code.
 */
const COSIGN_HOURS = () => 0;
const NO_COSIGN_TYPES = [];
const requiresCosign = () => false;
const canSupervise = () => false;
const mayCosign = () => false;

/* ---------- time helpers ---------- */
/** Offset (ms) of the clinic time zone from UTC at a given instant. */
function tzOffset(ms) {
  const d = new Date(ms);
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: TZ, hourCycle: "h23", year: "numeric", month: "2-digit",
    day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(d).map((p) => [p.type, p.value]));
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour % 24, +parts.minute, +parts.second);
  return asUtc - ms;
}
/** Clinic-local 'YYYY-MM-DD' + 'HH:MM' -> epoch ms. */
function localToMs(ymd, hm = "23:59") {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd || "")) return null;
  const [y, m, d] = ymd.split("-").map(Number);
  const [h, mi] = (/^\d\d:\d\d$/.test(hm || "") ? hm : "23:59").split(":").map(Number);
  const guess = Date.UTC(y, m - 1, d, h, mi);
  return guess - tzOffset(guess);
}
const utcToMs = (s) => (s ? Date.parse(String(s).replace(" ", "T") + "Z") : null);
const msToUtc = (ms) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");

/** When did the service end? Uses the note's session end, else its appointment's end, else end of the service day. */
function serviceEndMs(note, appt) {
  let content = {};
  try { content = JSON.parse(note.content || "{}") || {}; } catch { content = {}; }
  const day = note.service_date || (appt && appt.end_at && appt.end_at.slice(0, 10));
  if (content.session_end && day) return localToMs(day, content.session_end);
  if (appt && appt.end_at) return localToMs(appt.end_at.slice(0, 10), appt.end_at.slice(11, 16));
  return day ? localToMs(day, "23:59") : null;
}

module.exports = { SIGN_HOURS, INDEPENDENT_RE, credentialTokens, isIndependentCredential, localToMs, utcToMs, msToUtc, serviceEndMs,
  // compatibility shims, see above
  COSIGN_HOURS, NO_COSIGN_TYPES, requiresCosign, canSupervise, mayCosign };
