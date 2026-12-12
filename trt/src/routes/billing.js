"use strict";
/*
 * Billing: charges, payments, fee schedule, patient ledger and superbills for a TRT / men's health clinic.
 *   billing:read  -> view (admin, billing, clinician, frontdesk)
 *   billing:write -> change (admin, billing)
 *   admin         -> edit the fee schedule
 *
 * TRT specifics: injection doses from the dose log (trt_doses) become 96372 plus the drug J-code (units = mg) with one
 * click; same-day coding checks (99211 with 96372, modifier 25, telehealth modifiers, JW/JZ); placeholder TRT fees load
 * when the fee schedule is empty.
 */
const express = require("express");
const { tx } = require("../db");
const { audit } = require("../audit");
const { requirePerm } = require("../auth");
const { can } = require("../permissions");
const {
  html, raw, page, chartPage, notFound, csrfField, select, badge, getPatient, patientName,
  today, nowLocal, addDays, fmtDate, money, parseMoney, humanize,
} = require("../views");
const O = require("../options");
const { ICD10_COMMON } = require("./patients");
const { MEDICATIONS } = require("./trt");

const router = express.Router();
const read = requirePerm("billing:read");
const write = requirePerm("billing:write");

const STATUSES = ["unbilled", "billed", "paid", "denied", "void"];
const TRANSITIONS = {
  unbilled: ["billed", "void"],
  billed: ["paid", "denied", "void"],
  denied: ["billed", "void"],
  paid: ["void"],
  void: [],
};
const TRANSITION_LABEL = { billed: "Mark billed", paid: "Mark paid", denied: "Mark denied", void: "Void" };
const METHODS = O.PAYMENT_METHODS.map((m) => m.value);
const METHOD_LABEL = { ...Object.fromEntries(O.PAYMENT_METHODS.map((m) => [m.value, m.label])), adjustment: "Adjustment (credit)" };
const ICD_COMMON_LIST = ICD10_COMMON.map(([code, desc]) => ({ value: code, label: `${code} · ${desc}` }));
const PAGE_SIZE = 50;
const CPT_RE = /^(\d{4}[0-9A-Z]|[A-Z]\d{4})$/; // CPT (99213, 0591T) or HCPCS Level II (J1071, S0189)
const ICD_RE = /^[A-Z][0-9][0-9A-Z](\.[0-9A-Z]{1,4})?$/;
const MODIFIER_RE = /^[0-9A-Z]{2}$/;
const MAX_MODIFIERS = 4;

/** Office/outpatient E/M codes (new 99202-99205, established 99211-99215). */
const OFFICE_EM_RE = /^992(0[2-5]|1[1-5])$/;
/** Drug codes billed per mg: J-codes, and S0189 (testosterone pellets, billed per pellet). */
const isDrugCode = (cpt) => /^J\d{4}$/.test(String(cpt || "")) || cpt === "S0189";
const maxUnits = (cpt) => (isDrugCode(cpt) ? 9999 : 10);
const INJECTION = "96372";

/** Place-of-service codes (shared list in src/options.js). */
const POS_OPTIONS = O.POS;
const POS_CODES = O.flat(POS_OPTIONS).map((o) => String(o.value));
const MODIFIER_SLOTS = [1, 2, 3, 4]; // charge form: one dropdown per modifier position (MAX_MODIFIERS)

/* ---------------- default fees ---------------- */
const CODE_DESC = new Map(O.flat(O.TRT_CODES).map((o) => [o.value, o.description]));
/**
 * Placeholder fees in cents, loaded only when the fee schedule is empty. PLACEHOLDERS: replace them with the clinic's own
 * prices under Billing -> Fee schedule. Drug codes are per unit (J-codes per 1 mg; S0189 per 75 mg pellet).
 */
const DEFAULT_FEES = [
  ["99202", 9000], ["99203", 13000], ["99204", 20000], ["99205", 26000],
  ["99211", 3000], ["99212", 7000], ["99213", 11000], ["99214", 16000], ["99215", 22000],
  ["96372", 3000], ["J1071", 10], ["J3121", 10], ["J3145", 30], ["S0189", 4000], ["11980", 25000],
  ["36415", 1500], ["85014", 1000], ["85018", 1000], ["85025", 1500], ["84403", 5000], ["84402", 6000], ["84153", 4000],
  ["82670", 5000], ["80053", 2500], ["80061", 3000], ["83036", 2000], ["84443", 3000], ["83001", 3500], ["83002", 3500], ["84270", 5000],
  ["98000", 9000], ["98001", 13000], ["98002", 20000], ["98003", 26000], ["98004", 7000], ["98005", 11000], ["98006", 16000], ["98007", 22000],
  ["98008", 8000], ["98009", 12000], ["98010", 18000], ["98011", 24000], ["98012", 6000], ["98013", 10000], ["98014", 15000], ["98015", 20000],
].map(([cpt, fee]) => ({ cpt_code: cpt, description: CODE_DESC.get(cpt) || cpt, fee_cents: fee }));

/** Load DEFAULT_FEES when the fee schedule is empty (a new clinic). Returns how many codes were added. */
function ensureDefaultFees(db) {
  if (db.prepare("SELECT COUNT(*) AS n FROM fee_schedule").get().n > 0) return 0;
  const ins = db.prepare("INSERT OR IGNORE INTO fee_schedule (cpt_code, description, fee_cents, active) VALUES (?, ?, ?, 1)");
  tx(db, () => DEFAULT_FEES.forEach((f) => ins.run(f.cpt_code, f.description, f.fee_cents)));
  return DEFAULT_FEES.length;
}

/* ---------------- modifiers ---------------- */
/** Split a stored/entered modifier string ("95 25", "95,25", "95-25") into a list. */
const parseModifiers = (s) => String(s || "").toUpperCase().split(/[\s,;\-]+/).map((x) => x.trim()).filter(Boolean);
/**
 * Modifiers from a charge form body: the dropdown slots modifier_1..modifier_4 (in order), plus the older
 * free-text field (`modifier`, or `modifiers`) still accepted from older forms and API-style posts.
 * Returns the space-separated string that is validated and stored.
 */
function modifiersFromBody(b) {
  const slots = MODIFIER_SLOTS.map((i) => String((b && b[`modifier_${i}`]) ?? "").trim().slice(0, 10)).filter(Boolean);
  const text = String((b && (b.modifier ?? b.modifiers)) ?? "").trim().slice(0, 40);
  return [...slots, ...parseModifiers(text)].join(" ").toUpperCase();
}
const modSuffix = (m) => { const l = parseModifiers(m); return l.length ? `-${l.join("-")}` : ""; };

function noteContent(note) {
  if (!note) return {};
  try { const c = JSON.parse(note.content || "{}"); return c && typeof c === "object" ? c : {}; } catch { return {}; }
}
const hhmm = (t) => (/^\d{1,2}:\d{2}$/.test(String(t || "")) ? Number(t.split(":")[0]) * 60 + Number(t.split(":")[1]) : null);
/** Documented minutes: the note's session start/end, else the appointment's scheduled length. */
function minutesFor(note, appt) {
  const c = noteContent(note);
  const a = hhmm(c.session_start), b = hhmm(c.session_end);
  if (a !== null && b !== null && b > a) return b - a;
  if (appt) {
    const mins = (new Date(appt.end_at + ":00Z") - new Date(appt.start_at + ":00Z")) / 60000;
    if (mins > 0) return mins;
  }
  return null;
}

/** Suggested modifiers: 95 on an office E/M code for a telehealth visit. Returns { modifiers, notes }. */
function suggestModifiers({ cpt = "", appt = null } = {}) {
  if (appt && appt.modality === "telehealth" && OFFICE_EM_RE.test(String(cpt || ""))) {
    return { modifiers: ["95"], notes: ["95: office visit done by audio-video telehealth."] };
  }
  return { modifiers: [], notes: [] };
}

/**
 * Coding checks for one charge. `sameDay` is the patient's other non-void charges on the date of service
 * ([{ cpt_code, modifier }]). Returns { errors: {field: msg}, warnings: [msg], units }.
 */
function checkChargeRules({ cpt = "", modifiers = [], units = null, appt = null, sameDay = [] } = {}) {
  const errors = {}, warnings = [];
  const has = (m) => modifiers.includes(m);
  if (has("JW") && has("JZ")) errors.modifier = "Use JW (some drug discarded) or JZ (none discarded), not both.";
  else if ((has("JW") || has("JZ")) && !isDrugCode(cpt)) errors.modifier = "JW and JZ go only on drug codes (J-codes).";
  else if (has("95") && has("93")) errors.modifier = "Use 95 (audio-video) or 93 (audio-only), not both.";

  const others = sameDay.map((c) => ({ cpt: c.cpt_code, mods: parseModifiers(c.modifier) }));
  const codes = [cpt, ...others.map((o) => o.cpt)];
  if (codes.includes("99211") && codes.includes(INJECTION)) {
    warnings.push("99211 and 96372 on the same day: most payers (NCCI) pay only the injection. Bill 96372 alone unless a separate visit was documented.");
  }
  const emWithout25 = [{ cpt, mods: modifiers }, ...others].some((x) => OFFICE_EM_RE.test(x.cpt) && x.cpt !== "99211" && !x.mods.includes("25"));
  if (codes.includes(INJECTION) && emWithout25 && (cpt === INJECTION || OFFICE_EM_RE.test(cpt))) {
    warnings.push("An office visit and 96372 on the same day: add modifier 25 to the visit code if it was a significant, separately documented service.");
  }
  if (appt && appt.modality === "telehealth" && OFFICE_EM_RE.test(cpt) && !has("95") && !has("93") && !has("GT")) {
    warnings.push("Telehealth visit billed with an office visit code and no telehealth modifier: add 95 (audio-video), 93 (audio-only) or GT, as the payer requires.");
  }
  return { errors, warnings, units };
}

