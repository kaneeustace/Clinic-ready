"use strict";
/*
 * Website consult requests ("Request a consult").
 *   pageRouter   (mounted at /request, no session):  GET /request          the public form (and ?submitted=1 thank-you)
 *   publicRouter (mounted at /api, no session):      POST /api/appointment-requests
 *   router       (mounted at /ehr, login+CSRF):      GET /requests, GET/POST /requests/:id, POST /requests/:id/convert
 *
 * Column use (appointment_requests): service = main reason (dropdown), visit_preference = preferred time,
 * reason = optional free text, referral_source = how they heard about us.
 * Spam protection: per-IP rate limit, a hidden honeypot field, the global same-origin check, and length caps.
 */
const express = require("express");
const { requirePerm } = require("../auth");
const { audit } = require("../audit");
const { tx, nextMrn } = require("../db");
const { getClinic } = require("../clinic");
const { html, raw, page, csrfField, badge, select, notFound, humanize, fmtDate, fmtTimestamp, patientName, today } = require("../views");

/* ------------------------------------------------------------------ */
/* Shared helpers                                                      */
/* ------------------------------------------------------------------ */
const STATUSES = ["new", "contacted", "scheduled", "closed"];
const FILTERS = ["open", "new", "contacted", "scheduled", "closed", "all"];

// Allowed values for choice fields (hyphens normalized to underscores).
const CHOICES = {
  contact_method: ["phone", "text", "email"],
  ok_voicemail: ["yes", "no"],
  service: ["low_t_symptoms", "on_trt_transfer", "ed", "weight", "other"],
  visit_preference: ["weekday_morning", "weekday_afternoon", "weekday_evening", "saturday", "any_time"],
  referral_source: ["search", "social_media", "friend_family", "doctor", "podcast_radio", "ad", "other"],
};
// Labels for the public form and the staff inbox. Older rows may hold other values; those are humanized.
const LABELS = {
  contact_method: { phone: "Phone call", text: "Text message", email: "Email" },
  ok_voicemail: { yes: "Yes", no: "No" },
  service: {
    low_t_symptoms: "Low testosterone symptoms (low energy, low libido, fatigue)",
    on_trt_transfer: "Already on TRT and want to transfer care",
    ed: "Erectile dysfunction (ED)",
    weight: "Weight management",
    other: "Something else",
  },
  visit_preference: {
    weekday_morning: "Weekday mornings", weekday_afternoon: "Weekday afternoons", weekday_evening: "Weekday evenings",
    saturday: "Saturdays", any_time: "Any time",
  },
  referral_source: {
    search: "Online search", social_media: "Social media", friend_family: "Friend or family", doctor: "My doctor",
    podcast_radio: "Podcast or radio", ad: "Advertisement", other: "Other",
  },
};
const label = (col, v) => (v ? (LABELS[col] && LABELS[col][v]) || humanize(v) : "");
const SHORT_SERVICE = { low_t_symptoms: "Low T symptoms", on_trt_transfer: "TRT transfer", ed: "ED", weight: "Weight", other: "Other" };

// Max stored length per column.
const MAX = {
  first_name: 100, last_name: 100, preferred_name: 100, dob: 10, phone: 40, email: 254, contact_method: 20,
  ok_voicemail: 10, service: 40, visit_preference: 40, insurance: 200, reason: 1000, referral_source: 40,
};

// Form field name -> table column. Column names are accepted as aliases.
const FIELD_MAP = {
  first_name: "first_name", last_name: "last_name", preferred_name: "preferred_name",
  date_of_birth: "dob", dob: "dob",
  phone: "phone", email: "email", contact_method: "contact_method",
  voicemail_ok: "ok_voicemail", ok_voicemail: "ok_voicemail",
  main_reason: "service", service: "service",
  preferred_time: "visit_preference", visit_preference: "visit_preference",
  insurance_provider: "insurance", insurance: "insurance",
  reason: "reason", details: "reason",
  how_heard: "referral_source", referral_source: "referral_source",
};

const EMAIL_RE = /^[^\s@<>()[\],;:"]+@[^\s@<>()[\],;:"]+\.[A-Za-z]{2,}$/;

