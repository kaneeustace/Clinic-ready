"use strict";
/*
 * Patient self check-in on their own phone (or the lobby kiosk).
 *
 * Patient (no account; mounted at /checkin in app.js):
 *   GET  /checkin                       lobby: enter last name + date of birth to find today's appointment
 *   POST /checkin                       (rate-limited per IP) → personal check-in link
 *   GET  /checkin/s/:token              current step
 *   POST /checkin/s/:token/:step        quick → contact → insurance → card-back → consent → symptoms → done
 *
 * Staff (/ehr):
 *   POST /appointments/:id/checkin-link            create a link for this appointment (copy / email / text)
 *   GET  /checkins                                  today's check-ins with what needs review
 *   GET  /checkins/:id                              review one check-in (symptom scores shown to clinical staff only)
 *   POST /checkins/:id/apply-contact                copy the patient's contact changes into the chart
 *   POST /checkins/:id/reviewed                     mark reviewed
 *
 * Privacy: links are random 192-bit tokens (only a hash is stored) that expire the same day. Check-in pages show the
 * patient's first name and appointment time, and contact details only masked. The patient's changes are held for staff
 * review rather than written straight into the chart. Patients in an active TRT program answer the symptom questions
 * (trt.SYMPTOMS, 0-10); the answers are saved as a trt_visits row (source 'checkin') linked from checkins.trt_visit_id.
 * Every step is audited, without the answers.
 */
const crypto = require("node:crypto");
const express = require("express");
const { requirePerm } = require("../auth");
const { can } = require("../permissions");
const { audit, raiseAlert } = require("../audit");
const { html, raw, page, csrfField, notFound, patientName, fmtTime, fmtDate, fmtTimestamp, today, humanize, nowLocal } = require("../views");
const { getClinic } = require("../clinic");
const O = require("../options");
const { sniff } = require("./photos");
const mailer = require("../mailer");
const sms = require("../sms");

const publicRouter = express.Router();
const router = express.Router();
const sha = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");
const STEPS = ["quick", "contact", "insurance", "card-back", "consent", "symptoms", "done"];
/** Returning patients who checked in within this many days get a one-tap check-in (EHR_CHECKIN_REPEAT_DAYS). */
const REPEAT_DAYS = () => Math.max(0, Math.min(365, Number(process.env.EHR_CHECKIN_REPEAT_DAYS || 30) || 30));
const MAX_IMAGE = 5 * 1024 * 1024;

/* ---------------- kiosk (front-desk iPad) ---------------- */
const KIOSK_COOKIE = "ci_kiosk";
const KIOSK_IDLE_SECONDS = 90;
function readCookie(req, name) {
  for (const part of String(req.headers.cookie || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) { try { return decodeURIComponent(part.slice(i + 1).trim()); } catch { return null; } }
  }
  return null;
}
const secureCookie = (req) => process.env.NODE_ENV === "production" || req.secure;
/** The kiosk this device is registered as, or null. */
function kioskOf(req) {
  const t = readCookie(req, KIOSK_COOKIE);
  if (!t || !/^[A-Za-z0-9_-]{30,64}$/.test(t)) return null;
  const k = req.db.prepare("SELECT id, name FROM checkin_kiosks WHERE token_hash = ? AND revoked_at IS NULL").get(sha(t));
  if (k) req.db.prepare("UPDATE checkin_kiosks SET last_used_at = datetime('now') WHERE id = ? AND (last_used_at IS NULL OR last_used_at < datetime('now','-5 minutes'))").run(k.id);
  return k || null;
}

/* ---------------- helpers ---------------- */
const sysReq = (req) => ({ db: req.db, user: null, ip: req.ip });
const maskPhone = (p) => (p ? `(•••) •••-${String(p).replace(/\D/g, "").slice(-4)}` : "none on file");
const maskEmail = (e) => { if (!e) return "none on file"; const [u, d] = String(e).split("@"); return `${u.slice(0, 1)}•••@${d || ""}`; };

function newToken(db, appointmentId, patientId, { source = "link", userId = null } = {}) {
  const token = crypto.randomBytes(24).toString("base64url");
  db.prepare(`INSERT INTO checkins (appointment_id, patient_id, token_hash, token_expires_at, source, created_by)
    VALUES (?, ?, ?, datetime('now','+18 hours'), ?, ?)
    ON CONFLICT(appointment_id) DO UPDATE SET token_hash = excluded.token_hash, token_expires_at = excluded.token_expires_at, source = excluded.source`)
    .run(appointmentId, patientId, sha(token), source, userId);
  return token;
}

function byToken(req) {
  const t = String(req.params.token || "");
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(t)) return null;
  return req.db.prepare(`SELECT c.*, a.start_at, a.end_at, a.modality, a.status AS appt_status, a.type AS appt_type,
      p.first_name, p.preferred_name, p.last_name, p.phone, p.email, p.address_line1, p.city, p.state, p.zip, u.name AS clinician_name
    FROM checkins c JOIN appointments a ON a.id = c.appointment_id JOIN patients p ON p.id = c.patient_id JOIN users u ON u.id = a.clinician_id
    WHERE c.token_hash = ? AND c.token_expires_at > datetime('now')`).get(sha(t)) || null;
}

/** The symptom questions are asked of patients in an active TRT program. */
function wantsSymptoms(db, patientId) {
  const prog = require("./trt").program(db, patientId);
  return !!(prog && prog.status === "active");
}

/** Most recent completed check-in for this patient (other appointments) within REPEAT_DAYS, and the latest consent. */
function recentCheckin(db, c) {
  const days = REPEAT_DAYS();
  if (!days) return { recent: null, consent: null };
  const recent = db.prepare(`SELECT id, completed_at FROM checkins WHERE patient_id = ? AND id <> ? AND completed_at >= datetime('now', ?)
    ORDER BY completed_at DESC LIMIT 1`).get(c.patient_id, c.id, `-${days} days`) || null;
  const consent = db.prepare(`SELECT consent_at, consent_name FROM checkins WHERE patient_id = ? AND id <> ? AND consent_at >= datetime('now', ?)
    ORDER BY consent_at DESC LIMIT 1`).get(c.patient_id, c.id, `-${days} days`) || null;
  return { recent, consent };
}

function nextStep(db, c, from) {
  const { consent } = recentCheckin(db, c);
  let i = STEPS.indexOf(from) + 1;
  while (i < STEPS.length) {
    const s = STEPS[i];
    if (s === "quick") { i++; continue; }
    if ((s === "contact" || s === "insurance") && c.quick) { i++; continue; }
    if (s === "consent" && consent && !c.consent_at) { i++; continue; }
    if (s === "card-back" && !c.insurance_changed) { i++; continue; }
    if (s === "symptoms" && (c.trt_visit_id || !wantsSymptoms(db, c.patient_id))) { i++; continue; }
    return s;
  }
  return "done";
}