/** Practice details for superbills, from Administration → Clinic settings. */
function practice(db) {
  const c = require("../clinic").getClinic(db);
  const missing = "[not set: Administration → Clinic settings]";
  return { name: c.name, address: c.address || missing, phone: c.phone || missing, npi: c.npi || missing, taxId: c.tax_id || missing, ready: c.billingReady };
}

/* ---------------- helpers ---------------- */
function validDate(s) {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + "T12:00:00Z");
  return !isNaN(d) && d.toISOString().slice(0, 10) === s;
}
const str = (v, max = 200) => String(v ?? "").trim().slice(0, max);
const toInt = (v) => (/^\d+$/.test(String(v ?? "")) ? Number(v) : null);
const providerName = (r) => (r && r.provider_name ? `${r.provider_name}${r.provider_credentials ? `, ${r.provider_credentials}` : ""}` : "");

function loadPatient(req, res) {
  const id = toInt(req.params.id);
  const p = id ? getPatient(req, id) : null;
  if (!p) notFound(req, res, "Patient");
  return p;
}

function feeFor(db, cpt) {
  return db.prepare("SELECT * FROM fee_schedule WHERE cpt_code = ? AND active = 1").get(cpt) || null;
}
function activeFees(db) {
  return db.prepare("SELECT * FROM fee_schedule WHERE active = 1 ORDER BY cpt_code").all();
}
function providers(db) {
  return db.prepare("SELECT id, name, credentials, npi FROM users WHERE active = 1 AND role = 'clinician' ORDER BY name").all();
}
function patientBalance(db, patientId) {
  const c = db.prepare("SELECT COALESCE(SUM(fee_cents),0) AS n FROM charges WHERE patient_id = ? AND status != 'void'").get(patientId).n;
  const p = db.prepare("SELECT COALESCE(SUM(amount_cents),0) AS n FROM payments WHERE patient_id = ?").get(patientId).n;
  return { charges: c, payments: p, balance: c - p };
}
function insurance(db, patientId) {
  return db.prepare("SELECT * FROM insurance_policies WHERE patient_id = ? AND active = 1 ORDER BY priority = 'primary' DESC, id").all(patientId);
}
function activeDiagnoses(db, patientId) {
  return db.prepare("SELECT * FROM diagnoses WHERE patient_id = ? AND status = 'active' ORDER BY is_primary DESC, created_at, id").all(patientId);
}
/** The patient's other non-void charges on a date (for same-day coding checks). */
function sameDayCharges(db, patientId, dos) {
  return db.prepare("SELECT cpt_code, modifier FROM charges WHERE patient_id = ? AND date_of_service = ? AND status != 'void'").all(patientId, dos);
}
/** Completed past appointments with no non-void charge. */
function unchargedAppointments(db, { patientId = null, limit = 100 } = {}) {
  return db.prepare(
    `SELECT a.*, p.first_name, p.last_name, p.preferred_name, p.mrn, u.name AS provider_name, u.credentials AS provider_credentials
     FROM appointments a JOIN patients p ON p.id = a.patient_id JOIN users u ON u.id = a.clinician_id
     WHERE a.status = 'completed' AND a.start_at < ? ${patientId ? "AND a.patient_id = ?" : ""}
       AND NOT EXISTS (SELECT 1 FROM charges c WHERE c.appointment_id = a.id AND c.status != 'void')
     ORDER BY a.start_at DESC LIMIT ?`).all(...[nowLocal(), ...(patientId ? [patientId] : []), limit]);
}

/* ---------------- doses not yet billed ---------------- */
const MED = Object.fromEntries(MEDICATIONS.map((m) => [m.value, m]));
/** Charge lines for one dose: 96372 (administered doses only) plus the drug code (units = mg; S0189 = 1 unit). */
function doseLines(d) {
  const med = MED[d.medication] || {};
  const jcode = med.jcode || "";
  const lines = [];
  if (d.kind === "administered") lines.push({ cpt: INJECTION, units: 1 });
  if (jcode) lines.push({ cpt: jcode, units: jcode === "S0189" ? 1 : Math.max(1, Math.round(Number(d.dose_mg) || 0)) || 1 });
  return { jcode, lines };
}
/**
 * Unvoided doses from the dose log that have no charge yet. A dose counts as billed once a non-void charge with its drug
 * code (or 96372 when the drug has no J-code) exists for that patient on that date. Doses with nothing to bill are left out.
 */
function unbilledDoses(db, { patientId = null, limit = 200 } = {}) {
  const rows = db.prepare(
    `SELECT d.*, p.first_name, p.last_name, p.preferred_name, p.mrn, u.name AS giver_name, u.credentials AS giver_credentials
     FROM trt_doses d JOIN patients p ON p.id = d.patient_id LEFT JOIN users u ON u.id = d.given_by
     WHERE d.voided_at IS NULL ${patientId ? "AND d.patient_id = ?" : ""} ORDER BY d.given_on DESC, d.id DESC`).all(...(patientId ? [patientId] : []));
  const billed = db.prepare("SELECT 1 FROM charges WHERE patient_id = ? AND date_of_service = ? AND cpt_code = ? AND status != 'void' LIMIT 1");
  const out = [];
  for (const d of rows) {
    const { jcode, lines } = doseLines(d);
    if (!lines.length) continue;
    if (billed.get(d.patient_id, d.given_on, jcode || INJECTION)) continue;
    out.push({
      ...d, jcode, lines,
      med_label: (MED[d.medication] && MED[d.medication].label) || humanize(d.medication || ""),
      summary: lines.map((l) => (l.units > 1 ? `${l.cpt} × ${l.units}` : l.cpt)).join(" + "),
    });
    if (out.length >= limit) break;
  }
  return out;
}

/** Notes that can be linked to a charge: the appointment's notes, else the patient's recent notes. */
function linkableNotes(db, patientId, appt) {
  return appt
    ? db.prepare("SELECT id, type, status, service_date, signed_at, content FROM notes WHERE patient_id = ? AND appointment_id = ? ORDER BY id DESC").all(patientId, appt.id)
    : db.prepare(`SELECT id, type, status, service_date, signed_at, content FROM notes WHERE patient_id = ?
        ORDER BY COALESCE(service_date, substr(created_at, 1, 10)) DESC, id DESC LIMIT 30`).all(patientId);
}

/** Suggested code for an appointment, by appointment type. */
const APPT_CODE = { consult: "99204", new_patient: "99204", follow_up: "99213", injection: INJECTION, lab_draw: "36415", pellet: "11980" };
function suggestCpt(appt) {
  return (appt && APPT_CODE[appt.type]) || "";
}
/** Suggested code by note type (takes priority over the appointment type), with a coding hint. */
const NOTE_CODE = {
  trt_intake: { code: "99204", hint: "99204: new patient visit, moderate complexity. Use 99205 for high complexity, 99203 for low." },
  trt_visit: { code: "99213", hint: "99213: established visit, low complexity. Use 99214 when the visit was moderate complexity (for example, a dose change with lab review)." },
  visit: { code: "99213", hint: "99213: established visit, low complexity. Use 99214 when the visit was moderate complexity." },
  injection: { code: INJECTION, hint: "96372 is the injection only: also bill the drug's J-code (units = mg), for example from Doses not yet billed on the patient's billing page." },
};
/**
 * Suggested code for a new charge: the linked note's type first, then the appointment type.
 * `fees` is the list of active fee schedule codes; returns { code, hint, warning }.
 */
function suggestCode({ appt = null, note = null, fees = null } = {}) {
  const byNote = note && NOTE_CODE[note.type];
  const code = byNote ? byNote.code : suggestCpt(appt);
  const hint = byNote ? byNote.hint : "";
  const warning = code && Array.isArray(fees) && !fees.includes(code)
    ? `Suggested code ${code} isn't in the active fee schedule. Add it under Billing → Fee schedule, or choose another code.` : "";
  return { code, hint, warning };
}


function errorList(errors) {
  const list = Object.values(errors || {});
  return list.length ? html`<div class="alert alert--error" role="alert"><strong>Please fix the following:</strong><ul>${list.map((e) => html`<li>${e}</li>`)}</ul></div>` : "";
}
const fieldError = (errors, k) => (errors && errors[k] ? html`<span class="error-text">${errors[k]}</span>` : "");