/** Coerce a submitted value to a trimmed string ('' for anything that isn't a string/number). */
function str(v) {
  if (typeof v === "number" && Number.isFinite(v)) v = String(v);
  if (typeof v !== "string") return "";
  return v.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").trim();
}
const truthy = (v) => v === true || ["yes", "on", "true", "1", "y", "checked"].includes(str(v).toLowerCase());

function validDate(ymd) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return false;
  const d = new Date(ymd + "T12:00:00Z");
  return !isNaN(d) && d.toISOString().slice(0, 10) === ymd;
}

/** Validate a 'YYYY-MM-DD' date of birth. Returns error message or null. */
function dobError(dob) {
  if (!validDate(dob)) return "Please enter a valid date of birth.";
  if (dob > today() || dob < "1900-01-01") return "Please enter a valid date of birth.";
  return null;
}

/** Map + validate a public submission. Returns { values, fields } (fields = errors). */
function parseSubmission(body) {
  const values = {};
  for (const col of Object.keys(MAX)) values[col] = "";
  for (const [field, col] of Object.entries(FIELD_MAP)) {
    if (!(field in body)) continue;
    const v = str(body[field]);
    if (v && !values[col]) values[col] = v;
  }
  // Insurance: a payer from the list, or "Other" with the name typed in insurance_other.
  if (/^(other|__other)$/i.test(values.insurance)) values.insurance = str(body.insurance_other) || "Other";
  else if (!values.insurance && str(body.insurance_other)) values.insurance = str(body.insurance_other);
  const fields = {};
  const tooLong = (col, lbl) => { if (values[col].length > MAX[col]) fields[col] = `${lbl} must be ${MAX[col]} characters or fewer.`; };

  if (!values.first_name) fields.first_name = "First name is required."; else tooLong("first_name", "First name");
  if (!values.last_name) fields.last_name = "Last name is required."; else tooLong("last_name", "Last name");
  tooLong("preferred_name", "Preferred name");
  if (!values.phone && !values.email) {
    fields.phone = "Please provide a phone number or email address.";
    fields.email = "Please provide a phone number or email address.";
  }
  if (values.phone) {
    const digits = values.phone.replace(/\D/g, "");
    if (values.phone.length > MAX.phone || digits.length < 7 || digits.length > 15 || !/^[\d\s()+.\-x#ext]+$/i.test(values.phone)) {
      fields.phone = "Please enter a valid phone number.";
    }
  }
  if (values.email && (values.email.length > MAX.email || !EMAIL_RE.test(values.email))) {
    fields.email = "Please enter a valid email address.";
  }
  if (values.dob) { const e = dobError(values.dob); if (e) fields.dob = e; }
  for (const [col, allowed] of Object.entries(CHOICES)) {
    if (!values[col]) continue;
    const norm = values[col].toLowerCase().replace(/-/g, "_");
    if (allowed.includes(norm)) values[col] = norm; else fields[col] = "Please choose a valid option.";
  }
  if (!values.service && !fields.service) fields.service = "Please choose the main reason for your visit.";
  tooLong("insurance", "Insurance");
  tooLong("reason", "Details");
  if (!truthy(body.consent)) fields.consent = "Please confirm you understand this form is not for emergencies and agree to be contacted.";

  // Cap lengths defensively and store empty strings as NULL.
  for (const col of Object.keys(values)) values[col] = values[col] ? values[col].slice(0, MAX[col]) : null;
  return { values, fields };
}

/* ------------------------------------------------------------------ */
/* Rate limit (in memory, per IP)                                     */
/* ------------------------------------------------------------------ */
const RATE_MAX = 5;
const RATE_WINDOW_MS = 10 * 60 * 1000;
const hits = new Map();

function rateLimited(ip) {
  const now = Date.now();
  if (hits.size > 10000) {
    for (const [k, list] of hits) if (!list.some((t) => now - t < RATE_WINDOW_MS)) hits.delete(k);
  }
  const list = (hits.get(ip) || []).filter((t) => now - t < RATE_WINDOW_MS);
  if (list.length >= RATE_MAX) { hits.set(ip, list); return true; }
  list.push(now);
  hits.set(ip, list);
  return false;
}
function resetRateLimit() { hits.clear(); }

/* ------------------------------------------------------------------ */
/* Public form page                                                    */
/* ------------------------------------------------------------------ */
const THANKS_URL = "/request?submitted=1";

function optionList(col, value, placeholder) {
  return html`<option value="">${placeholder}</option>${CHOICES[col].map((v) => html`<option value="${v}" ${v === value ? raw("selected") : ""}>${LABELS[col][v]}</option>`)}`;
}

/** The public "Request a consult" page. values/fields re-populate the form after a validation error. */
function requestPage(req, res, { values = {}, fields = {}, notice = null } = {}, status = 200) {
  const clinic = getClinic(req.db);
  const v = (k) => values[k] || "";
  const err = (k) => (fields[k] ? html`<span class="error-text" id="${k}-err">${fields[k]}</span>` : "");
  const inv = (k) => (fields[k] ? raw(`aria-invalid="true" aria-describedby="${k}-err"`) : "");
  const thanks = req.query && req.query.submitted === "1" && !Object.keys(fields).length && !notice;
  const body = thanks ? html`
      <div class="ci__done" aria-hidden="true">✓</div>
      <h1>Thanks. We got your request.</h1>
      <p>Someone from ${clinic.name} will contact you, usually within one business day.</p>
      <p class="muted">If this is an emergency, call 911.</p>` : html`
      <h1>Request a consult</h1>
      <p>Low energy, low libido, already on testosterone, ED or weight concerns? Tell us how to reach you and we'll set up a consult.</p>
      ${notice ? html`<div class="alert alert--warn" role="alert">${notice}</div>` : ""}
      ${Object.keys(fields).length ? html`<div class="alert alert--error" role="alert">Please check the highlighted fields.</div>` : ""}
      <form method="post" action="/api/appointment-requests" class="stack" novalidate>
        <div class="form-grid">
          <label>First name <input name="first_name" value="${v("first_name")}" maxlength="100" autocomplete="given-name" required ${inv("first_name")}>${err("first_name")}</label>
          <label>Last name <input name="last_name" value="${v("last_name")}" maxlength="100" autocomplete="family-name" required ${inv("last_name")}>${err("last_name")}</label>
          <label>Phone <input type="tel" name="phone" value="${v("phone")}" maxlength="40" autocomplete="tel" ${inv("phone")}>${err("phone")}</label>
          <label>Email <input type="email" name="email" value="${v("email")}" maxlength="254" autocomplete="email" ${inv("email")}>${err("email")}</label>
          <label>Best way to reach you <select name="contact_method" ${inv("contact_method")}>${optionList("contact_method", v("contact_method"), "No preference")}</select>${err("contact_method")}</label>
          <label>Preferred time <select name="preferred_time" ${inv("visit_preference")}>${optionList("visit_preference", v("visit_preference"), "No preference")}</select>${err("visit_preference")}</label>
        </div>
        <label class="check"><input type="checkbox" name="voicemail_ok" value="yes" ${v("ok_voicemail") === "yes" ? raw("checked") : ""}> OK to leave a voicemail</label>
        <label>Main reason for your visit <select name="service" required ${inv("service")}>${optionList("service", v("service"), "Choose one…")}</select>${err("service")}</label>
        <label>Anything else we should know? <span class="hint">Optional. Please don't include detailed medical history here.</span>
          <textarea name="reason" maxlength="1000" rows="3" ${inv("reason")}>${v("reason")}</textarea>${err("reason")}</label>
        <label>How did you hear about us? <select name="how_heard" ${inv("referral_source")}>${optionList("referral_source", v("referral_source"), "Choose one (optional)…")}</select>${err("referral_source")}</label>
        <div class="visually-hidden" aria-hidden="true"><label>Website <input name="website" tabindex="-1" autocomplete="off"></label></div>
        <label class="check"><input type="checkbox" name="consent" value="yes" required ${inv("consent")}> I understand this form is not for emergencies, and I agree to be contacted about my request.</label>${err("consent")}
        <button class="btn btn--primary ci__btn" type="submit">Send request</button>
      </form>
      <p class="muted small">In an emergency, call 911.${clinic.phone ? html` Questions? Call us at ${clinic.phone}.` : ""}</p>`;
  res.status(status).set("Cache-Control", "no-store").set("X-Robots-Tag", "noindex").send(page(req, {
    title: thanks ? "Request received" : "Request a consult",
    bare: true,
    body: html`<div class="ci"><header class="ci__head">${require("../views").brandMark(clinic)}<span>${clinic.name}</span></header>
      <main class="ci__card">${body}</main></div>`,
  }));
}

const pageRouter = express.Router();
pageRouter.get("/", (req, res) => requestPage(req, res));

/* ------------------------------------------------------------------ */
/* Public API                                                         */
/* ------------------------------------------------------------------ */
const publicRouter = express.Router();

publicRouter.post("/appointment-requests", (req, res) => {
  const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
  // A plain HTML form post (no JS) gets redirects/HTML; fetch/XHR callers get JSON.
  const htmlForm = req.is("application/x-www-form-urlencoded") && req.accepts(["json", "html"]) === "html"
    && !String(req.get("accept") || "").includes("application/json");

  if (rateLimited(req.ip || "unknown")) {
    if (htmlForm) return requestPage(req, res, { notice: "We've received several requests from your connection. Please wait a few minutes, or call us." }, 429);
    return res.status(429).json({ error: "rate_limited" });
  }

  // Honeypot: bots fill the hidden `website` field. Pretend success, store nothing.
  if (str(body.website)) {
    if (htmlForm) return res.redirect(303, THANKS_URL);
    return res.status(200).json({ ok: true });
  }

  const { values, fields } = parseSubmission(body);
  if (Object.keys(fields).length) {
    if (htmlForm) return requestPage(req, res, { values: Object.fromEntries(Object.entries(values).map(([k, x]) => [k, x || ""])), fields }, 400);
    return res.status(400).json({ error: "validation", fields });
  }

  const info = req.db.prepare(`INSERT INTO appointment_requests (first_name, last_name, preferred_name, dob, phone, email,
    contact_method, ok_voicemail, service, visit_preference, insurance, reason, referral_source, ip)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    values.first_name, values.last_name, values.preferred_name, values.dob, values.phone, values.email,
    values.contact_method, values.ok_voicemail, values.service, values.visit_preference,
    values.insurance, values.reason, values.referral_source, req.ip || null);
  audit(req, "create", "appointment_request", Number(info.lastInsertRowid), null, "website submission");

  if (htmlForm) return res.redirect(303, THANKS_URL);
  res.status(201).json({ ok: true });
});

/* ------------------------------------------------------------------ */
/* Staff UI                                                           */
/* ------------------------------------------------------------------ */
const router = express.Router();
router.use("/requests", requirePerm("requests:manage"));

/** '2 days ago' for a UTC SQLite timestamp. */
function timeAgo(utc) {
  const d = new Date(String(utc).replace(" ", "T") + "Z");
  if (isNaN(d)) return "";
  const s = Math.max(0, Math.floor((Date.now() - d.getTime()) / 1000));
  const units = [["year", 31536000], ["month", 2592000], ["week", 604800], ["day", 86400], ["hour", 3600], ["minute", 60]];
  for (const [name, secs] of units) {
    const n = Math.floor(s / secs);
    if (n >= 1) return `${n} ${name}${n === 1 ? "" : "s"} ago`;
  }
  return "just now";
}

const display = (v) => (v === null || v === undefined || v === "" ? html`<span class="muted">Not provided</span>` : v);
const fullName = (r) => `${r.first_name} ${r.last_name}${r.preferred_name ? ` (${r.preferred_name})` : ""}`;

function loadRequest(req) {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return null;
  return req.db.prepare("SELECT * FROM appointment_requests WHERE id = ?").get(id) || null;
}

/** Existing patients that may be the same person. Each row carries `reasons`. */
function findDuplicates(db, r) {
  const out = new Map();
  const add = (rows, why) => rows.forEach((p) => {
    if (!out.has(p.id)) out.set(p.id, { ...p, reasons: [] });
    out.get(p.id).reasons.push(why);
  });
  const cols = "id, mrn, first_name, last_name, preferred_name, dob, phone, email, status";
  if (r.dob) {
    add(db.prepare(`SELECT ${cols} FROM patients WHERE lower(first_name) = lower(?) AND lower(last_name) = lower(?) AND dob = ?`)
      .all(r.first_name, r.last_name, r.dob), "Name and date of birth");
  }
  const digits = String(r.phone || "").replace(/\D/g, "");
  if (digits.length >= 7) {
    const last10 = digits.slice(-10);
    add(db.prepare(`SELECT ${cols} FROM patients WHERE phone IS NOT NULL AND
      substr(replace(replace(replace(replace(replace(replace(phone, ' ', ''), '-', ''), '(', ''), ')', ''), '.', ''), '+', ''), -10) = ?`)
      .all(last10), "Phone");
  }
  if (r.email) {
    add(db.prepare(`SELECT ${cols} FROM patients WHERE email IS NOT NULL AND lower(email) = lower(?)`).all(r.email), "Email");
  }
  return [...out.values()].slice(0, 25);
}

router.get("/requests", (req, res) => {
  const status = FILTERS.includes(req.query.status) ? req.query.status : "open";
  const where = status === "all" ? "" : status === "open" ? "WHERE status IN ('new','contacted')" : "WHERE status = ?";
  const rows = req.db.prepare(`SELECT id, first_name, last_name, preferred_name, service, visit_preference, referral_source, status, patient_id, created_at
    FROM appointment_requests ${where} ORDER BY created_at DESC, id DESC LIMIT 500`)
    .all(...(where.includes("?") ? [status] : []));
  const counts = Object.fromEntries(req.db.prepare("SELECT status, COUNT(*) AS n FROM appointment_requests GROUP BY status").all().map((x) => [x.status, x.n]));
  audit(req, "view", "appointment_request", null, null, `list status=${status} count=${rows.length}`);

  const filterLabel = { open: "Open (new + contacted)", all: "All" };
  res.send(page(req, {
    title: "Consult requests",
    active: "requests",
    body: html`
      <div class="page-head"><h1>Consult requests</h1>
        <span class="muted">${counts.new || 0} new · ${counts.contacted || 0} contacted</span></div>
      <section class="card">
        <form method="get" action="/ehr/requests" class="row" aria-label="Filter requests">
          <label for="status">Status ${select("status", FILTERS.map((f) => ({ value: f, label: filterLabel[f] || humanize(f) })), status)}</label>
          <button class="btn btn--sm" type="submit">Filter</button>
        </form>
      </section>
      <section class="card">
        ${rows.length ? html`
          <div class="table-wrap"><table class="table">
            <thead><tr><th>Received</th><th>Name</th><th>Reason</th><th>Preferred time</th><th>Status</th></tr></thead>
            <tbody>${rows.map((r) => html`
              <tr>
                <td><span title="${fmtTimestamp(r.created_at)}">${timeAgo(r.created_at)}</span></td>
                <td><a href="/ehr/requests/${r.id}">${r.last_name}, ${r.first_name}${r.preferred_name ? ` (${r.preferred_name})` : ""}</a>
                  ${r.patient_id ? html` <span class="pill">Linked</span>` : ""}</td>
                <td>${SHORT_SERVICE[r.service] || label("service", r.service)}</td>
                <td>${label("visit_preference", r.visit_preference)}</td>
                <td>${badge(r.status)}</td>
              </tr>`)}</tbody>
          </table></div>` : html`<p class="muted">No requests match this filter.</p>`}
      </section>`,
  }));
});

function renderDetail(req, r, { error, status = 200 } = {}, res) {
  const dups = findDuplicates(req.db, r);
  const linked = r.patient_id ? req.db.prepare("SELECT id, mrn, first_name, last_name, preferred_name FROM patients WHERE id = ?").get(r.patient_id) : null;
  const handler = r.handled_by ? req.db.prepare("SELECT name FROM users WHERE id = ?").get(r.handled_by) : null;
  audit(req, "view", "appointment_request", r.id, r.patient_id || null);

  const row = (k, v) => html`<tr><th scope="row">${k}</th><td>${display(v)}</td></tr>`;
  res.status(status).send(page(req, {
    title: "Consult request",
    active: "requests",
    body: html`
      <div class="page-head">
        <h1>${fullName(r)}</h1>
        <div class="row">${badge(r.status)} <a class="btn btn--sm" href="/ehr/requests">Back to requests</a></div>
      </div>
      ${error ? html`<div class="alert alert--error" role="alert">${error}</div>` : ""}
      <div class="grid grid--2">
        <section class="card">
          <h2>Request</h2>
          <table class="table"><tbody>
            ${row("Received", `${fmtTimestamp(r.created_at)} (${timeAgo(r.created_at)})`)}
            ${row("First name", r.first_name)}
            ${row("Last name", r.last_name)}
            ${row("Preferred name", r.preferred_name)}
            ${row("Date of birth", r.dob ? fmtDate(r.dob) : null)}
            ${row("Phone", r.phone)}
            ${row("Email", r.email)}
            ${row("Best way to reach", label("contact_method", r.contact_method))}
            ${row("OK to leave voicemail", label("ok_voicemail", r.ok_voicemail))}
            ${row("Main reason", label("service", r.service))}
            ${row("Preferred time", label("visit_preference", r.visit_preference))}
            ${r.insurance ? row("Insurance", r.insurance) : ""}
            ${row("How they heard", label("referral_source", r.referral_source))}
            <tr><th scope="row">Details</th><td>${r.reason ? html`<div class="prewrap">${r.reason}</div>` : display(null)}</td></tr>
            ${row("Last handled by", handler ? handler.name : null)}
          </tbody></table>
        </section>
        <div>
          <section class="card">
            <h2>Update</h2>
            <form method="post" action="/ehr/requests/${r.id}" class="stack">
              ${csrfField(req)}
              <label for="status">Status ${select("status", STATUSES, r.status)}</label>
              <label for="staff_notes">Staff notes <span class="hint">Scheduling and outreach notes only. Not clinical documentation.</span>
                <textarea id="staff_notes" name="staff_notes" maxlength="5000">${r.staff_notes || ""}</textarea></label>
              <div class="form-actions"><button class="btn btn--primary" type="submit">Save</button></div>
            </form>
          </section>
          <section class="card" id="convert">
            <h2>Patient record</h2>
            ${linked ? html`
              <p>Linked to <a href="/ehr/patients/${linked.id}">${patientName(linked)}</a> (MRN ${linked.mrn}).</p>` : html`
              <h3>Possible existing patients</h3>
              ${dups.length ? html`
                <div class="table-wrap"><table class="table">
                  <thead><tr><th>Patient</th><th>DOB</th><th>Matched on</th><th></th></tr></thead>
                  <tbody>${dups.map((p) => html`
                    <tr>
                      <td><a href="/ehr/patients/${p.id}">${patientName(p)}</a><br><span class="muted small">MRN ${p.mrn}</span></td>
                      <td>${fmtDate(p.dob)}</td>
                      <td>${p.reasons.join(", ")}</td>
                      <td><form method="post" action="/ehr/requests/${r.id}/convert" class="inline-form">
                        ${csrfField(req)}<input type="hidden" name="patient_id" value="${p.id}">
                        <button class="btn btn--sm" type="submit">Link to this patient</button></form></td>
                    </tr>`)}</tbody>
                </table></div>` : html`<p class="muted">No existing patients match this name and date of birth, phone, or email.</p>`}
              <h3>Create a new patient</h3>
              <form method="post" action="/ehr/requests/${r.id}/convert" class="stack">
                ${csrfField(req)}
                ${r.dob ? html`<input type="hidden" name="dob" value="${r.dob}">
                  <p class="muted">A new chart will be created with the name, date of birth and contact details from this request.</p>` : html`
                  <label for="dob">Date of birth <span class="hint">Required to create a chart. Confirm it with the person.</span>
                    <input type="date" id="dob" name="dob" required max="${today()}"></label>`}
                <div class="form-actions"><button class="btn btn--primary" type="submit">Create patient</button></div>
              </form>`}
          </section>
        </div>
      </div>`,
  }));
}

router.get("/requests/:id", (req, res) => {
  const r = loadRequest(req);
  if (!r) return notFound(req, res, "Request");
  renderDetail(req, r, {}, res);
});

router.post("/requests/:id", (req, res) => {
  const r = loadRequest(req);
  if (!r) return notFound(req, res, "Request");
  const body = req.body || {};
  const status = STATUSES.includes(body.status) ? body.status : null;
  if (!status) {
    req.flash("error", "Choose a valid status.");
    return res.redirect(`/ehr/requests/${r.id}`);
  }
  const notes = str(body.staff_notes).slice(0, 5000) || null;
  req.db.prepare(`UPDATE appointment_requests SET status = ?, staff_notes = ?, handled_by = ?, updated_at = datetime('now') WHERE id = ?`)
    .run(status, notes, req.user.id, r.id);
  const changed = [];
  if (status !== r.status) changed.push(`status ${r.status}->${status}`);
  if ((notes || null) !== (r.staff_notes || null)) changed.push("staff_notes");
  audit(req, "update", "appointment_request", r.id, r.patient_id || null, changed.join("; ") || "no changes");
  req.flash("success", "Request updated.");
  res.redirect(`/ehr/requests/${r.id}`);
});

router.post("/requests/:id/convert", (req, res) => {
  const r = loadRequest(req);
  if (!r) return notFound(req, res, "Request");
  if (r.patient_id) {
    req.flash("info", "This request is already linked to a patient.");
    return res.redirect(`/ehr/patients/${r.patient_id}`);
  }
  const body = req.body || {};
  const nextStatus = r.status === "new" ? "contacted" : r.status;

  // Link to an existing patient.
  if (str(body.patient_id)) {
    const pid = Number(str(body.patient_id));
    const p = Number.isInteger(pid) && pid > 0 ? req.db.prepare("SELECT id FROM patients WHERE id = ?").get(pid) : null;
    if (!p) return renderDetail(req, r, { error: "That patient could not be found.", status: 400 }, res);
    tx(req.db, () => {
      req.db.prepare(`UPDATE appointment_requests SET patient_id = ?, status = ?, handled_by = ?, updated_at = datetime('now') WHERE id = ?`)
        .run(p.id, nextStatus, req.user.id, r.id);
      audit(req, "update", "appointment_request", r.id, p.id, "linked to existing patient");
    });
    req.flash("success", "Request linked to the existing patient.");
    return res.redirect(`/ehr/patients/${p.id}`);
  }

  // Create a new patient.
  const dob = str(body.dob) || r.dob || "";
  if (!dob) return renderDetail(req, r, { error: "Enter the date of birth to create a patient.", status: 400 }, res);
  const err = dobError(dob);
  if (err) return renderDetail(req, r, { error: err, status: 400 }, res);

  const preferred = CHOICES.contact_method.includes(r.contact_method) ? r.contact_method : null;
  const patientId = tx(req.db, () => {
    const mrn = nextMrn(req.db);
    const info = req.db.prepare(`INSERT INTO patients (mrn, first_name, last_name, preferred_name, dob, phone, email, preferred_contact, ok_voicemail)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(mrn, r.first_name, r.last_name, r.preferred_name || null, dob,
      r.phone || null, r.email || null, preferred, r.ok_voicemail === "yes" ? 1 : 0);
    const id = Number(info.lastInsertRowid);
    req.db.prepare(`UPDATE appointment_requests SET patient_id = ?, dob = COALESCE(dob, ?), status = ?, handled_by = ?, updated_at = datetime('now') WHERE id = ?`)
      .run(id, dob, nextStatus, req.user.id, r.id);
    audit(req, "create", "patient", id, id, `from appointment_request ${r.id}`);
    audit(req, "update", "appointment_request", r.id, id, "converted to new patient");
    return id;
  });
  req.flash("success", "Patient created from the request.");
  res.redirect(`/ehr/patients/${patientId}`);
});

module.exports = { router, publicRouter, pageRouter, requestPage, __resetRateLimit: resetRateLimit, parseSubmission, findDuplicates, CHOICES, LABELS };