/** Phone-first page in the clinic's branding (no staff navigation). */
function clientPage(req, res, { title, body, step = null, status = 200 }) {
  const c = getClinic(req.db);
  const shown = ["contact", "insurance", "consent", ...(step && req.checkin && wantsSymptoms(req.db, req.checkin.patient_id) ? ["symptoms"] : [])];
  const idx = step ? shown.indexOf(step === "card-back" ? "insurance" : step) : -1;
  const n = shown.length;
  res.status(status).set("Cache-Control", "no-store").send(page(req, {
    title,
    bare: true,
    body: html`
      <div class="ci${req.kiosk ? " ci--kiosk" : ""}" ${req.kiosk ? raw(`data-kiosk="${KIOSK_IDLE_SECONDS}" data-kiosk-home="/checkin/kiosk${req.params && req.params.token ? `?end=${encodeURIComponent(req.params.token)}` : ""}"`) : ""}>
        <header class="ci__head">${require("../views").brandMark(c)}<span>${c.name}</span>
          ${req.kiosk && req.params && req.params.token ? html`<a class="btn btn--sm btn--ghost ci__restart" href="/checkin/kiosk?end=${req.params.token}">Start over</a>` : ""}</header>
        ${idx >= 0 ? html`<div class="ci__progress" aria-label="Step ${idx + 1} of ${n}"><i style="width:${((idx + 1) / n) * 100}%"></i></div>
          <p class="ci__step">Step ${idx + 1} of ${n}</p>` : ""}
        <main class="ci__card">${body}</main>
        <p class="ci__crisis">In an emergency, call 911.</p>
      </div>`,
  }));
}

/* ---------------- rate limit for the lobby lookup ---------------- */
const attempts = new Map();
function limited(ip, max = 8) {
  const now = Date.now();
  const a = attempts.get(ip) || { n: 0, reset: now + 15 * 60e3 };
  if (now > a.reset) { a.n = 0; a.reset = now + 15 * 60e3; }
  a.n++;
  attempts.set(ip, a);
  if (attempts.size > 5000) for (const [k, v] of attempts) if (now > v.reset) attempts.delete(k);
  return a.n > max;
}

/* ================= Patient pages ================= */
const bigForm = express.urlencoded({ extended: false, limit: "12mb" });
const smallForm = express.urlencoded({ extended: false, limit: "50kb" });
publicRouter.use((req, res, next) => (req.method === "POST" && /\/(insurance|card-back)\/?$/.test(req.path) ? bigForm : smallForm)(req, res, next));
publicRouter.use((req, res, next) => { req.kiosk = kioskOf(req); next(); });

function lobbyForm(req, res, { error = null, values = {} } = {}, status = 200) {
  clientPage(req, res, { title: "Check in", status, body: html`
    <h1>${req.kiosk ? "Welcome! Check in here" : "Check in for your appointment"}</h1>
    <p class="muted">Enter your last name and date of birth to find today's appointment.</p>
    ${error ? html`<div class="alert alert--error" role="alert">${error}</div>` : ""}
    <form method="post" action="/checkin" class="stack" autocomplete="off">
      <label>Last name <input name="last_name" value="${values.last_name || ""}" required autocapitalize="words"></label>
      <label>Date of birth <input type="date" name="dob" value="${values.dob || ""}" required></label>
      <button class="btn btn--primary ci__btn" type="submit">Find my appointment</button>
    </form>` });
}

publicRouter.get("/", (req, res) => lobbyForm(req, res));

/** Front-desk kiosk start screen. ?end=TOKEN closes the previous patient's check-in on this device. */
publicRouter.get("/kiosk", (req, res) => {
  if (!req.kiosk) {
    return clientPage(req, res, { title: "Kiosk not set up", status: 403, body: html`<h1>This device isn't a check-in kiosk yet</h1>
      <p>Staff: sign in to the EHR on this device, open <strong>Schedule → Check-ins → Set up a kiosk</strong>, and tap <strong>Make this device a kiosk</strong>.</p>
      <p>Patients can still <a href="/checkin">check in here</a>.</p>` });
  }
  const end = String(req.query.end || "");
  if (/^[A-Za-z0-9_-]{20,64}$/.test(end)) {
    req.db.prepare("UPDATE checkins SET token_expires_at = datetime('now') WHERE token_hash = ? AND source = 'lobby'").run(sha(end));
  }
  lobbyForm(req, res);
});

publicRouter.post("/", (req, res) => {
  const values = { last_name: String((req.body || {}).last_name || "").trim().slice(0, 80), dob: String((req.body || {}).dob || "").slice(0, 10) };
  if (req.kiosk ? limited(`kiosk:${req.kiosk.id}`, 120) : limited(req.ip)) return lobbyForm(req, res, { error: "Too many tries. Please check in with the front desk.", values }, 429);
  if (!values.last_name || !/^\d{4}-\d{2}-\d{2}$/.test(values.dob)) return lobbyForm(req, res, { error: "Enter your last name and date of birth.", values }, 400);
  const day = today();
  const rows = req.db.prepare(`SELECT a.id, a.patient_id FROM appointments a JOIN patients p ON p.id = a.patient_id
    WHERE lower(p.last_name) = lower(?) AND p.dob = ? AND substr(a.start_at,1,10) = ? AND a.status IN ('scheduled','checked_in')
    ORDER BY a.start_at`).all(values.last_name, values.dob, day);
  if (!rows.length) {
    audit(sysReq(req), "checkin_lookup_failed", null, null, null, "no match");
    return lobbyForm(req, res, { error: "We couldn't find an appointment today for that name and date of birth. Please check with the front desk.", values }, 404);
  }
  const a = rows[0];
  const token = newToken(req.db, a.id, a.patient_id, { source: "lobby" });
  audit(sysReq(req), "checkin_started", "appointment", a.id, a.patient_id, req.kiosk ? `kiosk: ${req.kiosk.name}` : "lobby");
  res.redirect(303, `/checkin/s/${token}`);
});

/** The 0-10 symptom questions (trt.SYMPTOMS), one row of radio buttons each. */
function symptomFields(values = {}) {
  const { SYMPTOMS } = require("./trt");
  return SYMPTOMS.map((q) => html`
    <fieldset>
      <legend>${q.label} <span class="muted small">(0 worst, 10 best)</span></legend>
      <div class="ci__opts" style="grid-template-columns:repeat(6,minmax(0,1fr))">
        ${Array.from({ length: 11 }, (_, n) => html`<label class="ci__opt"><input type="radio" name="${q.key}" value="${n}" ${String(values[q.key]) === String(n) ? raw("checked") : ""} required><span>${n}</span></label>`)}
      </div>
    </fieldset>`);
}