/** Status-change buttons for one charge. `back` is where to return afterwards. */
function statusActions(req, charge, back) {
  if (!can(req.user, "billing:write")) return "";
  const next = TRANSITIONS[charge.status] || [];
  if (!next.length) return "";
  const plain = next.filter((s) => s !== "denied");
  // "Mark denied" gets its own form so its required denial-reason menu does not block the other buttons.
  return html`
    ${plain.length ? html`<form class="inline-form" method="post" action="/ehr/charges/${charge.id}/status">
      ${csrfField(req)}
      <input type="hidden" name="back" value="${back}">
      ${plain.includes("void") ? html`<input type="hidden" name="confirm" value="yes">` : ""}
      ${plain.map((s) => html`<button class="btn btn--sm ${s === "void" ? "btn--danger" : ""}" type="submit" name="status" value="${s}"
        ${s === "void" ? raw('data-confirm="Void this charge? Voided charges cannot be changed again."') : ""}>${TRANSITION_LABEL[s]}</button> `)}
    </form>` : ""}
    ${next.includes("denied") ? html`<form class="inline-form" method="post" action="/ehr/charges/${charge.id}/status">
      ${csrfField(req)}
      <input type="hidden" name="back" value="${back}">
      <label class="visually-hidden" for="denial-${charge.id}">Denial reason</label>
      ${O.choice({ name: "denial_reason", id: `denial-${charge.id}`, list: O.CARC_REASONS, placeholder: "Denial reason (CARC)…", required: true })}
      <button class="btn btn--sm" type="submit" name="status" value="denied">${TRANSITION_LABEL.denied}</button>
    </form>` : ""}`;
}

/** Denial reason (CARC) shown next to a charge's status. */
function denialTag(charge) {
  if (!charge.denial_reason) return "";
  const label = O.labelFor(O.CARC_REASONS, charge.denial_reason);
  return charge.status === "denied"
    ? html` <span class="pill" title="${label}">${label}</span>`
    : html` <span class="muted small" title="${label}">(earlier denial: ${charge.denial_reason})</span>`;
}

/* ---------------- dashboard ---------------- */
router.get("/billing", read, (req, res) => {
  const db = req.db;
  const q = req.query;
  const status = STATUSES.includes(q.status) ? q.status : "";
  const from = validDate(q.from) ? q.from : "";
  const to = validDate(q.to) ? q.to : "";
  const pageNo = Math.max(1, toInt(q.page) || 1);

  const unbilled = db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(fee_cents),0) AS amt FROM charges WHERE status = 'unbilled'").get();
  const billed = db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(fee_cents),0) AS amt FROM charges WHERE status = 'billed'").get();
  const monthStart = today().slice(0, 7) + "-01";
  const paidMonth = db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(amount_cents),0) AS amt FROM payments WHERE received_on >= ? AND received_on <= ?").get(monthStart, today());
  ensureDefaultFees(db);
  const queue = unchargedAppointments(db, { limit: 100 });
  const doses = unbilledDoses(db, { limit: 100 });

  const where = [];
  const params = [];
  if (status) { where.push("c.status = ?"); params.push(status); }
  if (from) { where.push("c.date_of_service >= ?"); params.push(from); }
  if (to) { where.push("c.date_of_service <= ?"); params.push(to); }
  const w = where.length ? "WHERE " + where.join(" AND ") : "";
  const total = db.prepare(`SELECT COUNT(*) AS n FROM charges c ${w}`).get(...params).n;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const cur = Math.min(pageNo, pages);
  const charges = db.prepare(
    `SELECT c.*, p.first_name, p.last_name, p.preferred_name, p.mrn, u.name AS provider_name, u.credentials AS provider_credentials
     FROM charges c JOIN patients p ON p.id = c.patient_id LEFT JOIN users u ON u.id = c.rendering_provider_id
     ${w} ORDER BY c.date_of_service DESC, c.id DESC LIMIT ? OFFSET ?`).all(...params, PAGE_SIZE, (cur - 1) * PAGE_SIZE);

  const qs = (n) => {
    const u = new URLSearchParams();
    if (status) u.set("status", status);
    if (from) u.set("from", from);
    if (to) u.set("to", to);
    if (n > 1) u.set("page", String(n));
    const s = u.toString();
    return "/ehr/billing" + (s ? "?" + s : "");
  };
  const back = qs(cur);

  audit(req, "view", "charge", null, null, "billing dashboard");
  const tile = (label, value, sub) => html`<div class="tile"><span class="tile__num">${value}</span><span class="tile__label">${label}</span>${sub ? html`<span class="tile__label small">${sub}</span>` : ""}</div>`;

  res.send(page(req, {
    title: "Billing",
    active: "billing",
    body: html`
      <div class="page-head">
        <h1>Billing</h1>
        <div class="row"><a class="btn" href="/ehr/billing/fee-schedule">Fee schedule</a></div>
      </div>
      <div class="tiles">
        ${tile("Unbilled charges", money(unbilled.amt), `${unbilled.n} charge${unbilled.n === 1 ? "" : "s"}`)}
        ${tile("Billed, outstanding", money(billed.amt), `${billed.n} charge${billed.n === 1 ? "" : "s"}`)}
        ${tile("Payments this month", money(paidMonth.amt), `${paidMonth.n} payment${paidMonth.n === 1 ? "" : "s"}`)}
        ${tile("Visits without charges", queue.length, "completed, not yet charged")}
        ${tile("Doses not yet billed", doses.length, "injections and pellets in the dose log")}
      </div>

      <section class="card" aria-labelledby="queue-h">
        <div class="card__head"><h2 id="queue-h">Completed appointments without charges</h2></div>
        ${queue.length ? html`
          <div class="table-wrap"><table class="table">
            <thead><tr><th>Date</th><th>Patient</th><th>Type</th><th>Provider</th><th><span class="visually-hidden">Actions</span></th></tr></thead>
            <tbody>${queue.map((a) => html`
              <tr>
                <td>${fmtDate(a.start_at)}</td>
                <td><a href="/ehr/patients/${a.patient_id}/billing">${patientName(a)}</a> <span class="muted small">${a.mrn}</span></td>
                <td>${humanize(a.type)}${a.modality === "telehealth" ? html` <span class="pill">Telehealth</span>` : ""}</td>
                <td>${providerName(a)}</td>
                <td>${can(req.user, "billing:write") ? html`<a class="btn btn--sm btn--primary" href="/ehr/patients/${a.patient_id}/charges/new?appointment_id=${a.id}">Create charge</a>` : ""}</td>
              </tr>`)}</tbody>
          </table></div>` : html`<p class="muted">All completed appointments have charges.</p>`}
      </section>

      <section class="card" aria-labelledby="doses-h">
        <div class="card__head"><h2 id="doses-h">Doses not yet billed</h2></div>
        ${doses.length ? html`
          <p class="muted small">Doses from the dose log with no charge yet. Each injection bills 96372 plus the drug's J-code (units = mg).</p>
          <div class="table-wrap"><table class="table">
            <thead><tr><th>Date</th><th>Patient</th><th>Dose</th><th>Codes</th><th><span class="visually-hidden">Actions</span></th></tr></thead>
            <tbody>${doses.map((d) => html`
              <tr>
                <td>${fmtDate(d.given_on)}</td>
                <td><a href="/ehr/patients/${d.patient_id}/billing">${patientName(d)}</a> <span class="muted small">${d.mrn}</span></td>
                <td>${d.med_label}${d.dose_mg != null ? ` · ${d.dose_mg} mg` : ""}${d.kind === "dispensed" ? html` <span class="pill">Dispensed</span>` : ""}</td>
                <td>${d.summary}</td>
                <td>${can(req.user, "billing:write") ? html`<a class="btn btn--sm btn--primary" href="/ehr/patients/${d.patient_id}/billing#doses">Bill doses</a>` : ""}</td>
              </tr>`)}</tbody>
          </table></div>` : html`<p class="muted">Every dose in the dose log has a charge.</p>`}
      </section>

      <section class="card" aria-labelledby="charges-h">
        <div class="card__head"><h2 id="charges-h">Charges</h2></div>
        <form method="get" action="/ehr/billing" class="form-grid" role="search" aria-label="Filter charges">
          <label>Status ${select("status", [{ value: "", label: "All statuses" }, ...STATUSES.map((s) => ({ value: s, label: humanize(s) }))], status)}</label>
          <label>From <input type="date" name="from" value="${from}"></label>
          <label>To <input type="date" name="to" value="${to}"></label>
          <div class="row" style="align-self:end"><button class="btn btn--primary" type="submit">Filter</button> <a class="btn btn--ghost" href="/ehr/billing">Clear</a></div>
        </form>
        <p class="muted small">${total ? `Showing ${(cur - 1) * PAGE_SIZE + 1}–${Math.min(cur * PAGE_SIZE, total)} of ${total}` : "No charges match."}</p>
        ${charges.length ? html`
          <div class="table-wrap"><table class="table">
            <thead><tr><th>DOS</th><th>Patient</th><th>CPT</th><th class="num">Units</th><th class="num">Fee</th><th>Provider</th><th>Bill to</th><th>Status</th><th><span class="visually-hidden">Actions</span></th></tr></thead>
            <tbody>${charges.map((c) => html`
              <tr>
                <td>${fmtDate(c.date_of_service)}</td>
                <td><a href="/ehr/patients/${c.patient_id}/billing">${patientName(c)}</a></td>
                <td>${c.cpt_code}${modSuffix(c.modifier)}</td>
                <td class="num">${c.units}</td>
                <td class="num">${money(c.fee_cents)}</td>
                <td>${providerName(c)}</td>
                <td>${humanize(c.bill_to)}</td>
                <td>${badge(c.status)}${denialTag(c)}</td>
                <td>${statusActions(req, c, back)}</td>
              </tr>`)}</tbody>
          </table></div>` : ""}
        ${pages > 1 ? html`
          <nav class="row" aria-label="Pagination" style="margin-top:.75rem">
            ${cur > 1 ? html`<a class="btn btn--sm" href="${qs(cur - 1)}">Previous</a>` : ""}
            <span class="muted small">Page ${cur} of ${pages}</span>
            ${cur < pages ? html`<a class="btn btn--sm" href="${qs(cur + 1)}">Next</a>` : ""}
          </nav>` : ""}
      </section>`,
  }));
});

/* ---------------- fee schedule ---------------- */
function feeSchedulePage(req, res, { errors = {}, values = {}, status = 200 } = {}) {
  ensureDefaultFees(req.db);
  const fees = req.db.prepare("SELECT * FROM fee_schedule ORDER BY cpt_code").all();
  const isAdmin = can(req.user, "admin");
  res.status(status).send(page(req, {
    title: "Fee schedule",
    active: "billing",
    body: html`
      <div class="page-head"><h1>Fee schedule</h1><a class="btn btn--ghost" href="/ehr/billing">Back to billing</a></div>
      ${errorList(errors)}
      <section class="card">
        <div class="table-wrap"><table class="table">
          <thead><tr><th>CPT</th><th>Description</th><th class="num">Fee</th><th>Status</th>${isAdmin ? html`<th>Update</th>` : ""}</tr></thead>
          <tbody>${fees.map((f) => html`
            <tr>
              <td>${f.cpt_code}${isDrugCode(f.cpt_code) ? html` <span class="pill" title="Units = mg (S0189: per pellet)">per unit</span>` : ""}</td>
              <td>${f.description}</td>
              <td class="num">${money(f.fee_cents)}</td>
              <td>${f.active ? badge("active") : badge("inactive")}</td>
              ${isAdmin ? html`<td>
                <form class="row" method="post" action="/ehr/billing/fee-schedule">
                  ${csrfField(req)}
                  <input type="hidden" name="cpt_code" value="${f.cpt_code}">
                  <label class="visually-hidden" for="fee-${f.cpt_code}">Fee for ${f.cpt_code}</label>
                  <input id="fee-${f.cpt_code}" name="fee" value="${(f.fee_cents / 100).toFixed(2)}" inputmode="decimal" style="width:7rem">
                  <label class="check"><input type="checkbox" name="active" value="1" ${f.active ? raw("checked") : ""}> Active</label>
                  <button class="btn btn--sm" type="submit">Save</button>
                </form></td>` : ""}
            </tr>`)}</tbody>
        </table></div>
      </section>
      ${isAdmin ? html`
        <section class="card" aria-labelledby="add-code-h">
          <h2 id="add-code-h">Add a code</h2>
          <form method="post" action="/ehr/billing/fee-schedule">
            ${csrfField(req)}
            <input type="hidden" name="active" value="1">
            <div class="form-grid">
              <label>CPT/HCPCS code ${O.choice({ name: "cpt_code", id: "add-cpt", list: O.TRT_CODES, value: values.cpt_code || "", other: true, placeholder: "Choose a code", required: true, otherLabel: "Other code (type it)", otherPlaceholder: "e.g. 99214 or J1071" })}<span class="hint">Not listed? Choose “Other code” and type it (CPT like 99214 or HCPCS like J1071).</span> ${fieldError(errors, "cpt_code")}</label>
              <label class="span-all">Description <input name="description" value="${values.description || ""}" maxlength="200"><span class="hint">Leave blank to use the standard description for a listed code.</span> ${fieldError(errors, "description")}</label>
              <label>Fee ($) <input name="fee" value="${values.fee || ""}" inputmode="decimal" required> ${fieldError(errors, "fee")}</label>
            </div>
            <div class="form-actions"><button class="btn btn--primary" type="submit">Add code</button></div>
          </form>
        </section>` : html`<p class="muted small">Only administrators can change the fee schedule.</p>`}`,
  }));
}

router.get("/billing/fee-schedule", read, (req, res) => feeSchedulePage(req, res));
router.get("/billing/fees", read, (req, res) => feeSchedulePage(req, res)); // alias (onboarding checklist link)

router.post("/billing/fee-schedule", requirePerm("admin"), (req, res) => {
  const db = req.db;
  // The "Add a code" form sends a dropdown (cpt_code, with "Other" + cpt_code_other); the per-row forms send a plain code.
  const code = str(O.readChoice(req.body, "cpt_code", { list: O.TRT_CODES, other: true, max: 10 }) || "", 10).toUpperCase();
  const values = { cpt_code: code, description: str(req.body.description), fee: str(req.body.fee, 20) };
  const errors = {};
  ensureDefaultFees(db);
  if (!code) errors.cpt_code = "Choose a code, or choose “Other code” and type it.";
  else if (!CPT_RE.test(code)) errors.cpt_code = "Code must be a CPT code (4 digits then a digit or letter, e.g. 99214) or a HCPCS code (a letter then 4 digits, e.g. J1071).";
  const fee = parseMoney(values.fee);
  if (fee === null || fee <= 0 || fee > 10000000) errors.fee = "Enter a fee greater than $0.";
  const existing = errors.cpt_code ? null : db.prepare("SELECT * FROM fee_schedule WHERE cpt_code = ?").get(values.cpt_code);
  // New code picked from the standard list with no description typed: use the list's description.
  if (!existing && !errors.cpt_code && !values.description) {
    const listed = O.flat(O.TRT_CODES).find((o) => o.value === code);
    if (listed) values.description = listed.description;
  }
  if (!existing && !values.description && !errors.cpt_code) errors.description = "Description is required for a new code.";
  if (Object.keys(errors).length) return feeSchedulePage(req, res, { errors, values, status: 400 });
  const active = req.body.active === "1" ? 1 : 0;
  if (existing) {
    db.prepare("UPDATE fee_schedule SET fee_cents = ?, description = ?, active = ? WHERE cpt_code = ?")
      .run(fee, values.description || existing.description, active, values.cpt_code);
    audit(req, "update", "fee_schedule", null, null, `code ${values.cpt_code}`);
    req.flash("success", `Updated ${values.cpt_code}.`);
  } else {
    db.prepare("INSERT INTO fee_schedule (cpt_code, description, fee_cents, active) VALUES (?, ?, ?, ?)").run(values.cpt_code, values.description, fee, active);
    audit(req, "create", "fee_schedule", null, null, `code ${values.cpt_code}`);
    req.flash("success", `Added ${values.cpt_code}.`);
  }
  res.redirect("/ehr/billing/fee-schedule");
});