function stepPage(req, res, c, { error = null, values = {} } = {}, status = 200) {
  req.checkin = c;
  const token = req.params.token;
  const base = `/checkin/s/${token}`;
  const first = c.preferred_name || c.first_name;
  const when = html`<p class="ci__appt"><strong>${fmtTime(c.start_at)}</strong> with ${c.clinician_name}${c.modality === "telehealth" ? " · Telehealth" : ""}</p>`;
  const err = error ? html`<div class="alert alert--error" role="alert">${error}</div>` : "";
  const s = c.completed_at ? "done" : c.step;
  if (s === "done") {
    return clientPage(req, res, { title: "Checked in", body: html`
      <div class="ci__done" aria-hidden="true">✓</div>
      <h1>You're checked in, ${first}.</h1>
      ${when}
      <p>${c.modality === "telehealth" ? "Your provider will start your video visit shortly." : "Please have a seat. We'll come get you."}</p>
      ${req.kiosk ? html`<p class="hint" data-kiosk-done="10">This screen resets for the next person in a few seconds.</p>` : ""}` });
  }
  if (s === "quick") {
    const { recent } = recentCheckin(req.db, c);
    const asks = !c.trt_visit_id && wantsSymptoms(req.db, c.patient_id);
    return clientPage(req, res, { title: "Check in", status, body: html`
      <h1>Welcome back, ${first}</h1>${when}${err}
      <p>You checked in with us ${recent ? fmtDate(recent.completed_at.slice(0, 10)) : "recently"}, so we already have your contact information, insurance and consent.</p>
      ${asks ? html`<p class="hint">Next you'll rate a few symptoms from 0 to 10.</p>` : ""}
      <form method="post" action="${base}/quick" class="stack">
        <button class="btn btn--primary ci__btn" type="submit" name="action" value="checkin">${asks ? "Continue" : "Check in"}</button>
        <button class="btn btn--ghost ci__btn" type="submit" name="action" value="update">My phone, address or insurance changed</button>
      </form>` });
  }
  if (s === "contact") {
    return clientPage(req, res, { title: "Check in", step: s, status, body: html`
      <h1>Hi ${first}</h1>${when}${err}
      <h2 class="ci__h2">Is your contact information still correct?</h2>
      <dl class="facts"><dt>Phone</dt><dd>${maskPhone(c.phone)}</dd><dt>Email</dt><dd>${maskEmail(c.email)}</dd><dt>Address</dt><dd>${c.address_line1 ? `${c.city || ""}${c.state ? `, ${c.state}` : ""} ${c.zip || ""}` : "none on file"}</dd></dl>
      <form method="post" action="${base}/contact" class="stack">
        <button class="btn btn--primary ci__btn" type="submit" name="same" value="1">Yes, it's correct</button>
        <details><summary>Something changed</summary>
          <div class="stack" style="margin-top:.75rem">
            <p class="hint">Fill in only what changed. Our front desk will update your record.</p>
            <label>New phone <input type="tel" name="phone" maxlength="30" autocomplete="tel"></label>
            <label>New email <input type="email" name="email" maxlength="120" autocomplete="email"></label>
            <label>New street address <input name="address_line1" maxlength="120" autocomplete="address-line1"></label>
            <div class="form-grid"><label>City <input name="city" maxlength="80" autocomplete="address-level2"></label>
              <label>State ${O.stateChoice("state", c.state, { defaultState: "AZ", attrs: 'autocomplete="address-level1"' })}</label>
              <label>ZIP <input name="zip" maxlength="10" inputmode="numeric" autocomplete="postal-code"></label></div>
            <button class="btn btn--primary ci__btn" type="submit" name="same" value="0">Save changes</button>
          </div></details>
      </form>` });
  }
  if (s === "insurance") {
    return clientPage(req, res, { title: "Insurance", step: s, status, body: html`
      <h1>Insurance</h1>${err}
      <p>Has your insurance changed since your last visit?</p>
      <form method="post" action="${base}/insurance" class="stack"><button class="btn btn--primary ci__btn" type="submit" name="changed" value="0">No, it's the same</button></form>
      <details ${error ? raw("open") : ""}><summary>Yes, I have new insurance</summary>
        <form method="post" action="${base}/insurance" class="stack" data-photo-upload style="margin-top:.75rem">
          <input type="hidden" name="changed" value="1"><input type="hidden" name="image_data" value="">
          <label>Insurance company ${O.choice({ name: "payer", list: O.PAYERS, other: true, required: true, placeholder: "Choose your insurance…", otherPlaceholder: "If not listed, type the name" })}</label>
          <label>Member ID <input name="member_id" maxlength="60" autocomplete="off"></label>
          <label>Your relationship to the policyholder ${O.choice({ name: "relation", list: O.SUBSCRIBER_RELATIONSHIPS, value: "self", placeholder: "Not sure" })}</label>
          <label>Photo of the <strong>front</strong> of your card <input type="file" accept="image/*" capture="environment" data-photo-file></label>
          <img class="photo-preview" alt="Preview of your card" hidden data-photo-preview>
          <p class="hint" data-photo-status role="status"></p>
          <button class="btn btn--primary ci__btn" type="submit">Continue</button>
        </form></details>` });
  }
  if (s === "card-back") {
    return clientPage(req, res, { title: "Insurance card", step: s, status, body: html`
      <h1>Back of your card</h1>${err}
      <form method="post" action="${base}/card-back" class="stack" data-photo-upload>
        <input type="hidden" name="image_data" value="">
        <label>Photo of the <strong>back</strong> of your card <input type="file" accept="image/*" capture="environment" data-photo-file></label>
        <img class="photo-preview" alt="Preview of your card" hidden data-photo-preview>
        <p class="hint" data-photo-status role="status"></p>
        <button class="btn btn--primary ci__btn" type="submit">Continue</button>
      </form>
      <form method="post" action="${base}/card-back"><input type="hidden" name="skip" value="1"><button class="btn btn--ghost ci__btn" type="submit">Skip</button></form>` });
  }
  if (s === "consent") {
    const clinic = getClinic(req.db);
    const more = !c.trt_visit_id && wantsSymptoms(req.db, c.patient_id);
    return clientPage(req, res, { title: "Consent", step: s, status, body: html`
      <h1>${more ? "Consent" : "Last step"}</h1>${err}
      <form method="post" action="${base}/consent" class="stack">
        <label class="check"><input type="checkbox" name="agree" value="1" required> I have received ${clinic.name}'s Notice of Privacy Practices and consent to today's treatment.</label>
        <label>Type your full name to sign <input name="signature" maxlength="120" required autocomplete="name"></label>
        <button class="btn btn--primary ci__btn" type="submit">${more ? "Continue" : "Check in"}</button>
      </form>` });
  }
  if (s === "symptoms") {
    return clientPage(req, res, { title: "How you've been feeling", step: s, status, body: html`
      <h1>How have you been feeling?</h1>${err}
      <p>Over the past two weeks, rate each from <strong>0</strong> (worst) to <strong>10</strong> (best). Your provider will go over these with you.</p>
      <form method="post" action="${base}/symptoms" class="stack ci__q">
        ${symptomFields(values)}
        <button class="btn btn--primary ci__btn" type="submit">Check in</button>
      </form>
      <form method="post" action="${base}/symptoms"><input type="hidden" name="skip" value="1"><button class="btn btn--ghost ci__btn" type="submit">Skip these questions</button></form>` });
  }
  return clientPage(req, res, { title: "Check in", body: html`<p>Something went wrong. Please check in with the front desk.</p>` });
}

publicRouter.get("/s/:token", (req, res) => {
  const c = byToken(req);
  if (!c) return clientPage(req, res, { title: "Link expired", status: 404, body: html`<h1>This check-in link has expired</h1><p>Please <a href="/checkin">check in here</a> or with the front desk.</p>` });
  if (!c.started_at) {
    req.db.prepare("UPDATE checkins SET started_at = datetime('now') WHERE id = ?").run(c.id);
    audit(sysReq(req), "checkin_opened", "appointment", c.appointment_id, c.patient_id, c.source);
    const { recent } = recentCheckin(req.db, c);
    if (recent && c.step === "contact") {
      req.db.prepare("UPDATE checkins SET step = 'quick', quick = 1 WHERE id = ?").run(c.id);
      c.step = "quick"; c.quick = 1;
    }
  }
  stepPage(req, res, c);
});

publicRouter.post("/s/:token/:step", (req, res) => {
  const c = byToken(req);
  if (!c) return res.redirect(303, "/checkin");
  const step = req.params.step;
  if (c.completed_at || step !== c.step) return res.redirect(303, `/checkin/s/${req.params.token}`);
  const b = req.body || {};
  const db = req.db;
  const advance = (extraSql = "", args = [], opts = {}) => {
    db.prepare(`UPDATE checkins SET step = step${extraSql} WHERE id = ?`).run(...args, c.id);
    const fresh = db.prepare("SELECT * FROM checkins WHERE id = ?").get(c.id);
    const nxt = nextStep(db, { ...fresh, ...opts.override }, step);
    db.prepare("UPDATE checkins SET step = ? WHERE id = ?").run(nxt, c.id);
    if (nxt === "done") return complete();
    res.redirect(303, `/checkin/s/${req.params.token}`);
  };
  const complete = () => {
    db.prepare("UPDATE checkins SET step = 'done', completed_at = datetime('now') WHERE id = ?").run(c.id);
    db.prepare("UPDATE appointments SET status = 'checked_in' WHERE id = ? AND status = 'scheduled'").run(c.appointment_id);
    audit(sysReq(req), "checkin_completed", "appointment", c.appointment_id, c.patient_id, `${c.source}${c.quick ? " quick" : ""}${req.kiosk ? " kiosk" : ""}`);
    if (req.kiosk) db.prepare("UPDATE checkins SET token_expires_at = datetime('now','+2 minutes') WHERE id = ?").run(c.id);
    res.redirect(303, `/checkin/s/${req.params.token}`);
  };

  if (step === "quick") {
    if (b.action === "update") {
      db.prepare("UPDATE checkins SET quick = 0, step = 'contact' WHERE id = ?").run(c.id);
      return res.redirect(303, `/checkin/s/${req.params.token}`);
    }
    return advance("", [], { override: { quick: 1 } });
  }

  if (step === "contact") {
    if (b.same === "1") return advance();
    const ch = {};
    for (const k of ["phone", "email", "address_line1", "city", "zip"]) { const v = String(b[k] || "").trim().slice(0, 120); if (v) ch[k] = v; }
    // State is a dropdown pre-set to the state on file (or AZ), so it is always posted: keep it only when it is a real change.
    const st = String(b.state || "").trim().toUpperCase();
    if (st && !O.STATE_CODES.includes(st)) return stepPage(req, res, c, { error: "Choose your state from the list." }, 400);
    const onFile = String(c.state || "").toUpperCase();
    if (st && st !== onFile && (onFile || st !== "AZ" || ch.address_line1 || ch.city || ch.zip)) ch.state = st;
    if (ch.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(ch.email)) return stepPage(req, res, c, { error: "That email address doesn't look right." }, 400);
    if (!Object.keys(ch).length) return advance();
    audit(sysReq(req), "checkin_contact_changes", "appointment", c.appointment_id, c.patient_id, `fields: ${Object.keys(ch).join(",")}`);
    return advance(", contact_changes = ?", [JSON.stringify(ch)]);
  }
  if (step === "insurance") {
    if (b.changed !== "1") return advance(", insurance_changed = 0");
    const payer = O.readChoice(b, "payer", { list: O.PAYERS, other: true, max: 120 });
    if (!payer) return stepPage(req, res, c, { error: "Choose your insurance company, or pick Other and type its name." }, 400);
    const relation = O.readChoice(b, "relation", { list: O.SUBSCRIBER_RELATIONSHIPS });
    if (relation === undefined) return stepPage(req, res, c, { error: "Choose your relationship to the policyholder from the list." }, 400);
    const img = saveCard(req, c, "insurance_front", b.image_data);
    if (img && img.error) return stepPage(req, res, c, { error: img.error }, 400);
    audit(sysReq(req), "checkin_insurance", "appointment", c.appointment_id, c.patient_id, img ? "changed + card front" : "changed");
    return advance(", insurance_changed = 1, insurance_payer = ?, insurance_member_id = ?, insurance_relation = ?", [payer, String(b.member_id || "").trim().slice(0, 60) || null, relation], { override: { insurance_changed: 1 } });
  }
  if (step === "card-back") {
    if (b.skip !== "1") {
      const img = saveCard(req, c, "insurance_back", b.image_data);
      if (img && img.error) return stepPage(req, res, c, { error: img.error }, 400);
    }
    return advance();
  }
  if (step === "consent") {
    const sig = String(b.signature || "").trim().slice(0, 120);
    if (b.agree !== "1" || sig.length < 3) return stepPage(req, res, c, { error: "Check the box and type your full name to sign." }, 400);
    return advance(", consent_name = ?, consent_at = datetime('now')", [sig]);
  }
  if (step === "symptoms") {
    if (b.skip === "1") {
      audit(sysReq(req), "checkin_symptoms_skipped", "appointment", c.appointment_id, c.patient_id);
      return complete();
    }
    const { SYMPTOMS } = require("./trt");
    const vals = {};
    for (const q of SYMPTOMS) {
      const v = String(b[q.key] ?? "").trim();
      if (!/^(10|[0-9])$/.test(v)) return stepPage(req, res, c, { error: "Choose a number from 0 to 10 for each question, or skip these questions.", values: b }, 400);
      vals[q.key] = Number(v);
    }
    const keys = SYMPTOMS.map((q) => q.key);
    const visitId = Number(db.prepare(`INSERT INTO trt_visits (patient_id, visit_date, ${keys.join(", ")}, source, entered_by)
      VALUES (?, ?, ${keys.map(() => "?").join(", ")}, 'checkin', NULL)`).run(c.patient_id, today(), ...keys.map((k) => vals[k])).lastInsertRowid);
    db.prepare("UPDATE checkins SET trt_visit_id = ? WHERE id = ?").run(visitId, c.id);
    audit(sysReq(req), "create", "trt_visit", visitId, c.patient_id, "symptom scores (patient check-in)");
    return complete();
  }
  res.redirect(303, `/checkin/s/${req.params.token}`);
});

/** Save an insurance card photo (category insurance_front/back) to the patient's Pictures. */
function saveCard(req, c, category, dataUrl) {
  if (!dataUrl) return null;
  const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/.exec(String(dataUrl));
  if (!m) return { error: "That photo couldn't be read. Try again." };
  const buf = Buffer.from(m[2], "base64");
  const mime = sniff(buf);
  if (!mime) return { error: "That file isn't a photo." };
  if (buf.length > MAX_IMAGE) return { error: "That photo is too large." };
  const n = req.db.prepare("SELECT COUNT(*) AS n FROM patient_images WHERE patient_id = ? AND created_at >= datetime('now','-1 day') AND uploaded_by IS NULL").get(c.patient_id).n;
  if (n >= 4) return { error: "Too many photos today. Please give your card to the front desk." };
  const id = Number(req.db.prepare(`INSERT INTO patient_images (patient_id, category, caption, mime, data, bytes, is_profile, uploaded_by)
    VALUES (?, ?, 'Uploaded by patient at check-in', ?, ?, ?, 0, NULL)`).run(c.patient_id, category, mime, buf, buf.length).lastInsertRowid);
  audit(sysReq(req), "create", "patient_image", id, c.patient_id, `${category} (patient check-in)`);
  return { id };
}

/* ================= Staff ================= */
function publicBase(req) {
  const env = (process.env.EHR_PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || "").replace(/\/+$/, "");
  return env || `${req.protocol}://${req.get("host")}`;
}

router.post("/appointments/:id/checkin-link", requirePerm("schedule:write"), async (req, res) => {
  const a = req.db.prepare(`SELECT a.*, p.email, p.first_name, p.last_name, p.preferred_name FROM appointments a JOIN patients p ON p.id = a.patient_id WHERE a.id = ?`).get(Number(req.params.id));
  if (!a) return notFound(req, res, "Appointment");
  const token = newToken(req.db, a.id, a.patient_id, { userId: req.user.id });
  const url = `${publicBase(req)}/checkin/s/${token}`;
  audit(req, "checkin_link_created", "appointment", a.id, a.patient_id);
  let emailed = null;
  if ((req.body || {}).send === "text") {
    const sc = sms.smsConfig();
    const ph = req.db.prepare("SELECT phone FROM patients WHERE id = ?").get(a.patient_id).phone;
    if (!ph || !sms.toE164(ph)) emailed = "This patient has no mobile number on file.";
    else if (!sc.enabled) emailed = "Texting isn't set up yet (see Check-ins → Automatic links).";
    else {
      try {
        await sms.sendSms({ to: ph, body: `${getClinic(req.db).name}: check in for your appointment today from your phone: ${url} (link works today only).` }, sc);
        emailed = "texted";
        req.db.prepare("UPDATE checkins SET link_sent_at = datetime('now'), link_sent_via = 'text' WHERE appointment_id = ?").run(a.id);
        audit(req, "checkin_link_texted", "appointment", a.id, a.patient_id);
      } catch (e) { emailed = `Text failed: ${String(e.message || e).slice(0, 160)}`; }
    }
  }
  if ((req.body || {}).send === "email") {
    const mc = mailer.mailConfig();
    if (!a.email) emailed = "This patient has no email address on file.";
    else if (!mc.enabled) emailed = "Email isn't set up yet (Administration → End-of-day note emails).";
    else {
      const clinic = getClinic(req.db).name;
      try {
        await mailer.sendMail({ to: a.email, subject: `Check in for your appointment · ${clinic}`,
          text: `Hello,\n\nYou can check in for today's appointment with ${clinic} from your phone:\n${url}\n\nThe link works today only.`,
          html: `<p>Hello,</p><p>You can check in for today's appointment with ${clinic.replace(/[<>&]/g, "")} from your phone.</p><p><a href="${url}" style="display:inline-block;background:#315de7;color:#fff;padding:12px 18px;border-radius:10px;text-decoration:none;font-weight:600">Check in now</a></p><p style="color:#5d6b7e;font-size:13px">The link works today only.</p>` }, mc);
        emailed = "sent";
        req.db.prepare("UPDATE checkins SET link_sent_at = datetime('now'), link_sent_via = 'email' WHERE appointment_id = ?").run(a.id);
        audit(req, "checkin_link_emailed", "appointment", a.id, a.patient_id);
      } catch (e) { emailed = `Email failed: ${String(e.message || e).slice(0, 160)}`; }
    }
  }
  res.send(page(req, { title: "Check-in link", active: "schedule", body: html`
    <div class="page-head"><h1>Check-in link</h1><a class="btn btn--sm" href="/ehr/appointments/${a.id}">Back to appointment</a></div>
    <section class="card stack">
      <p>Send this link to <strong>${patientName(a)}</strong> by text or email. It works today only and is for this appointment.</p>
      ${emailed === "sent" ? html`<div class="alert alert--success">Emailed to the patient.</div>` : emailed === "texted" ? html`<div class="alert alert--success">Texted to the patient.</div>` : emailed ? html`<div class="alert alert--warn">${emailed}</div>` : ""}
      <label>Link <input type="text" value="${url}" readonly data-select-all></label>
      <div class="row"><button class="btn btn--primary btn--sm" type="button" data-copy="${url}">Copy link</button>
        ${sms.smsConfig().enabled ? html`<form class="inline-form" method="post" action="/ehr/appointments/${a.id}/checkin-link">${csrfField(req)}<input type="hidden" name="send" value="text"><button class="btn btn--sm" type="submit">Text new link to patient</button></form>` : ""}
        <a class="btn btn--sm" href="sms:?&body=${encodeURIComponent(`Check in for your appointment: ${url}`)}">Text it (from this phone)</a>
        ${a.email ? html`<form class="inline-form" method="post" action="/ehr/appointments/${a.id}/checkin-link">${csrfField(req)}<input type="hidden" name="send" value="email"><button class="btn btn--sm" type="submit">Email new link</button></form>` : ""}</div>
      <p class="hint">Making a new link turns off the previous one. Patients can also check in at <strong>${publicBase(req)}/checkin</strong> with their last name and date of birth.</p>
    </section>` }));
});

function checkinBadges(c) {
  const out = [];
  if (c.trt_visit_id) out.push(html`<span class="badge badge--info">Symptom scores</span>`);
  if (c.contact_changes && !c.contact_applied) out.push(html`<span class="badge badge--warn">Contact changes</span>`);
  if (c.insurance_changed) out.push(html`<span class="badge badge--warn">New insurance</span>`);
  return out;
}
const checkinSelect = `SELECT c.*, a.start_at, a.modality, p.first_name, p.last_name, p.preferred_name, u.name AS clinician_name, a.clinician_id
  FROM checkins c JOIN appointments a ON a.id = c.appointment_id JOIN patients p ON p.id = c.patient_id JOIN users u ON u.id = a.clinician_id`;

/** Today's completed check-ins (for the dashboard and lobby list). */
function todaysCheckins(db, user) {
  const mine = user.role === "clinician";
  return db.prepare(`${checkinSelect} WHERE c.completed_at IS NOT NULL AND substr(a.start_at,1,10) = ? ${mine ? "AND a.clinician_id = ?" : ""}
    ORDER BY c.completed_at DESC`).all(today(), ...(mine ? [user.id] : []));
}

function dashboardCard(db, user) {
  if (!can(user, "schedule:read")) return "";
  const rows = todaysCheckins(db, user);
  if (!rows.length) return "";
  return html`
    <section class="card" aria-labelledby="ci-h">
      <div class="card__head"><h2 id="ci-h">Checked in today</h2><a class="btn btn--sm" href="/ehr/checkins">All check-ins</a></div>
      <ul class="list-plain">${rows.slice(0, 8).map((c) => html`<li class="row">
        <a href="/ehr/checkins/${c.id}">${patientName(c)}</a>
        <span class="muted small">${fmtTime(c.start_at)} · ${c.clinician_name} · checked in ${fmtTimestamp(c.completed_at).replace(/^.*?, \d{4},? /, "")}</span>
        ${checkinBadges(c)}${c.reviewed_at ? html`<span class="badge badge--good">Reviewed</span>` : ""}</li>`)}</ul>
    </section>`;
}

/* ---------------- Kiosk setup (staff) ---------------- */
router.get("/kiosk", requirePerm("schedule:write"), (req, res) => {
  const list = req.db.prepare("SELECT k.*, u.name AS by_name FROM checkin_kiosks k LEFT JOIN users u ON u.id = k.created_by ORDER BY k.revoked_at IS NOT NULL, k.created_at DESC").all();
  res.send(page(req, { title: "Check-in kiosk", active: "schedule", body: html`
    <div class="page-head"><div><h1>Front-desk check-in kiosk</h1><p>Turn an iPad (or any tablet) into a check-in station patients use in the lobby.</p></div>
      <a class="btn btn--sm" href="/ehr/checkins">Check-ins</a></div>
    <div class="grid grid--2">
      <section class="card stack">
        <h2>Set up this device</h2>
        <ol class="list">
          <li>Open this page <strong>on the iPad</strong> and sign in.</li>
          <li>Name it and tap <strong>Make this device a kiosk</strong>. You'll be signed out and the iPad shows the check-in screen.</li>
          <li>Lock it to that screen with iPad <strong>Guided Access</strong> (Settings → Accessibility → Guided Access, then triple-click the top button).</li>
        </ol>
        <form method="post" action="/ehr/kiosk" class="stack">${csrfField(req)}
          <label>Kiosk name <input name="name" maxlength="60" placeholder="Front desk iPad" required></label>
          <button class="btn btn--primary" type="submit">Make this device a kiosk</button>
        </form>
        <p class="hint">Between patients the kiosk resets itself after ${KIOSK_IDLE_SECONDS} seconds without a touch, and right after each check-in, so the next person never sees the previous one's screen.</p>
      </section>
      <section class="card"><h2>Kiosks</h2>
        ${list.length ? html`<ul class="list-plain">${list.map((k) => html`<li class="row"><strong>${k.name}</strong>
          ${k.revoked_at ? html`<span class="badge badge--muted">Turned off</span>` : html`<span class="badge badge--good">Active</span>`}
          <span class="muted small">set up ${fmtTimestamp(k.created_at)}${k.by_name ? ` by ${k.by_name}` : ""}${k.last_used_at ? ` · last used ${fmtTimestamp(k.last_used_at)}` : ""}</span>
          ${k.revoked_at ? "" : html`<form class="inline-form" method="post" action="/ehr/kiosk/${k.id}/revoke" data-confirm="Turn off this kiosk? It will stop working until set up again.">${csrfField(req)}<button class="btn btn--sm btn--ghost" type="submit">Turn off</button></form>`}</li>`)}</ul>`
          : html`<p class="muted">No kiosks yet.</p>`}
      </section>
    </div>` }));
});

router.post("/kiosk", requirePerm("schedule:write"), (req, res) => {
  const name = String((req.body || {}).name || "").trim().slice(0, 60) || "Front desk";
  const token = crypto.randomBytes(32).toString("base64url");
  const id = Number(req.db.prepare("INSERT INTO checkin_kiosks (name, token_hash, created_by) VALUES (?, ?, ?)").run(name, sha(token), req.user.id).lastInsertRowid);
  audit(req, "create", "checkin_kiosk", id, null, name);
  // Sign staff out on this device: the kiosk is used by patients.
  if (req.session) req.db.prepare("DELETE FROM sessions WHERE id = ?").run(req.session.id);
  const sec = secureCookie(req) ? "; Secure" : "";
  res.append("Set-Cookie", `ehr_sid=; Path=/; HttpOnly; SameSite=Strict${sec}; Max-Age=0`);
  res.append("Set-Cookie", `${KIOSK_COOKIE}=${token}; Path=/checkin; HttpOnly; SameSite=Lax${sec}; Max-Age=${400 * 86400}`);
  res.redirect(303, "/checkin/kiosk");
});

router.post("/kiosk/:id/revoke", requirePerm("schedule:write"), (req, res) => {
  req.db.prepare("UPDATE checkin_kiosks SET revoked_at = datetime('now') WHERE id = ? AND revoked_at IS NULL").run(Number(req.params.id));
  audit(req, "update", "checkin_kiosk", Number(req.params.id), null, "turned off");
  req.flash("success", "Kiosk turned off.");
  res.redirect("/ehr/kiosk");
});

/** Printable lobby poster: a QR code that opens the check-in page. */
router.get("/checkins/poster", requirePerm("schedule:read"), (req, res) => {
  const url = `${publicBase(req)}/checkin`;
  const clinic = getClinic(req.db);
  const qr = require("../totp").qrSvg(url, { scale: 10, title: `QR code for ${url}` });
  res.send(page(req, { title: "Check-in poster", bare: true, body: html`
    <div class="print-toolbar no-print"><a class="btn btn--ghost btn--sm" href="/ehr/checkins">← Back</a>
      <button class="btn btn--primary btn--sm" type="button" data-print>Print poster</button></div>
    <article class="poster">
      <div class="poster__brand">${require("../views").brandMark(clinic, "brand-logo--lg")}<span>${clinic.name}</span></div>
      <h1>Check in with your phone</h1>
      <p class="poster__lede">Point your camera at the code and tap the link.</p>
      <div class="poster__qr">${raw(qr)}</div>
      <p class="poster__url">or go to <strong>${url}</strong></p>
      <p class="poster__foot">You'll need your last name and date of birth. Prefer paper? Please see the front desk.</p>
    </article>` }));
});

/** Admin summary of how patients get their link. */
function autoLinkCard(req) {
  const rc = require("../checkin-reminders").reminderConfig();
  const mc = mailer.mailConfig(), sc = sms.smsConfig();
  const kiosks = req.db.prepare("SELECT COUNT(*) AS n FROM checkin_kiosks WHERE revoked_at IS NULL").get().n;
  const on = rc.on && rc.base && (mc.enabled || sc.enabled);
  return html`<section class="card ci-ways">
    <div class="card__head"><h2>How patients get their check-in</h2><div class="row"><a class="btn btn--sm" href="/ehr/checkins/poster">Print lobby QR poster</a>${can(req.user, "schedule:write") ? html`<a class="btn btn--sm" href="/ehr/kiosk">Set up a kiosk</a>` : ""}</div></div>
    <div class="ci-ways__grid">
      <div><strong>Automatic link</strong><span class="badge badge--${on ? "good" : "muted"}">${on ? `On · ${rc.lead} min before` : "Off"}</span>
        <p class="small muted">${on ? `Sent by ${[mc.enabled && "email", sc.enabled && "text"].filter(Boolean).join(" or ")} using each patient's preferred contact.` : !rc.base ? "Needs EHR_PUBLIC_URL (your site address)." : rc.on ? "Set up email (Resend) or texting (Twilio) to turn this on." : "Turned off (EHR_CHECKIN_AUTO=0)."}</p></div>
      <div><strong>Email</strong><span class="badge badge--${mc.enabled ? "good" : "muted"}">${mc.enabled ? "Ready" : "Not set up"}</span></div>
      <div><strong>Text</strong><span class="badge badge--${sc.enabled ? "good" : "muted"}">${sc.enabled ? "Ready" : "Not set up"}</span>
        ${sc.enabled ? "" : html`<p class="small muted">Add TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and TWILIO_FROM in Render.</p>`}</div>
      <div><strong>Front-desk kiosk</strong><span class="badge badge--${kiosks ? "good" : "muted"}">${kiosks ? `${kiosks} active` : "None"}</span></div>
      <div><strong>Lobby page</strong><span class="badge badge--good">Always on</span><p class="small muted">${publicBase(req)}/checkin</p></div>
    </div>
  </section>`;
}

/** Check-in state of one appointment, for the roster. */
function rosterStatus(r) {
  if (r.status === "cancelled" || r.status === "late_cancel") return { key: "cancelled", label: "Cancelled", tone: "muted" };
  if (r.status === "no_show") return { key: "no_show", label: "No-show", tone: "bad" };
  if (r.completed_at || r.status === "checked_in" || r.status === "completed") return { key: "in", label: r.completed_at ? "Checked in" : "Checked in by staff", tone: "good" };
  if (r.started_at) return { key: "progress", label: "Checking in…", tone: "warn" };
  if (r.link_sent_via && r.link_sent_via.startsWith("failed")) return { key: "link", label: `Couldn't ${r.link_sent_via.endsWith("text") ? "text" : "email"} link`, tone: "bad" };
  if (r.link_sent_via) return { key: "link", label: `Link ${r.link_sent_via === "text" ? "texted" : "emailed"}`, tone: "info" };
  if (r.checkin_id) return { key: "link", label: "Link made", tone: "info" };
  return { key: "waiting", label: "Not here yet", tone: "muted" };
}

router.get("/checkins", requirePerm("schedule:read"), (req, res) => {
  const day = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.date || "")) ? String(req.query.date) : today();
  const mine = req.user.role === "clinician" && req.query.all !== "1";
  const rows = req.db.prepare(`SELECT a.id AS appt_id, a.start_at, a.end_at, a.type, a.modality, a.status, a.clinician_id, u.name AS clinician_name,
      p.id AS patient_id, p.first_name, p.last_name, p.preferred_name,
      c.id AS checkin_id, c.started_at, c.completed_at, c.link_sent_via, c.trt_visit_id, c.contact_changes, c.contact_applied, c.insurance_changed, c.reviewed_at, c.quick
    FROM appointments a JOIN patients p ON p.id = a.patient_id JOIN users u ON u.id = a.clinician_id LEFT JOIN checkins c ON c.appointment_id = a.id
    WHERE substr(a.start_at,1,10) = ? ${mine ? "AND a.clinician_id = ?" : ""}
    ORDER BY a.start_at, u.name, p.last_name`).all(day, ...(mine ? [req.user.id] : []));
  audit(req, "view", "checkins", null, null, day);
  const memberRow = (r, { single = false } = {}) => {
    const st = rosterStatus(r);
    return html`<li class="roster__row roster__row--${st.key}">
      ${single ? html`<span class="roster__time">${fmtTime(r.start_at)}</span>` : ""}
      <span class="roster__name">${r.checkin_id ? html`<a href="/ehr/checkins/${r.checkin_id}">${patientName(r)}</a>` : html`<a href="/ehr/appointments/${r.appt_id}">${patientName(r)}</a>`}</span>
      <span class="badge badge--${st.tone}">${st.label}</span>
      ${r.completed_at ? html`<span class="muted small">${fmtTimestamp(r.completed_at).replace(/^.*?\d{4},? /, "")}${r.quick ? " · one-tap" : ""}</span>` : ""}
      ${checkinBadges(r)}${r.reviewed_at ? html`<span class="badge badge--good">Reviewed</span>` : ""}
      ${single ? html`<span class="muted small roster__clin">${r.clinician_name}</span>` : ""}</li>`;
  };
  res.send(page(req, { title: "Check-ins", active: "schedule", body: html`
    <div class="page-head"><div><h1>Check-ins</h1><p>${fmtDate(day)}${mine ? " · your sessions" : ""} · patients check in at <strong>${publicBase(req)}/checkin</strong></p></div>
      <div class="row">${req.user.role === "clinician" ? html`<a class="btn btn--sm" href="/ehr/checkins?date=${day}${mine ? "&all=1" : ""}">${mine ? "Show everyone" : "Only mine"}</a>` : ""}<a class="btn btn--sm" href="/ehr/schedule">Schedule</a></div></div>
    ${autoLinkCard(req)}
    <h2 class="section-title">Appointments</h2>
    <section class="card">${rows.length ? html`<ul class="roster__list">${rows.map((r) => memberRow(r, { single: true }))}</ul>` : html`<p class="muted">No appointments.</p>`}</section>` }));
});

const FIELD_LABEL = { phone: "Phone", email: "Email", address_line1: "Street address", city: "City", state: "State", zip: "ZIP" };

router.get("/checkins/:id", requirePerm("schedule:read"), (req, res) => {
  const c = req.db.prepare(`${checkinSelect} WHERE c.id = ?`).get(Number(req.params.id));
  if (!c) return notFound(req, res, "Check-in");
  audit(req, "view", "checkin", c.id, c.patient_id);
  const ch = c.contact_changes ? JSON.parse(c.contact_changes) : null;
  const pt = req.db.prepare("SELECT * FROM patients WHERE id = ?").get(c.patient_id);
  const cards = req.db.prepare("SELECT id, category FROM patient_images WHERE patient_id = ? AND uploaded_by IS NULL AND category IN ('insurance_front','insurance_back') AND created_at >= ? ORDER BY id").all(c.patient_id, c.created_at.slice(0, 10));
  const canWrite = can(req.user, "patients:write");
  const prior = c.consent_at ? null : req.db.prepare("SELECT consent_name, consent_at FROM checkins WHERE patient_id = ? AND id <> ? AND consent_at IS NOT NULL ORDER BY consent_at DESC LIMIT 1").get(c.patient_id, c.id);
  res.send(page(req, { title: `Check-in · ${patientName(c)}`, active: "schedule", body: html`
    <div class="page-head"><div><h1>${patientName(c)}</h1><p>${fmtTime(c.start_at)} with ${c.clinician_name} · ${c.completed_at ? `checked in ${fmtTimestamp(c.completed_at)}` : "not finished"}</p></div>
      <div class="row"><a class="btn btn--sm" href="/ehr/patients/${c.patient_id}">Open chart</a><a class="btn btn--sm" href="/ehr/checkins">All check-ins</a></div></div>
    <div class="grid grid--2">
      <section class="card"><h2>Contact information</h2>
        ${ch ? html`<table class="table"><thead><tr><th>Field</th><th>On file</th><th>Patient says</th></tr></thead><tbody>
          ${Object.entries(ch).map(([k, v]) => html`<tr><td>${FIELD_LABEL[k] || k}</td><td>${pt[k] || html`<span class="muted">—</span>`}</td><td><strong>${v}</strong></td></tr>`)}</tbody></table>
          ${c.contact_applied ? html`<p class="badge badge--good">Applied to the chart</p>` : canWrite ? html`<form method="post" action="/ehr/checkins/${c.id}/apply-contact" style="margin-top:.75rem">${csrfField(req)}<button class="btn btn--primary btn--sm" type="submit">Update the chart</button></form>` : ""}`
          : html`<p class="muted">Patient confirmed their contact information is correct.</p>`}
      </section>
      <section class="card"><h2>Insurance</h2>
        ${c.insurance_changed ? html`<p><strong>New insurance:</strong> ${c.insurance_payer}${c.insurance_member_id ? ` · Member ID ${c.insurance_member_id}` : ""}${c.insurance_relation ? ` · Relationship to policyholder: ${O.labelFor(O.SUBSCRIBER_RELATIONSHIPS, c.insurance_relation).replace(/^\S+ · /, "")}` : ""}</p>
          ${cards.length ? html`<div class="row">${cards.map((img) => html`<a href="/ehr/patients/${c.patient_id}/photos/${img.id}" target="_blank" rel="noopener"><img class="ci-card-thumb" src="/ehr/patients/${c.patient_id}/photos/${img.id}" alt="${humanize(img.category)}"></a>`)}</div>` : html`<p class="muted">No card photos.</p>`}
          <p class="hint">Verify eligibility, then update the policy on the chart's Overview (Insurance).</p>`
          : c.insurance_changed === 0 ? html`<p class="muted">No change.</p>` : html`<p class="muted">Not answered.</p>`}
      </section>
      <section class="card" id="symptoms"><h2>Symptom scores</h2>${symptomReview(req, c)}</section>
      <section class="card"><h2>Consent</h2>
        ${c.consent_at ? html`<p>Signed by typing <strong>${c.consent_name}</strong> on ${fmtTimestamp(c.consent_at)}.</p>`
          : prior ? html`<p>On file: signed by <strong>${prior.consent_name}</strong> on ${fmtTimestamp(prior.consent_at)}${c.quick ? " (returning patient, one-tap check-in)" : ""}.</p>`
          : html`<p class="muted">Not signed.</p>`}
        ${c.reviewed_at ? html`<p class="badge badge--good">Reviewed</p>` : html`<form method="post" action="/ehr/checkins/${c.id}/reviewed">${csrfField(req)}<button class="btn btn--sm" type="submit">Mark reviewed</button></form>`}
      </section>
    </div>` }));
});

/** Symptom scores submitted at check-in, with the change from the patient's previous visit check. Clinical staff only. */
function symptomReview(req, c) {
  if (!c.trt_visit_id) return html`<p class="muted">${wantsSymptoms(req.db, c.patient_id) ? "Not answered at check-in." : "Not asked (no active TRT program)."}</p>`;
  if (!can(req.user, "clinical:read")) return html`<p class="muted">Submitted. Clinical staff can see the scores.</p>`;
  const { SYMPTOMS } = require("./trt");
  const v = req.db.prepare("SELECT * FROM trt_visits WHERE id = ?").get(c.trt_visit_id);
  if (!v) return html`<p class="muted">Not answered at check-in.</p>`;
  const prev = req.db.prepare(`SELECT * FROM trt_visits WHERE patient_id = ? AND id <> ? AND (visit_date < ? OR (visit_date = ? AND id < ?))
    AND (${SYMPTOMS.map((q) => `${q.key} IS NOT NULL`).join(" OR ")}) ORDER BY visit_date DESC, id DESC LIMIT 1`).get(v.patient_id, v.id, v.visit_date, v.visit_date, v.id);
  const change = (k) => {
    if (!prev || prev[k] == null || v[k] == null) return html`<span class="muted">—</span>`;
    const d = v[k] - prev[k];
    if (!d) return html`<span class="muted">No change</span>`;
    return html`<span class="badge badge--${d > 0 ? "good" : "warn"}">${d > 0 ? "▲ +" : "▼ "}${d}</span>`;
  };
  return html`<p class="muted small">0 = worst, 10 = best.${prev ? ` Change is from ${fmtDate(prev.visit_date)}.` : " No earlier scores to compare."}</p>
    <table class="table"><thead><tr><th scope="col">Symptom</th><th scope="col" class="num">Today</th><th scope="col" class="num">Last time</th><th scope="col">Change</th></tr></thead>
    <tbody>${SYMPTOMS.map((q) => html`<tr><td>${q.label}</td><td class="num"><strong>${v[q.key] ?? ""}</strong></td><td class="num">${prev && prev[q.key] != null ? prev[q.key] : ""}</td><td>${change(q.key)}</td></tr>`)}</tbody></table>
    <p><a href="/ehr/patients/${c.patient_id}/trt">Open the TRT tab</a></p>`;
}

router.post("/checkins/:id/apply-contact", requirePerm("patients:write"), (req, res) => {
  const c = req.db.prepare("SELECT * FROM checkins WHERE id = ?").get(Number(req.params.id));
  if (!c || !c.contact_changes) return notFound(req, res, "Check-in");
  const ch = JSON.parse(c.contact_changes);
  const cols = Object.keys(ch).filter((k) => FIELD_LABEL[k]);
  if (cols.length) {
    req.db.prepare(`UPDATE patients SET ${cols.map((k) => `${k} = ?`).join(", ")}, updated_at = datetime('now') WHERE id = ?`).run(...cols.map((k) => ch[k]), c.patient_id);
  }
  req.db.prepare("UPDATE checkins SET contact_applied = 1 WHERE id = ?").run(c.id);
  audit(req, "update", "patient", c.patient_id, c.patient_id, `from check-in: ${cols.join(",")}`);
  req.flash("success", "Chart updated with the patient's new contact information.");
  res.redirect(`/ehr/checkins/${c.id}`);
});

router.post("/checkins/:id/reviewed", requirePerm("schedule:read"), (req, res) => {
  const c = req.db.prepare("SELECT * FROM checkins WHERE id = ?").get(Number(req.params.id));
  if (!c) return notFound(req, res, "Check-in");
  req.db.prepare("UPDATE checkins SET reviewed_by = ?, reviewed_at = datetime('now') WHERE id = ?").run(req.user.id, c.id);
  audit(req, "update", "checkin", c.id, c.patient_id, "reviewed");
  res.redirect(`/ehr/checkins/${c.id}`);
});

module.exports = { router, clientRouter: publicRouter, dashboardCard, todaysCheckins, newToken, sha, resetRateLimit: () => attempts.clear() };