/* ---------------- patient ledger ---------------- */
function ledgerPage(req, res, patient, { errors = {}, values = {}, status = 200 } = {}) {
  const db = req.db;
  const charges = db.prepare(
    `SELECT c.*, f.description, u.name AS provider_name, u.credentials AS provider_credentials
     FROM charges c LEFT JOIN fee_schedule f ON f.cpt_code = c.cpt_code LEFT JOIN users u ON u.id = c.rendering_provider_id
     WHERE c.patient_id = ?`).all(patient.id);
  const payments = db.prepare("SELECT * FROM payments WHERE patient_id = ?").all(patient.id);
  const rows = [
    ...charges.map((c) => ({ kind: "charge", date: c.date_of_service, seq: c.created_at, id: c.id, c })),
    ...payments.map((p) => ({ kind: "payment", date: p.received_on, seq: p.created_at, id: p.id, p })),
  ].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.kind !== b.kind ? (a.kind === "charge" ? -1 : 1) : a.id - b.id));
  let running = 0;
  for (const r of rows) {
    if (r.kind === "charge" && r.c.status !== "void") running += r.c.fee_cents;
    if (r.kind === "payment") running -= r.p.amount_cents;
    r.balance = running;
  }
  const bal = patientBalance(db, patient.id);
  const policies = insurance(db, patient.id);
  ensureDefaultFees(db);
  const queue = unchargedAppointments(db, { patientId: patient.id, limit: 20 });
  const doses = unbilledDoses(db, { patientId: patient.id });
  const writer = can(req.user, "billing:write");
  const back = `/ehr/patients/${patient.id}/billing`;
  const v = { amount: "", method: "card", adjustment_type: "", reference: "", received_on: today(), note: "", ...values };

  if (status === 200) audit(req, "view", "charge", null, patient.id, "ledger");
  res.status(status).send(chartPage(req, patient, "billing", html`
    ${errorList(errors)}
    <div class="tiles">
      <div class="tile"><span class="tile__num">${money(bal.balance)}</span><span class="tile__label">Current balance${bal.balance < 0 ? " (credit)" : ""}</span></div>
      <div class="tile"><span class="tile__num">${money(bal.charges)}</span><span class="tile__label">Total charges (excl. void)</span></div>
      <div class="tile"><span class="tile__num">${money(bal.payments)}</span><span class="tile__label">Payments and credits</span></div>
    </div>
    <div class="grid--2 grid">
      <section class="card" aria-labelledby="ins-h">
        <h2 id="ins-h">Insurance on file</h2>
        ${policies.length ? html`<ul class="list">${policies.map((p) => html`
          <li><strong>${humanize(p.priority)}:</strong> ${p.payer_name} · Member ${p.member_id || "—"}${p.group_number ? ` · Group ${p.group_number}` : ""}${p.copay_cents != null ? ` · Copay ${money(p.copay_cents)}` : ""}</li>`)}</ul>`
          : html`<p class="muted">No active insurance. Charges default to patient responsibility.</p>`}
      </section>
      <section class="card" aria-labelledby="actions-h">
        <h2 id="actions-h">Actions</h2>
        <div class="row">
          ${writer ? html`<a class="btn btn--primary" href="/ehr/patients/${patient.id}/charges/new">Add charge</a>` : ""}
          ${writer ? html`<a class="btn" href="#record-payment">Record payment</a>` : ""}
        </div>
        <form method="get" action="/ehr/patients/${patient.id}/superbill" class="form-grid" style="margin-top:1rem">
          <label>Superbill from <input type="date" name="from" value="${addDays(today(), -30)}"></label>
          <label>To <input type="date" name="to" value="${today()}"></label>
          <div style="align-self:end"><button class="btn" type="submit">Superbill</button></div>
        </form>
      </section>
    </div>

    ${queue.length ? html`
      <section class="card" aria-labelledby="pq-h">
        <h2 id="pq-h">Completed visits without charges</h2>
        <ul class="list">${queue.map((a) => html`<li>${fmtDate(a.start_at)} · ${humanize(a.type)} · ${providerName(a)}
          ${writer ? html` <a class="btn btn--sm" href="/ehr/patients/${patient.id}/charges/new?appointment_id=${a.id}">Create charge</a>` : ""}</li>`)}</ul>
      </section>` : ""}

    ${doses.length ? html`
      <section class="card" id="doses" aria-labelledby="doses-h">
        <h2 id="doses-h">Doses not yet billed</h2>
        <p class="muted small">From the dose log. Each injection bills 96372 plus the drug's J-code with units = mg. Charges use the fee schedule, the active diagnoses, POS 11 and the person who gave the dose as rendering provider.</p>
        ${fieldError(errors, "doses")}
        ${writer ? html`<form method="post" action="/ehr/patients/${patient.id}/charges/from-doses">
          ${csrfField(req)}
          <ul class="list">${doses.map((d) => html`<li><label class="check"><input type="checkbox" name="dose_id" value="${d.id}" checked>
            ${fmtDate(d.given_on)} · ${d.med_label}${d.dose_mg != null ? ` · ${d.dose_mg} mg` : ""}${d.kind === "dispensed" ? " · dispensed" : ""} · <strong>${d.summary}</strong>${d.giver_name ? html` <span class="muted small">· ${d.giver_name}</span>` : ""}</label></li>`)}</ul>
          <div class="form-actions"><button class="btn btn--primary" type="submit">Create unbilled charges</button></div>
        </form>` : html`<ul class="list">${doses.map((d) => html`<li>${fmtDate(d.given_on)} · ${d.med_label}${d.dose_mg != null ? ` · ${d.dose_mg} mg` : ""} · ${d.summary}</li>`)}</ul>`}
      </section>` : ""}

    <section class="card" aria-labelledby="ledger-h">
      <h2 id="ledger-h">Ledger</h2>
      ${rows.length ? html`
        <div class="table-wrap"><table class="table">
          <thead><tr><th>Date</th><th>Item</th><th>Detail</th><th class="num">Charge</th><th class="num">Payment</th><th class="num">Balance</th><th>Status</th><th><span class="visually-hidden">Actions</span></th></tr></thead>
          <tbody>${rows.map((r) => r.kind === "charge" ? html`
            <tr ${r.c.status === "void" ? raw('class="muted"') : ""}>
              <td>${fmtDate(r.date)}</td>
              <td>${r.c.cpt_code}${modSuffix(r.c.modifier)} ${r.c.description ? html`<span class="muted small">${r.c.description}</span>` : ""}</td>
              <td class="small">${r.c.pos ? `POS ${r.c.pos} · ` : ""}${r.c.minutes != null ? `${r.c.minutes} min · ` : ""}${r.c.units > 1 ? `${r.c.units} units · ` : ""}${r.c.diagnosis_codes || ""}${r.c.provider_name ? ` · ${providerName(r.c)}` : ""} · bill ${r.c.bill_to}</td>
              <td class="num">${r.c.status === "void" ? html`<s>${money(r.c.fee_cents)}</s>` : money(r.c.fee_cents)}</td>
              <td class="num"></td>
              <td class="num">${money(r.balance)}</td>
              <td>${badge(r.c.status)}${denialTag(r.c)}</td>
              <td>${statusActions(req, r.c, back)}</td>
            </tr>` : html`
            <tr>
              <td>${fmtDate(r.date)}</td>
              <td>${METHOD_LABEL[r.p.method] || humanize(r.p.method)}${r.p.adjustment_type ? html` <span class="muted small">· ${r.p.adjustment_type}</span>` : ""}</td>
              <td class="small">${r.p.reference ? `Ref ${r.p.reference}` : ""}${r.p.note ? ` · ${r.p.note}` : ""}</td>
              <td class="num"></td>
              <td class="num">${money(r.p.amount_cents)}</td>
              <td class="num">${money(r.balance)}</td>
              <td></td><td></td>
            </tr>`)}</tbody>
          <tfoot><tr><td colspan="5">Current balance</td><td class="num">${money(bal.balance)}</td><td colspan="2"></td></tr></tfoot>
        </table></div>` : html`<p class="muted">No charges or payments yet.</p>`}
    </section>

    ${writer ? html`
      <section class="card" id="record-payment" aria-labelledby="pay-h">
        <h2 id="pay-h">Record payment</h2>
        <form method="post" action="/ehr/patients/${patient.id}/payments">
          ${csrfField(req)}
          <div class="form-grid">
            <label>Amount ($) <input name="amount" value="${v.amount}" inputmode="decimal" required> ${fieldError(errors, "amount")}</label>
            <label>Method ${O.choice({ name: "method", list: O.PAYMENT_METHODS, value: v.method, placeholder: "Choose a method", required: true })} ${fieldError(errors, "method")}</label>
            <label>Adjustment type ${O.choice({ name: "adjustment_type", list: O.ADJUSTMENT_TYPES, value: v.adjustment_type, other: true, placeholder: "Not an adjustment" })}<span class="hint">Required when the method is Adjustment.</span> ${fieldError(errors, "adjustment_type")}</label>
            <label>Reference <input name="reference" value="${v.reference}" maxlength="60" placeholder="Check or EFT number"><span class="hint">Check number, EFT trace number or transaction ID.</span> ${fieldError(errors, "reference")}</label>
            <label>Received on <input type="date" name="received_on" value="${v.received_on}" required> ${fieldError(errors, "received_on")}</label>
            <label class="span-all">Note <input name="note" value="${v.note}" maxlength="200"><span class="hint">Billing note only. Do not enter clinical information.</span></label>
          </div>
          <div class="form-actions"><button class="btn btn--primary" type="submit">Record payment</button></div>
        </form>
      </section>` : ""}`, { title: `Billing · ${patientName(patient)}` }));
}

router.get("/patients/:id/billing", read, (req, res) => {
  const patient = loadPatient(req, res);
  if (patient) ledgerPage(req, res, patient);
});

/* ---------------- payments ---------------- */
router.post("/patients/:id/payments", write, (req, res) => {
  const patient = loadPatient(req, res);
  if (!patient) return;
  const values = {
    amount: str(req.body.amount, 20), method: str(req.body.method, 20), reference: str(req.body.reference, 60),
    received_on: str(req.body.received_on, 10), note: str(req.body.note, 200),
    adjustment_type: O.readChoice(req.body, "adjustment_type", { list: O.ADJUSTMENT_TYPES, other: true, max: 60 }) || "",
  };
  const errors = {};
  const amount = parseMoney(values.amount);
  if (amount === null || amount <= 0) errors.amount = "Amount must be greater than $0.";
  else if (amount > 10000000) errors.amount = "Amount is too large.";
  if (!O.inList(O.PAYMENT_METHODS, values.method)) errors.method = "Choose a payment method.";
  else if (values.method === "adjustment" && !values.adjustment_type) errors.adjustment_type = "Choose an adjustment type.";
  const adjType = values.method === "adjustment" ? values.adjustment_type : null;
  if (!validDate(values.received_on)) errors.received_on = "Enter a valid received date.";
  else if (values.received_on > today()) errors.received_on = "Received date cannot be in the future.";
  if (Object.keys(errors).length) return ledgerPage(req, res, patient, { errors, values, status: 400 });
  const id = Number(req.db.prepare(
    `INSERT INTO payments (patient_id, amount_cents, method, adjustment_type, reference, received_on, note, entered_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(patient.id, amount, values.method, adjType, values.reference || null, values.received_on, values.note || null, req.user.id).lastInsertRowid);
  audit(req, "create", "payment", id, patient.id, `method ${values.method}${adjType ? ` (${adjType})` : ""}`);
  req.flash("success", `${values.method === "adjustment" ? "Adjustment" : "Payment"} of ${money(amount)} recorded.`);
  res.redirect(`/ehr/patients/${patient.id}/billing`);
});

/* ---------------- charges ---------------- */
function chargeForm(req, res, patient, { values = {}, errors = {}, appt = null, status = 200, warnings = [] } = {}) {
  const db = req.db;
  const fees = activeFees(db);
  const dx = activeDiagnoses(db, patient.id);
  const provs = providers(db);
  const existing = appt ? db.prepare("SELECT cpt_code, status FROM charges WHERE appointment_id = ? AND status != 'void'").all(appt.id) : [];
  const selectedDx = new Set(values.dx || []);
  const hasPolicy = insurance(db, patient.id).length > 0;
  const notes = linkableNotes(db, patient.id, appt);
  const noteId = values.note_id !== undefined ? toInt(values.note_id) : ((notes.find((n) => n.status === "signed") || {}).id || null);
  const note = noteId ? notes.find((n) => n.id === noteId) || null : null;
  const suggested = suggestCode({ appt, note, fees: fees.map((f) => f.cpt_code) });
  const cpt = values.cpt_code !== undefined ? values.cpt_code : suggested.code;
  const provId = values.rendering_provider_id !== undefined ? toInt(values.rendering_provider_id) : (appt ? appt.clinician_id : patient.primary_clinician_id);
  const sugg = suggestModifiers({ cpt, appt });
  const doseCount = unbilledDoses(db, { patientId: patient.id }).length;
  const mins = minutesFor(note, appt);
  const c = noteContent(note);
  const notePos = POS_CODES.includes(String(c.pos || c.member_location || "")) ? String(c.pos || c.member_location) : "";
  const v = {
    appointment_id: appt ? appt.id : "", date_of_service: appt ? appt.start_at.slice(0, 10) : today(),
    rendering_provider_id: provId || "", cpt_code: cpt,
    units: "1", fee: "", modifier: sugg.modifiers.join(" "),
    pos: notePos || (appt && appt.modality === "in_person" ? "11" : ""), minutes: mins != null ? String(mins) : "", note_id: noteId || "",
    bill_to: hasPolicy ? "insurance" : "patient", dx_other: "", dx_common: "", ...values,
  };
  const modSlots = parseModifiers(v.modifier);
  const dxDefault = !values.dx && !values.dx_other && !values.dx_common; // first render: all active diagnoses checked
  const noteLabel = (n) => `${humanize(n.type)} · ${fmtDate(n.service_date || String(n.signed_at || "").slice(0, 10))} · ${n.status === "signed" ? "signed" : "UNSIGNED draft"}`;

  res.status(status).send(chartPage(req, patient, "billing", html`
    <div class="page-head"><h2>New charge</h2><a class="btn btn--ghost" href="/ehr/patients/${patient.id}/billing">Cancel</a></div>
    ${errorList(errors)}
    ${warnings.length ? html`<div class="alert alert--warn" role="status"><strong>Check:</strong><ul>${warnings.map((w) => html`<li>${w}</li>`)}</ul></div>` : ""}
    ${appt ? html`<p class="alert alert--info">For the ${humanize(appt.type)} appointment on ${fmtDate(appt.start_at)}${appt.modality === "telehealth" ? " (telehealth)" : ""}.</p>` : ""}
    ${existing.length ? html`<p class="alert alert--warn">This appointment already has charge(s): ${existing.map((x) => `${x.cpt_code} (${x.status})`).join(", ")}.</p>` : ""}
    ${values.cpt_code === undefined && suggested.hint ? html`<p class="alert alert--info" role="note">Suggested code: ${suggested.hint}</p>` : ""}
    ${values.cpt_code === undefined && suggested.warning ? html`<p class="alert alert--warn" role="status">${suggested.warning}</p>` : ""}
    ${doseCount ? html`<p class="alert alert--info" role="note">This patient has ${doseCount} dose${doseCount === 1 ? "" : "s"} not yet billed. <a href="/ehr/patients/${patient.id}/billing#doses">Create those charges from the dose log</a> (96372 plus the J-code, units = mg).</p>` : ""}
    <form class="card" method="post" action="/ehr/patients/${patient.id}/charges">
      ${csrfField(req)}
      ${v.appointment_id ? html`<input type="hidden" name="appointment_id" value="${v.appointment_id}">` : ""}
      <div class="form-grid">
        <label>Date of service <input type="date" name="date_of_service" value="${v.date_of_service}" required> ${fieldError(errors, "date_of_service")}</label>
        <label>CPT/HCPCS code ${select("cpt_code", [{ value: "", label: "Choose a code" }, ...fees.map((f) => ({ value: f.cpt_code, label: `${f.cpt_code} · ${f.description} · ${money(f.fee_cents)}${isDrugCode(f.cpt_code) ? " / unit" : ""}` }))], v.cpt_code, "required")} ${fieldError(errors, "cpt_code")}</label>
        <fieldset class="span-all modifier-slots">
          <legend>Modifiers</legend>
          <div class="row">${MODIFIER_SLOTS.map((i) => html`<label>Modifier ${i} ${O.choice({ name: `modifier_${i}`, id: `modifier_${i}`, list: O.MODIFIERS, value: modSlots[i - 1] || "", placeholder: "—" })}</label>`)}</div>
          <span class="hint">Up to ${MAX_MODIFIERS}, in billing order.${sugg.modifiers.length && values.modifier === undefined ? ` Pre-filled with the suggested modifiers (${sugg.modifiers.join(" ")}).` : ""} 95 audio-video telehealth · 93 audio-only · 25 separate visit with an injection · JW/JZ drug waste</span> ${fieldError(errors, "modifier")}
        </fieldset>
        <label>Place of service ${select("pos", [{ value: "", label: "Not specified" }, ...POS_OPTIONS], v.pos)} ${fieldError(errors, "pos")}</label>
        <label>Minutes <input type="number" name="minutes" min="0" max="1440" value="${v.minutes}"><span class="hint">Documented visit minutes (optional).</span> ${fieldError(errors, "minutes")}</label>
        <label>Units <input type="number" name="units" min="1" max="9999" value="${v.units}"><span class="hint">Drug codes (J-codes): units = mg given, up to 9999. S0189: one per pellet. Other codes: up to 10.</span> ${fieldError(errors, "units")}</label>
        <label>Fee ($) <input name="fee" value="${v.fee}" inputmode="decimal" placeholder="Fee schedule × units"><span class="hint">Leave blank to use the fee schedule.</span> ${fieldError(errors, "fee")}</label>
        <label>Rendering provider ${select("rendering_provider_id", [{ value: "", label: "Choose a provider" }, ...provs.map((p) => ({ value: p.id, label: `${p.name}${p.credentials ? `, ${p.credentials}` : ""}${p.npi ? ` · NPI ${p.npi}` : ""}` }))], v.rendering_provider_id, "required")} ${fieldError(errors, "rendering_provider_id")}</label>
        <label>Supporting note ${select("note_id", [{ value: "", label: notes.length ? "None linked" : "No notes for this visit" }, ...notes.map((n) => ({ value: n.id, label: noteLabel(n) }))], v.note_id)} ${fieldError(errors, "note_id")}</label>
        <label>Bill to ${select("bill_to", [{ value: "insurance", label: "Insurance" }, { value: "patient", label: "Patient (self-pay)" }], v.bill_to)}</label>
      </div>
      <fieldset style="margin-top:1rem">
        <legend>Diagnosis codes</legend>
        ${dx.length ? dx.map((d) => html`
          <label class="check"><input type="checkbox" name="dx" value="${d.icd10_code}" ${dxDefault || selectedDx.has(d.icd10_code) ? raw("checked") : ""}>
            ${d.icd10_code} · ${d.description}${d.is_primary ? html` <span class="pill">Primary</span>` : ""}</label>`)
          : html`<p class="muted small">No active diagnoses on the problem list.</p>`}
        <label style="margin-top:.5rem">Add a common code ${O.choice({ name: "dx_common", id: "dx_common", list: ICD_COMMON_LIST, value: v.dx_common, placeholder: "None" })}<span class="hint">Optional. Adds one more code from the common list.</span></label>
        <label style="margin-top:.5rem">Other codes <input name="dx_other" value="${v.dx_other}" placeholder="e.g. E29.1, R53.83"><span class="hint">ICD-10 codes, comma-separated. Used in addition to the codes chosen above.</span> ${fieldError(errors, "dx")}</label>
      </fieldset>
      <div class="form-actions"><button class="btn btn--primary" type="submit">Create charge</button></div>
    </form>`, { title: "New charge" }));
}

function loadAppt(db, patient, rawId) {
  if (rawId === undefined || rawId === null || rawId === "") return { appt: null };
  const id = toInt(rawId);
  const appt = id ? db.prepare("SELECT * FROM appointments WHERE id = ?").get(id) : null;
  if (!appt || appt.patient_id !== patient.id) return { error: "That appointment does not belong to this patient." };
  return { appt };
}

router.get("/patients/:id/charges/new", write, (req, res) => {
  const patient = loadPatient(req, res);
  if (!patient) return;
  const { appt, error } = loadAppt(req.db, patient, req.query.appointment_id);
  if (error) return chargeForm(req, res, patient, { errors: { appointment_id: error }, status: 400 });
  audit(req, "view", "charge", null, patient.id, "new charge form");
  chargeForm(req, res, patient, { appt });
});

router.post("/patients/:id/charges", write, (req, res) => {
  const db = req.db;
  const patient = loadPatient(req, res);
  if (!patient) return;
  const b = req.body;
  const dxChecked = [].concat(b.dx || []).map((x) => str(x, 10).toUpperCase()).filter(Boolean);
  const values = {
    date_of_service: str(b.date_of_service, 10), cpt_code: str(b.cpt_code, 10).toUpperCase(), modifier: modifiersFromBody(b),
    units: str(b.units, 6), fee: str(b.fee, 20), rendering_provider_id: str(b.rendering_provider_id, 10),
    bill_to: str(b.bill_to, 10), dx: dxChecked, dx_other: str(b.dx_other, 200), dx_common: str(b.dx_common, 10).toUpperCase(),
    pos: str(b.pos, 2), minutes: str(b.minutes, 5), note_id: str(b.note_id, 12),
  };
  const errors = {};
  const { appt, error: apptError } = loadAppt(db, patient, b.appointment_id);
  if (apptError) errors.appointment_id = apptError;
  if (appt) values.appointment_id = appt.id;
  ensureDefaultFees(db);

  if (!validDate(values.date_of_service)) errors.date_of_service = "Enter a valid date of service.";
  else if (values.date_of_service > today()) errors.date_of_service = "Date of service cannot be in the future.";
  const fee = CPT_RE.test(values.cpt_code) ? feeFor(db, values.cpt_code) : null;
  if (!fee) errors.cpt_code = "Choose a CPT/HCPCS code from the active fee schedule.";
  const modifiers = [...new Set(parseModifiers(values.modifier))];
  if (modifiers.some((m) => !MODIFIER_RE.test(m))) errors.modifier = "Each modifier must be 2 letters or digits.";
  else if (modifiers.length > MAX_MODIFIERS) errors.modifier = `A charge can have at most ${MAX_MODIFIERS} modifiers.`;
  if (values.pos && !POS_CODES.includes(values.pos)) errors.pos = "Choose a place of service from the list.";
  let minutes = null;
  if (values.minutes !== "") {
    minutes = /^\d+$/.test(values.minutes) ? Number(values.minutes) : NaN;
    if (!(minutes >= 0 && minutes <= 1440)) { errors.minutes = "Minutes must be a whole number between 0 and 1440."; minutes = null; }
  }
  const max = maxUnits(values.cpt_code);
  const units = toInt(values.units);
  if (values.units === "") errors.units = "Units are required.";
  else if (!units || units < 1 || units > max) errors.units = `Units must be between 1 and ${max}${isDrugCode(values.cpt_code) ? " (units = mg for drug codes)" : ""}.`;
  const provId = toInt(values.rendering_provider_id);
  const prov = provId ? db.prepare("SELECT id, name, credentials FROM users WHERE id = ? AND active = 1 AND role = 'clinician'").get(provId) : null;
  if (!prov) errors.rendering_provider_id = "Choose a rendering provider.";
  if (!["insurance", "patient"].includes(values.bill_to)) values.bill_to = "insurance";
  let note = null;
  if (values.note_id) {
    const nid = toInt(values.note_id);
    note = nid ? db.prepare("SELECT * FROM notes WHERE id = ? AND patient_id = ?").get(nid, patient.id) : null;
    if (!note) errors.note_id = "Choose a note that belongs to this patient.";
    else if (appt && note.appointment_id && note.appointment_id !== appt.id) errors.note_id = "That note documents a different appointment.";
  }

  // Modifier rules and same-day coding checks.
  const sameDay = validDate(values.date_of_service) ? sameDayCharges(db, patient.id, values.date_of_service) : [];
  const rules = checkChargeRules({ cpt: values.cpt_code, modifiers, units, appt, sameDay });
  for (const [k, msg] of Object.entries(rules.errors)) if (!errors[k]) errors[k] = msg;

  let feeCents = null;
  if (values.fee) {
    feeCents = parseMoney(values.fee);
    if (feeCents === null || feeCents < 0 || feeCents > 10000000) errors.fee = "Enter a valid fee, or leave blank to use the fee schedule.";
  } else if (fee && units) feeCents = fee.fee_cents * units;

  // Diagnosis codes: checked active diagnoses in problem-list order (primary first), then free text.
  const dxOrder = activeDiagnoses(db, patient.id).map((d) => d.icd10_code.toUpperCase());
  const checked = dxOrder.filter((c) => dxChecked.includes(c));
  const extra = [values.dx_common, ...values.dx_other.split(/[\s,;]+/)].map((s) => s.trim().toUpperCase()).filter(Boolean);
  const badDx = [...dxChecked.filter((c) => !dxOrder.includes(c)), ...extra.filter((c) => !ICD_RE.test(c))];
  if (badDx.length) errors.dx = `Not a valid ICD-10 code: ${badDx.join(", ")}`;
  const codes = [...new Set([...checked, ...extra])];
  if (!badDx.length && !codes.length) errors.dx = "Add at least one diagnosis code.";
  else if (codes.length > 12) errors.dx = "A charge can have at most 12 diagnosis codes.";

  if (Object.keys(errors).length) return chargeForm(req, res, patient, { values, errors, appt, warnings: rules.warnings, status: 400 });

  tx(db, () => {
    const r = db.prepare(
      `INSERT INTO charges (patient_id, appointment_id, date_of_service, cpt_code, modifier, units, fee_cents, diagnosis_codes,
        rendering_provider_id, bill_to, status, created_by, pos, minutes, note_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unbilled', ?, ?, ?, ?)`)
      .run(patient.id, appt ? appt.id : null, values.date_of_service, values.cpt_code, modifiers.length ? modifiers.join(" ") : null, units, feeCents,
        codes.join(","), prov.id, values.bill_to, req.user.id, values.pos || null, minutes, note ? note.id : null);
    audit(req, "create", "charge", Number(r.lastInsertRowid), patient.id, appt ? "from appointment" : "manual");
  });
  req.flash("success", `Charge created for ${money(feeCents)}.`);
  rules.warnings.forEach((w) => req.flash("warn", w));
  res.redirect(`/ehr/patients/${patient.id}/billing`);
});

/* One click: charges for doses from the dose log (96372 + the drug code, units = mg). */
router.post("/patients/:id/charges/from-doses", write, (req, res) => {
  const db = req.db;
  const patient = loadPatient(req, res);
  if (!patient) return;
  ensureDefaultFees(db);
  const wanted = new Set([].concat(req.body.dose_id || []).map(toInt).filter(Boolean));
  const doses = unbilledDoses(db, { patientId: patient.id }).filter((d) => wanted.has(d.id));
  if (!doses.length) {
    req.flash("info", "Nothing to bill: the chosen doses already have charges.");
    return res.redirect(`/ehr/patients/${patient.id}/billing`);
  }
  const dx = activeDiagnoses(db, patient.id).map((d) => d.icd10_code.toUpperCase()).slice(0, 12);
  if (!dx.length) {
    return ledgerPage(req, res, patient, { errors: { doses: "Add a diagnosis to the problem list (for example E29.1, testicular hypofunction) before billing doses." }, status: 400 });
  }
  const billTo = insurance(db, patient.id).length ? "insurance" : "patient";
  const clinician = db.prepare("SELECT id FROM users WHERE id = ? AND active = 1 AND role = 'clinician'");
  const exists = db.prepare("SELECT 1 FROM charges WHERE patient_id = ? AND date_of_service = ? AND cpt_code = ? AND status != 'void' LIMIT 1");
  const ins = db.prepare(`INSERT INTO charges (patient_id, date_of_service, cpt_code, units, fee_cents, diagnosis_codes, rendering_provider_id, bill_to, status, created_by, pos)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'unbilled', ?, '11')`);
  let created = 0, total = 0;
  const skipped = new Set();
  tx(db, () => {
    for (const d of doses) {
      const prov = (d.given_by && clinician.get(d.given_by)) || (patient.primary_clinician_id && clinician.get(patient.primary_clinician_id));
      if (!prov) { skipped.add("no rendering provider"); continue; }
      for (const line of d.lines) {
        // An injection already charged that day (for example by hand) isn't charged twice.
        if (line.cpt === INJECTION && exists.get(patient.id, d.given_on, INJECTION)) continue;
        const fee = feeFor(db, line.cpt);
        if (!fee) { skipped.add(`${line.cpt} isn't in the active fee schedule`); continue; }
        const r = ins.run(patient.id, d.given_on, line.cpt, line.units, fee.fee_cents * line.units, dx.join(","), prov.id, billTo, req.user.id);
        audit(req, "create", "charge", Number(r.lastInsertRowid), patient.id, `from dose ${d.id}`);
        created += 1;
        total += fee.fee_cents * line.units;
      }
    }
  });
  req.flash(created ? "success" : "warn", created ? `Created ${created} charge${created === 1 ? "" : "s"} for ${money(total)}.` : "No charges were created.");
  for (const why of skipped) req.flash("warn", `Some lines were skipped: ${why}.`);
  res.redirect(`/ehr/patients/${patient.id}/billing`);
});

router.post("/charges/:chargeId/status", write, (req, res) => {
  const db = req.db;
  const id = toInt(req.params.chargeId);
  const charge = id ? db.prepare("SELECT * FROM charges WHERE id = ?").get(id) : null;
  if (!charge) return notFound(req, res, "Charge");
  const back = typeof req.body.back === "string" && /^\/ehr\/(billing|patients\/\d+\/billing)(\?[\w=&%.-]*)?$/.test(req.body.back)
    ? req.body.back : `/ehr/patients/${charge.patient_id}/billing`;
  const to = String(req.body.status || "");
  const bad = (msg) => res.status(400).send(page(req, {
    title: "Charge not updated", active: "billing",
    body: html`<div class="card"><h1>Charge not updated</h1>${Array.isArray(msg) ? html`<ul class="list">${msg.map((m) => html`<li>${m}</li>`)}</ul>` : html`<p>${msg}</p>`}<p><a href="${back}">Go back</a></p></div>`,
  }));
  if (charge.status === "void") return bad("Voided charges cannot be changed.");
  if (!(TRANSITIONS[charge.status] || []).includes(to)) return bad(`A ${charge.status} charge cannot be marked ${humanize(to).toLowerCase() || "that status"}.`);
  if (to === "void" && req.body.confirm !== "yes") return bad("Voiding a charge requires confirmation.");
  let denialReason = null;
  if (to === "denied") {
    denialReason = O.readChoice(req.body, "denial_reason", { list: O.CARC_REASONS });
    if (!denialReason) return bad("Choose a denial reason (CARC code) to mark a charge denied.");
  }
  const r = to === "denied"
    ? db.prepare("UPDATE charges SET status = ?, denial_reason = ? WHERE id = ? AND status = ?").run(to, denialReason, charge.id, charge.status)
    : db.prepare("UPDATE charges SET status = ? WHERE id = ? AND status = ?").run(to, charge.id, charge.status);
  if (r.changes !== 1) return bad("The charge changed while you were working. Reload and try again.");
  audit(req, to === "void" ? "void" : "update", "charge", charge.id, charge.patient_id, `status ${charge.status} -> ${to}${denialReason ? ` (${denialReason})` : ""}`);
  req.flash("success", `Charge ${to === "void" ? "voided" : `marked ${to}`}.`);
  res.redirect(back);
});

/* ---------------- superbill ---------------- */
router.get("/patients/:id/superbill", read, (req, res) => {
  const db = req.db;
  const PRACTICE = practice(db);
  const patient = loadPatient(req, res);
  if (!patient) return;
  let from = validDate(req.query.from) ? req.query.from : addDays(today(), -30);
  let to = validDate(req.query.to) ? req.query.to : today();
  if (from > to) [from, to] = [to, from];

  const services = db.prepare(
    `SELECT c.*, f.description, u.name AS provider_name, u.credentials AS provider_credentials, u.npi AS provider_npi
     FROM charges c LEFT JOIN fee_schedule f ON f.cpt_code = c.cpt_code LEFT JOIN users u ON u.id = c.rendering_provider_id
     WHERE c.patient_id = ? AND c.status != 'void' AND c.date_of_service BETWEEN ? AND ?
     ORDER BY c.date_of_service, c.id`).all(patient.id, from, to);
  const payments = db.prepare("SELECT * FROM payments WHERE patient_id = ? AND received_on BETWEEN ? AND ? ORDER BY received_on, id").all(patient.id, from, to);
  const policies = insurance(db, patient.id);
  const dxDesc = new Map(db.prepare("SELECT icd10_code, description FROM diagnoses WHERE patient_id = ?").all(patient.id).map((d) => [d.icd10_code.toUpperCase(), d.description]));
  const allDx = [...new Set(services.flatMap((s) => String(s.diagnosis_codes || "").split(",").map((x) => x.trim()).filter(Boolean)))];
  const totalCharges = services.reduce((a, s) => a + s.fee_cents, 0);
  const totalPaid = payments.reduce((a, p) => a + p.amount_cents, 0);

  audit(req, "view", "superbill", null, patient.id, `period ${from} to ${to}`);
  const addr = [patient.address_line1, patient.address_line2].filter(Boolean).join(", ");
  const cityLine = [patient.city, [patient.state, patient.zip].filter(Boolean).join(" ")].filter(Boolean).join(", ");

  res.send(page(req, {
    title: "Superbill",
    active: "billing",
    body: html`
      <div class="page-head no-print">
        <a class="btn btn--ghost" href="/ehr/patients/${patient.id}/billing">Back to billing</a>
        <form method="get" action="/ehr/patients/${patient.id}/superbill" class="row">
          <label>From <input type="date" name="from" value="${from}"></label>
          <label>To <input type="date" name="to" value="${to}"></label>
          <button class="btn" type="submit">Update</button>
          <button class="btn btn--primary" type="button" data-print>Print superbill</button>
        </form>
      </div>
      <article class="card superbill">
        <header class="row" style="justify-content:space-between;align-items:flex-start">
          <div>
            <h1 style="margin:0">${PRACTICE.name}</h1>${PRACTICE.ready ? "" : html`<p class="alert alert--warn no-print">Add the clinic's address, NPI and tax ID under <a href="/ehr/admin/clinic">Administration → Clinic settings</a> before giving superbills to patients.</p>`}
            <p class="small" style="margin:.25rem 0 0">${PRACTICE.address}<br>Phone ${PRACTICE.phone}<br>Group NPI ${PRACTICE.npi} · Tax ID ${PRACTICE.taxId}</p>
          </div>
          <div style="text-align:right">
            <h2 style="margin:0">Superbill</h2>
            <p class="small" style="margin:.25rem 0 0">Statement of services<br>${fmtDate(from)} – ${fmtDate(to)}<br>Issued ${fmtDate(today())}</p>
          </div>
        </header>
        <hr>
        <div class="grid grid--2">
          <section>
            <h3>Patient</h3>
            <p class="small">
              <strong>${patient.first_name} ${patient.last_name}</strong><br>
              DOB ${fmtDate(patient.dob)} · MRN ${patient.mrn}${patient.gender ? ` · Gender ${patient.gender}` : ""}<br>
              ${addr ? html`${addr}<br>` : ""}${cityLine ? html`${cityLine}<br>` : ""}
              ${patient.phone ? html`Phone ${patient.phone}` : ""}
            </p>
          </section>
          <section>
            <h3>Insurance</h3>
            ${policies.length ? policies.map((p) => html`<p class="small"><strong>${humanize(p.priority)}:</strong> ${p.payer_name}<br>
              Member ID ${p.member_id || "—"}${p.group_number ? ` · Group ${p.group_number}` : ""}<br>
              Subscriber ${p.subscriber_name || "—"}${p.subscriber_relation ? ` (${p.subscriber_relation})` : ""}</p>`)
              : html`<p class="small">No insurance on file (self-pay).</p>`}
          </section>
        </div>
        ${allDx.length ? html`
          <section>
            <h3>Diagnoses (ICD-10)</h3>
            <ol class="small">${allDx.map((c) => html`<li>${c}${dxDesc.get(c.toUpperCase()) ? ` · ${dxDesc.get(c.toUpperCase())}` : ""}</li>`)}</ol>
          </section>` : ""}
        <section>
          <h3>Services</h3>
          ${services.length ? html`
            <div class="table-wrap"><table class="table">
              <thead><tr><th>DOS</th><th>POS</th><th>Code</th><th>Modifiers</th><th>Description</th><th>ICD-10</th><th class="num">Minutes</th><th class="num">Units</th><th class="num">Fee</th><th>Rendering provider</th></tr></thead>
              <tbody>${services.map((s) => html`
                <tr>
                  <td>${s.date_of_service}</td>
                  <td>${s.pos || ""}</td>
                  <td>${s.cpt_code}</td>
                  <td>${parseModifiers(s.modifier).join(" ")}</td>
                  <td>${s.description || ""}</td>
                  <td>${String(s.diagnosis_codes || "").split(",").join(", ")}</td>
                  <td class="num">${s.minutes != null ? s.minutes : ""}</td>
                  <td class="num">${s.units}</td>
                  <td class="num">${money(s.fee_cents)}</td>
                  <td>${providerName(s)}${s.provider_npi ? html`<br><span class="small">NPI ${s.provider_npi}</span>` : ""}</td>
                </tr>`)}</tbody>
              <tfoot><tr><td colspan="8">Total charges</td><td class="num">${money(totalCharges)}</td><td></td></tr></tfoot>
            </table></div>` : html`<p class="muted">No services in this period.</p>`}
        </section>
        <section>
          <h3>Payments received</h3>
          ${payments.length ? html`
            <div class="table-wrap"><table class="table">
              <thead><tr><th>Date</th><th>Method</th><th>Reference</th><th class="num">Amount</th></tr></thead>
              <tbody>${payments.map((p) => html`<tr><td>${p.received_on}</td><td>${METHOD_LABEL[p.method] || p.method}</td><td>${p.reference || ""}</td><td class="num">${money(p.amount_cents)}</td></tr>`)}</tbody>
              <tfoot><tr><td colspan="3">Total payments</td><td class="num">${money(totalPaid)}</td></tr></tfoot>
            </table></div>` : html`<p class="muted small">No payments received in this period.</p>`}
          <p><strong>Balance for period: ${money(totalCharges - totalPaid)}</strong></p>
        </section>
        <p class="small muted">Provided for the patient to submit to their insurance for possible reimbursement. Payment status with the payer is not guaranteed.</p>
        <p class="small" style="margin-top:2rem">Provider signature: ____________________________ Date: ____________</p>
      </article>`,
  }));
});

module.exports = {
  router, DEFAULT_FEES, ensureDefaultFees, unbilledDoses, suggestCpt, suggestCode, POS_OPTIONS, modifiersFromBody, suggestModifiers,
  checkChargeRules, parseModifiers, minutesFor,
};
