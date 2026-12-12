"use strict";
/*
 * Clinical documentation for TRT and men's health: the 7 note types in src/note-types.js
 * (TRT intake, TRT visit, visit, injection, lab review, contact, stop therapy / discharge).
 * Drafts are editable by their author only; signing requires re-entering the password and makes the note
 * immutable (corrections are append-only addenda). Signing a TRT visit note records its vitals and symptom
 * scores as a trt_visits row (source 'note') so the TRT tab's trend charts include them.
 */
const express = require("express");
const { requirePerm, verifyPassword } = require("../auth");
const { can } = require("../permissions");
const { audit } = require("../audit");
const { tx } = require("../db");
const { reviewNote } = require("../ai-review");
const O = require("../options");
const NT = require("../note-types");
const trt = require("./trt");
const {
  html, raw, page, chartPage, notFound, csrfField, badge, getPatient, patientName,
  today, nowLocal, fmtDate, fmtTime, fmtTimestamp, humanize, TZ,
} = require("../views");

const router = express.Router();
const { TYPES, TYPE_KEYS, formatsFor, fieldsFor, listOf, isRequired, labAlert } = NT;

/* Contract values (docs/build-contract.md). */
const CLONE_TYPES = ["trt_visit", "visit", "trt_intake", "discharge"];
const COMPLIANCE_TYPES = ["trt_visit", "visit", "trt_intake", "injection"];
const APPT_DEFAULT_TYPE = { consult: "trt_intake", new_patient: "trt_intake", follow_up: "trt_visit", injection: "injection", lab_draw: "lab_review", pellet: "visit" };
const DEFAULT_TYPE = "trt_visit";
const SESSION_PREFILL_TYPES = ["trt_visit", "visit"];

const MAX_TEXT = 20000;
const LATE_HOURS = 48;
const CLONE_THRESHOLD = 0.9;

/* ------------------------------------------------------------------ */
/* Helpers                                                            */
/* ------------------------------------------------------------------ */
const str = (v, max = MAX_TEXT) => (Array.isArray(v) ? String(v[0] ?? "") : String(v ?? "")).trim().slice(0, max);
const arr = (v) => (Array.isArray(v) ? v : v === undefined || v === null || v === "" ? [] : [v]).map(String);
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(new Date(s + "T12:00:00Z"));
const isTime = (s) => /^([01]\d|2[0-3]):[0-5]\d$/.test(s);
const parseContent = (n) => { try { return JSON.parse(n.content || "{}") || {}; } catch { return {}; } };
const userLine = (u) => (u ? `${u.name}${u.credentials ? `, ${u.credentials}` : ""}` : "Unknown");
const empty = (v) => v === undefined || v === null || (Array.isArray(v) ? v.length === 0 : !String(v).trim());
const typeLabel = (n) => (TYPES[n.type] ? TYPES[n.type].label : humanize(n.type));
const lcFirst = (s) => s.replace(/^(\w)(?=[a-z])/, (c) => c.toLowerCase());

/** Documented visit minutes from content.session_start / session_end, or null. */
function sessionMinutes(c) {
  if (!isTime(c.session_start || "") || !isTime(c.session_end || "")) return null;
  const [h1, m1] = c.session_start.split(":").map(Number);
  const [h2, m2] = c.session_end.split(":").map(Number);
  return h2 * 60 + m2 - (h1 * 60 + m1);
}

/** Is signing now more than 48 hours after the service ended (service date + end time, else end of day)? */
function lateInfo(note) {
  if (!note.service_date || !isDate(note.service_date)) return { late: false, hours: 0 };
  const c = parseContent(note);
  const end = `${note.service_date}T${isTime(c.session_end || "") ? c.session_end : "23:59"}`;
  const hours = (Date.parse(`${nowLocal()}:00Z`) - Date.parse(`${end}:00Z`)) / 3.6e6;
  return { late: hours > LATE_HOURS, hours: Math.floor(hours) };
}

/* Copy-forward detection: normalized token Jaccard of the free-text sections against the author's other signed notes. */
function narrativeTokens(note) {
  const c = parseContent(note);
  const text = fieldsFor(note.type).filter((f) => f.kind === "textarea" && !f.noClone).map((f) => c[f.key] || "").join(" ").toLowerCase()
    .replace(/\b\d{1,4}[/.-]\d{1,2}[/.-]\d{1,4}\b/g, " ")
    .replace(/\b\d{1,2}:\d{2}(\s*[ap]\.?m\.?)?/g, " ")
    .replace(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{1,2}(,?\s*\d{4})?/g, " ");
  return new Set(text.match(/[a-z0-9']+/g) || []);
}
function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}
/** The most similar other signed note of the same type, same patient, same author (>= 90%), or null. */
function findClone(db, note) {
  if (!CLONE_TYPES.includes(note.type)) return null;
  const mine = narrativeTokens(note);
  if (!mine.size) return null;
  let best = null;
  const others = db.prepare(`SELECT id, type, format, content, service_date FROM notes
    WHERE patient_id = ? AND author_id = ? AND type = ? AND id <> ? AND status = 'signed'`).all(note.patient_id, note.author_id, note.type, note.id);
  for (const o of others) {
    const sim = jaccard(mine, narrativeTokens(o));
    if (sim >= CLONE_THRESHOLD && (!best || sim > best.similarity)) best = { note_id: o.id, service_date: o.service_date, similarity: sim };
  }
  return best;
}
const cloneMessage = (m) => `This note's narrative is ${m.similarity >= 0.999 ? "identical" : `${Math.round(m.similarity * 100)}% similar`} to your note of ${fmtDate(m.service_date)} for this patient. ` +
  "Payers deny copied-forward documentation. Describe what happened at this visit.";

/** "Nov 9, 2026 at 3:04 PM EST" in clinic time for a UTC SQLite timestamp. */
function signedStamp(utc) {
  const d = new Date(String(utc || "").replace(" ", "T") + "Z");
  if (isNaN(d)) return String(utc || "");
  const date = d.toLocaleDateString("en-US", { timeZone: TZ, month: "short", day: "numeric", year: "numeric" });
  const time = d.toLocaleTimeString("en-US", { timeZone: TZ, hour: "numeric", minute: "2-digit", timeZoneName: "short" });
  return `${date} at ${time}`;
}

function deny(req, res, message) {
  audit(req, "forbidden", null, null, null, `${req.method} ${req.originalUrl}`);
  res.status(403).send(page(req, { title: "Not permitted", active: "notes",
    body: html`<div class="card"><h1>Not permitted</h1><p>${message}</p><p><a href="/ehr/notes">Back to my notes</a></p></div>` }));
}

function loadNote(req, res) {
  const id = Number(req.params.noteId);
  if (!Number.isInteger(id) || id <= 0) { notFound(req, res, "Note"); return null; }
  const note = req.db.prepare(
    `SELECT n.*, u.name AS author_name, u.credentials AS author_credentials,
            s.name AS signer_name, s.credentials AS signer_credentials
     FROM notes n JOIN users u ON u.id = n.author_id LEFT JOIN users s ON s.id = n.signed_by WHERE n.id = ?`).get(id);
  if (!note) { notFound(req, res, "Note"); return null; }
  if (!can(req.user, "clinical:read")) { deny(req, res, "Your role doesn't have access to clinical notes."); return null; }
  const patient = getPatient(req, note.patient_id);
  if (!patient) { notFound(req, res, "Patient"); return null; }
  return { note, patient };
}

function loadPatient(req, res) {
  const patient = getPatient(req, req.params.id);
  if (!patient) { notFound(req, res, "Patient"); return null; }
  return patient;
}

function loadAppointment(req, patientId, rawId) {
  const id = Number(rawId);
  if (!rawId || !Number.isInteger(id) || id <= 0) return { appt: null, error: rawId ? "Invalid appointment." : null };
  const appt = req.db.prepare("SELECT * FROM appointments WHERE id = ? AND patient_id = ?").get(id, patientId);
  return appt ? { appt, error: null } : { appt: null, error: "That appointment doesn't belong to this patient." };
}

/** Open, unexpired controlled-substance lots for the injection note's lot picker. */
function openLots(db) {
  return db.prepare(`SELECT id, product, lot_number, expiration, concentration_mg_ml FROM trt_lots
    WHERE closed_at IS NULL AND expiration >= ? ORDER BY expiration, id`).all(today());
}
const lotLabel = (l) => `Lot ${l.lot_number} · ${l.product} ${l.concentration_mg_ml} mg/mL · expires ${l.expiration}`;

/* ------------------------------------------------------------------ */
/* Reading the form                                                   */
/* ------------------------------------------------------------------ */
/** Read submitted fields into { content, service_date, errors } (draft-level checks only). */
function readForm(body, type, prev = {}, db = null) {
  const content = {};
  const errors = {};
  for (const f of fieldsFor(type)) {
    const k = f.key;
    switch (f.kind) {
      case "textarea": content[k] = str(body[k]); break;
      case "text": content[k] = str(body[k], 500); break;
      case "number": {
        const v = str(body[k], 12);
        const x = Number(v);
        if (v && (!/^\d+(\.\d+)?$/.test(v) || x < f.min || x > f.max)) errors[k] = `${f.label} must be a number from ${f.min} to ${f.max}.`;
        else if (v && f.int && !Number.isInteger(x)) errors[k] = `${f.label} must be a whole number.`;
        else content[k] = v;
        break;
      }
      case "date": {
        const v = str(body[k], 10);
        if (v && !isDate(v)) errors[k] = "Use YYYY-MM-DD.";
        else content[k] = v;
        break;
      }
      case "choice": {
        const v = O.readChoice(body, k, { list: listOf(f, db), other: !!f.other, max: 500 });
        // A value saved earlier that is no longer an option is kept when re-submitted unchanged.
        if (v === undefined && str(body[k]) === String(prev[k] ?? "")) content[k] = prev[k];
        else if (v === undefined) errors[k] = `Choose a valid option for ${f.label}.`;
        else content[k] = v || "";
        break;
      }
      case "checks": {
        const chosen = arr(body[k]);
        content[k] = f.options.filter((o) => chosen.includes(o));
        if (f.other) content[`${k}_other`] = str(body[`${k}_other`], 500);
        if (f.none && content[k].includes(f.none) && (content[k].length > 1 || content[`${k}_other`])) {
          errors[k] = `${f.label}: "${f.none}" can't be combined with other choices.`;
        }
        break;
      }
      case "check": content[k] = str(body[k]) === "1" ? "1" : ""; break;
      case "scores":
        for (const s of trt.SYMPTOMS) {
          const v = str(body[`sx_${s.key}`], 2);
          if (v && !/^(10|\d)$/.test(v)) errors[`sx_${s.key}`] = `${s.label} score must be 0 to 10.`;
          else content[`sx_${s.key}`] = v;
        }
        break;
      case "session":
        content.session_start = str(body.session_start, 5);
        content.session_end = str(body.session_end, 5);
        if (content.session_start && !isTime(content.session_start)) errors.session_start = "Use HH:MM.";
        if (content.session_end && !isTime(content.session_end)) errors.session_end = "Use HH:MM.";
        if (!errors.session_start && !errors.session_end && content.session_start && content.session_end &&
            content.session_end <= content.session_start) errors.session_end = "End time must be after start time.";
        break;
      case "lot": {
        const v = str(body[k], 12);
        if (!v) { content[k] = ""; content.lot = ""; break; }
        if (String(prev[k] ?? "") === v && prev.lot) { content[k] = v; content.lot = prev.lot; break; }
        const lot = db && /^\d+$/.test(v) ? openLots(db).find((l) => String(l.id) === v) : null;
        if (!lot) errors[k] = "Choose an open, unexpired lot.";
        else { content[k] = v; content.lot = lotLabel(lot); }
        break;
      }
      default: break;
    }
  }
  // Keep text an older template version saved under keys this template no longer has.
  for (const e of NT.extraEntries(type, prev)) content[e.key] = prev[e.key];
  const service_date = str(body.service_date, 10);
  if (!service_date) errors.service_date = "Service date is required.";
  else if (!isDate(service_date)) errors.service_date = "Use YYYY-MM-DD.";
  return { content, service_date, errors };
}

/** Requirements for signing. Returns { key: message }. */
function signErrors(note) {
  const c = parseContent(note);
  const errors = {};
  for (const f of fieldsFor(note.type)) {
    if (!isRequired(f, c)) continue;
    if (f.kind === "checks") {
      if (empty(c[f.key]) && empty(c[`${f.key}_other`])) errors[f.key] = `${f.label}: select at least one.`;
    } else if (f.kind === "check") {
      if (c[f.key] !== "1") errors[f.key] = `${f.label}: required to sign.`;
    } else if (empty(c[f.key])) errors[f.key] = `${f.label} is required.`;
  }
  const t = TYPES[note.type];
  if (t && typeof t.validate === "function") Object.assign(errors, t.validate(c));
  if (!note.service_date) errors.service_date = "Service date is required.";
  return errors;
}

/* ------------------------------------------------------------------ */
/* Rendering                                                          */
/* ------------------------------------------------------------------ */
function errorSummary(errors) {
  const list = Object.values(errors || {});
  if (!list.length) return "";
  return html`<div class="alert alert--error" role="alert"><strong>Please fix the following:</strong>
    <ul class="list">${list.map((e) => html`<li>${e}</li>`)}</ul></div>`;
}
const errText = (errors, k) => (errors && errors[k] ? html`<span class="error-text">${errors[k]}</span>` : "");
const reqMark = (f) => (f.required ? html` <span class="hint">(required to sign)</span>`
  : f.requiredWhen ? html` <span class="hint">(required to sign when it applies)</span>` : "");
const hintOf = (f) => (f.hint ? html` <span class="hint">${f.hint}</span>` : "");
const alertBadge = (f, value, s) => {
  const a = f.alert ? labAlert(f.alert, value, s) : null;
  return a ? html` <span class="badge badge--${a.tone}">${a.text}</span>` : "";
};
const SCORE_OPTS = ["", "0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "10"];

function fieldInputs(type, v, errors, ctx) {
  return fieldsFor(type).map((f) => {
    const k = f.key;
    switch (f.kind) {
      case "heading":
        return html`<div class="span-all form-subhead"><h3>${f.label}</h3>${f.hint ? html`<p class="hint">${f.hint}</p>` : ""}</div>`;
      case "info":
        return html`<p class="span-all alert alert--info" role="note">${f.label}
          ${f.link && ctx.patient ? html` <a href="${f.link(ctx.patient)}">${f.linkText || "Open"}</a>` : ""}</p>`;
      case "textarea":
        return html`<label class="span-all">${f.label}${reqMark(f)}${hintOf(f)}
          <textarea name="${k}" rows="${f.rows || 5}">${v[k] || ""}</textarea>${errText(errors, k)}</label>`;
      case "text":
        return html`<label class="span-all">${f.label}${reqMark(f)}${hintOf(f)}
          <input type="text" name="${k}" value="${v[k] || ""}" maxlength="500">${errText(errors, k)}</label>`;
      case "number":
        return html`<label>${f.label}${f.unit ? html` <span class="muted">(${f.unit})</span>` : ""}${reqMark(f)}${alertBadge(f, v[k], ctx.settings)}
          <input type="number" name="${k}" value="${v[k] ?? ""}" min="${f.min}" max="${f.max}" step="${f.int ? "1" : "any"}" inputmode="decimal">${errText(errors, k)}</label>`;
      case "date":
        return html`<label>${f.label}${reqMark(f)}<input type="date" name="${k}" value="${v[k] || ""}">${errText(errors, k)}</label>`;
      case "choice":
        return html`<label>${f.label}${reqMark(f)}${hintOf(f)}
          ${O.choice({ name: k, list: listOf(f, ctx.db), other: !!f.other, value: v[k] || "", placeholder: "Select…" })}${errText(errors, k)}</label>`;
      case "checks": {
        const chosen = Array.isArray(v[k]) ? v[k] : [];
        return html`<fieldset class="span-all"><legend>${f.label}${reqMark(f)}</legend>${f.hint ? html`<p class="hint">${f.hint}</p>` : ""}
          <div class="row">${f.options.map((o) => html`
            <label class="check"><input type="checkbox" name="${k}" value="${o}" ${chosen.includes(o) ? raw("checked") : ""}> ${o}</label>`)}</div>
          ${f.other ? html`<label>Other <input type="text" name="${k}_other" value="${v[`${k}_other`] || ""}" maxlength="500"></label>` : ""}
          ${errText(errors, k)}</fieldset>`;
      }
      case "check":
        return html`<label class="check span-all"><input type="checkbox" name="${k}" value="1" ${v[k] === "1" ? raw("checked") : ""}> ${f.label}${reqMark(f)}</label>
          ${errText(errors, k)}`;
      case "scores":
        return html`<fieldset class="span-all"><legend>${f.label}</legend><div class="form-grid">
          ${trt.SYMPTOMS.map((s) => html`<label>${s.label}<select name="sx_${s.key}">${SCORE_OPTS.map((o) => html`<option value="${o}" ${String(v[`sx_${s.key}`] ?? "") === o ? raw("selected") : ""}>${o === "" ? "Not scored" : o}</option>`)}</select>
            ${errText(errors, `sx_${s.key}`)}</label>`)}
        </div></fieldset>`;
      case "session":
        return html`
          <label>Start time <span class="hint">(optional)</span><input type="time" name="session_start" value="${v.session_start || ""}">${errText(errors, "session_start")}</label>
          <label>End time <span class="hint">(optional)</span><input type="time" name="session_end" value="${v.session_end || ""}">${errText(errors, "session_end")}</label>`;
      case "lot": {
        const lots = ctx.lots || [];
        const cur = String(v[k] || "");
        const opts = [{ value: "", label: lots.length ? "Select…" : "No open lots in stock" }, ...lots.map((l) => ({ value: String(l.id), label: lotLabel(l) }))];
        if (cur && !opts.some((o) => o.value === cur)) opts.push({ value: cur, label: `${v.lot || `Lot #${cur}`} (saved earlier)` });
        return html`<label class="span-all">${f.label}${reqMark(f)} <span class="hint">Open, unexpired lots from controlled-substance stock.</span>
          <select name="${k}">${opts.map((o) => html`<option value="${o.value}" ${o.value === cur ? raw("selected") : ""}>${o.label}</option>`)}</select>${errText(errors, k)}</label>`;
      }
      default: return "";
    }
  });
}

function formCtx(req, patient) {
  return { db: req.db, patient, settings: trt.settings(req.db), lots: openLots(req.db) };
}

function noteForm(req, res, { patient, type, values, errors = {}, action, appointmentId, title, status = 200, noteId }) {
  const format = formatsFor(type)[0];
  const body = html`
    <div class="page-head"><h2>${title}</h2>
      ${noteId ? html`<a class="btn btn--sm" href="/ehr/notes/${noteId}">Cancel</a>` : html`<a class="btn btn--sm" href="/ehr/patients/${patient.id}/notes">Cancel</a>`}</div>
    ${errorSummary(errors)}
    <form method="post" action="${action}" class="card" data-dirty-check>
      ${csrfField(req)}
      <input type="hidden" name="type" value="${type}">
      <input type="hidden" name="format" value="${format}">
      ${appointmentId ? html`<input type="hidden" name="appointment_id" value="${appointmentId}">` : ""}
      <div class="form-grid">
        <label>Service date<input type="date" name="service_date" value="${values.service_date || ""}" required>${errText(errors, "service_date")}</label>
        ${fieldInputs(type, values, errors, formCtx(req, patient))}
      </div>
      <div class="form-actions">
        <button class="btn btn--primary" type="submit">Save draft</button>
        <span class="hint">Drafts can be edited until you sign. Signing happens on the note's review page.</span>
      </div>
    </form>`;
  res.status(status).send(chartPage(req, patient, "notes", body, { title: `${TYPES[type].label} · ${patientName(patient)}` }));
}

function noteBody(note, s) {
  const c = parseContent(note);
  return fieldsFor(note.type).map((f) => {
    if (f.kind === "info") return "";
    if (f.kind === "heading") return html`<h3 class="note-subhead">${f.label}</h3>`;
    const value = NT.displayValue(f, c);
    if (!value && !isRequired(f, c)) return "";
    return html`<div class="note-section"><h3>${f.label}${f.kind === "number" ? alertBadge(f, c[f.key], s) : ""}</h3>
      ${value ? html`<p>${value}</p>` : html`<p class="muted">Not documented</p>`}</div>`;
  }).concat(NT.extraEntries(note.type, c).map((e) => html`<div class="note-section"><h3>${e.label}</h3><p>${e.value}</p></div>`));
}

function signatureLine(note) {
  if (note.status !== "signed") return html`<p class="signature">Draft. Not signed.</p>`;
  return html`<p class="signature">Electronically signed by ${userLine({ name: note.signer_name, credentials: note.signer_credentials })} on ${signedStamp(note.signed_at)}</p>`;
}

/** Results panel for the insurance compliance check (also used by the note scanner). */
function reviewPanel(review) {
  if (!review) return "";
  const SEV = { high: "bad", medium: "warn", low: "info" };
  const all = [...review.rules, ...(review.ai.ok ? review.ai.findings : [])];
  const order = { high: 0, medium: 1, low: 2 };
  all.sort((a, b) => order[a.severity] - order[b.severity]);
  const counts = ["high", "medium", "low"].map((sv) => [sv, all.filter((f) => f.severity === sv).length]);
  return html`
    <section class="card no-print" id="compliance" aria-labelledby="cr-h" tabindex="-1">
      <div class="card__head"><h2 id="cr-h">Insurance compliance check</h2>
        <span class="row">${counts.map(([sv, n]) => html`<span class="badge badge--${SEV[sv]}">${n} ${sv}</span>`)}</span></div>
      ${review.ai.ok ? html`<p><strong>AI summary:</strong> ${review.ai.summary}</p>`
        : review.ai.skipped ? html`<p class="alert alert--info">Rule-based checks only. AI review is off; an administrator can enable it once a BAA with Anthropic is in place.</p>`
        : html`<p class="alert alert--warn">${review.ai.error}</p>`}
      ${all.length ? html`<ul class="list-plain">${all.map((f) => html`
        <li>
          <p class="row" style="margin-bottom:.25rem"><span class="badge badge--${SEV[f.severity] || "muted"}">${f.severity}</span>
            <strong>${f.category}</strong> <span class="pill">${f.source === "ai" ? "AI" : "Rule"}</span></p>
          <p style="margin-bottom:.25rem">${f.issue}</p>
          ${f.quote ? html`<p class="muted small">“${f.quote}”</p>` : ""}
          <p class="small"><strong>Fix:</strong> ${f.suggestion}</p>
        </li>`)}</ul>` : html`<p class="alert alert--success">No documentation problems found.</p>`}
      <p class="hint">Advisory only. Payer rules vary; the clinician remains responsible for the documentation. Nothing in the note was changed.</p>
    </section>`;
}

function renderNote(req, res, { note, patient }, { signErrs = {}, addendumError = "", addendumText = "", status = 200, review = null, lateReason = "" } = {}) {
  const content = parseContent(note);
  const late = note.status === "draft" ? lateInfo(note) : { late: false };
  const addenda = req.db.prepare(
    `SELECT a.*, u.name, u.credentials FROM note_addenda a JOIN users u ON u.id = a.author_id
     WHERE a.note_id = ? ORDER BY a.created_at, a.id`).all(note.id);
  const appt = note.appointment_id ? req.db.prepare("SELECT start_at, type FROM appointments WHERE id = ?").get(note.appointment_id) : null;
  const visitRow = note.type === "trt_visit" ? req.db.prepare("SELECT id FROM trt_visits WHERE note_id = ?").get(note.id) : null;
  const isAuthor = note.author_id === req.user.id;
  const isDraft = note.status === "draft";
  const canWrite = can(req.user, "clinical:write");

  const actions = html`
    <div class="row no-print">
      <button class="btn btn--sm" type="button" data-print>Print</button>
      ${canWrite && COMPLIANCE_TYPES.includes(note.type) ? html`
        <form class="inline-form" method="post" action="/ehr/notes/${note.id}/compliance-review">${csrfField(req)}
          <button class="btn btn--sm btn--primary" type="submit">Check insurance compliance</button></form>` : ""}
      ${isAuthor && isDraft ? html`
        <a class="btn btn--sm" href="/ehr/notes/${note.id}/edit">Edit draft</a>
        <form class="inline-form" method="post" action="/ehr/notes/${note.id}/delete" data-confirm="Delete this draft? This cannot be undone.">
          ${csrfField(req)}<button class="btn btn--sm btn--danger" type="submit">Delete draft</button></form>` : ""}
      ${note.type === "injection" && canWrite ? html`<a class="btn btn--sm btn--ghost" href="/ehr/patients/${patient.id}/trt#doses">Dose log</a>` : ""}
      <a class="btn btn--sm btn--ghost" href="/ehr/patients/${patient.id}/notes">All notes</a>
    </div>`;

  const signForm = isAuthor && isDraft ? html`
    <section class="card no-print" aria-labelledby="sign-h">
      <h2 id="sign-h">Sign note</h2>
      ${errorSummary(signErrs)}
      <form method="post" action="/ehr/notes/${note.id}/sign" class="stack" data-confirm="Sign this note? Signed notes cannot be changed; corrections require an addendum.">
        ${csrfField(req)}
        <p class="muted">By entering your password you attest that this note is accurate and complete. Once signed it cannot be edited.</p>
        ${note.type === "trt_visit" ? html`<p class="hint">Signing adds this visit's vitals and symptom scores to the TRT tab's trend charts.</p>` : ""}
        ${late.late ? html`<div class="alert alert--warn late-entry-prompt" role="note"><strong>Late entry.</strong>
          The visit ended about ${late.hours} hours ago, more than ${LATE_HOURS} hours before signing. This note will be marked as a late entry with today's date and time.
          <label>Late entry reason <span class="hint">(recommended)</span>
            <textarea name="late_entry_reason" rows="2" maxlength="2000">${lateReason}</textarea></label></div>` : ""}
        <label>Password <input type="password" name="password" autocomplete="current-password" required></label>
        <div><button class="btn btn--primary" type="submit">Sign note</button></div>
      </form>
    </section>` : "";

  const addendaSection = html`
    ${addenda.length || !isDraft ? html`<section class="card" aria-labelledby="add-h"><h2 id="add-h">Addenda</h2>
      ${addenda.length ? html`<ul class="list-plain">${addenda.map((a) => html`
        <li><p class="prewrap">${a.content}</p>
          <p class="signature">Addendum by ${userLine(a)} on ${fmtTimestamp(a.created_at)}</p></li>`)}</ul>`
        : html`<p class="muted">No addenda.</p>`}
      ${!isDraft && canWrite ? html`
        <form method="post" action="/ehr/notes/${note.id}/addenda" class="stack no-print">
          ${csrfField(req)}
          <label>Add an addendum <span class="hint">Addenda are permanent and are added below the signed note.</span>
            <textarea name="content" rows="4" required>${addendumText}</textarea>${addendumError ? html`<span class="error-text">${addendumError}</span>` : ""}</label>
          <div><button class="btn" type="submit">Add addendum</button></div>
        </form>` : ""}
    </section>` : ""}`;

  const body = html`
    <div class="page-head"><h2>${typeLabel(note)} ${badge(note.status)}</h2>${actions}</div>
    ${reviewPanel(review)}
    <article class="card">
      <dl class="facts">
        <dt>Patient</dt><dd>${patientName(patient)} (MRN ${patient.mrn})</dd>
        <dt>Service date</dt><dd>${fmtDate(note.service_date)}</dd>
        ${appt ? html`<dt>Appointment</dt><dd>${fmtDate(appt.start_at)} ${fmtTime(appt.start_at)} · ${humanize(appt.type)}</dd>` : ""}
        <dt>Author</dt><dd>${userLine({ name: note.author_name, credentials: note.author_credentials })}</dd>
        ${visitRow ? html`<dt>TRT tab</dt><dd><a href="/ehr/patients/${patient.id}/trt#visits">Vitals and scores added to the visit checks</a></dd>` : ""}
        ${content.late_entry ? html`<dt>Late entry</dt><dd class="late-entry"><span class="badge badge--warn">Late entry</span>
          Entered ${signedStamp(content.late_entry_at)}. Reason: ${content.late_entry_reason || html`<span class="muted">not given</span>`}</dd>` : ""}
      </dl>
      <hr>
      ${noteBody(note, trt.settings(req.db))}
      ${signatureLine(note)}
    </article>
    ${signForm}
    ${addendaSection}`;
  res.status(status).send(chartPage(req, patient, "notes", body, { title: `${typeLabel(note)} · ${patientName(patient)}` }));
}

/* ------------------------------------------------------------------ */
/* Patient notes list                                                 */
/* ------------------------------------------------------------------ */
router.get("/patients/:id/notes", requirePerm("clinical:read"), (req, res) => {
  const patient = loadPatient(req, res);
  if (!patient) return;
  const notes = req.db.prepare(
    `SELECT n.id, n.type, n.format, n.status, n.service_date, n.created_at, n.author_id, u.name AS author_name, u.credentials AS author_credentials,
            (SELECT COUNT(*) FROM note_addenda a WHERE a.note_id = n.id) AS addenda
     FROM notes n JOIN users u ON u.id = n.author_id
     WHERE n.patient_id = ?
     ORDER BY COALESCE(n.service_date, substr(n.created_at,1,10)) DESC, n.id DESC`).all(patient.id);
  audit(req, "view", "note", null, patient.id, "notes list");
  const writer = can(req.user, "clinical:write");
  const body = html`
    <div class="page-head"><h2>Notes</h2></div>
    ${writer ? html`<section class="card no-print" aria-labelledby="new-h">
      <h3 id="new-h">New note</h3>
      <div class="row">${TYPE_KEYS.map((k) => html`<a class="btn btn--sm${k === DEFAULT_TYPE ? " btn--primary" : ""}" href="/ehr/patients/${patient.id}/notes/new?type=${k}">${TYPES[k].label}</a>`)}</div>
    </section>` : ""}
    <section class="card">
      ${notes.length ? html`<div class="table-wrap"><table class="table">
        <thead><tr><th>Date</th><th>Type</th><th>Author</th><th>Status</th></tr></thead>
        <tbody>${notes.map((n) => html`<tr>
          <td><a href="/ehr/notes/${n.id}">${fmtDate(n.service_date || n.created_at)}</a></td>
          <td>${typeLabel(n)}${n.addenda ? html` <span class="pill">${n.addenda} addend${n.addenda === 1 ? "um" : "a"}</span>` : ""}</td>
          <td>${userLine({ name: n.author_name, credentials: n.author_credentials })}</td>
          <td>${badge(n.status)}</td>
        </tr>`)}</tbody></table></div>` : html`<p class="muted">No notes yet.</p>`}
    </section>`;
  res.send(chartPage(req, patient, "notes", body, { title: `Notes · ${patientName(patient)}` }));
});

/* ------------------------------------------------------------------ */
/* New / create                                                       */
/* ------------------------------------------------------------------ */
router.get("/patients/:id/notes/new", requirePerm("clinical:write"), (req, res) => {
  const patient = loadPatient(req, res);
  if (!patient) return;
  const { appt, error } = loadAppointment(req, patient.id, req.query.appointment_id);
  if (error) { req.flash("error", error); return res.redirect(`/ehr/patients/${patient.id}/notes`); }
  let type = String(req.query.type || "");
  if (!TYPES[type]) type = (appt && APPT_DEFAULT_TYPE[appt.type]) || DEFAULT_TYPE;
  const t = TYPES[type];
  const values = { ...(t.prefill ? t.prefill(req.db, patient, req.user) : {}), service_date: today() };
  if (appt) {
    values.service_date = appt.start_at.slice(0, 10);
    if (SESSION_PREFILL_TYPES.includes(type)) { values.session_start = appt.start_at.slice(11, 16); values.session_end = appt.end_at.slice(11, 16); }
  }
  noteForm(req, res, { patient, type, values, action: `/ehr/patients/${patient.id}/notes`,
    appointmentId: appt ? appt.id : null, title: `New ${lcFirst(t.label)}` });
});

router.post("/patients/:id/notes", requirePerm("clinical:write"), (req, res) => {
  const patient = loadPatient(req, res);
  if (!patient) return;
  const type = str(req.body.type);
  if (!TYPES[type]) return res.status(400).send(page(req, { title: "Invalid note", body: html`<div class="card"><h1>Unknown note type</h1></div>` }));
  const format = formatsFor(type)[0];
  const { appt, error } = loadAppointment(req, patient.id, str(req.body.appointment_id));
  const form = readForm(req.body, type, {}, req.db);
  if (error) form.errors.appointment_id = error;
  if (Object.keys(form.errors).length) {
    return noteForm(req, res, { patient, type, values: { ...form.content, service_date: form.service_date },
      errors: form.errors, action: `/ehr/patients/${patient.id}/notes`, appointmentId: appt ? appt.id : null,
      title: `New ${lcFirst(TYPES[type].label)}`, status: 400 });
  }
  const id = Number(req.db.prepare(
    `INSERT INTO notes (patient_id, appointment_id, author_id, type, format, content, status, service_date)
     VALUES (?, ?, ?, ?, ?, ?, 'draft', ?)`).run(patient.id, appt ? appt.id : null, req.user.id, type, format,
    JSON.stringify(form.content), form.service_date).lastInsertRowid);
  audit(req, "create", "note", id, patient.id, type);
  req.flash("success", "Draft saved. Review and sign when complete.");
  res.redirect(`/ehr/notes/${id}`);
});

/* ------------------------------------------------------------------ */
/* My notes                                                           */
/* ------------------------------------------------------------------ */
router.get("/notes", requirePerm("clinical:write"), (req, res) => {
  const cols = `n.id, n.type, n.format, n.status, n.service_date, n.updated_at, n.signed_at, n.patient_id,
                p.first_name, p.last_name, p.preferred_name, p.mrn`;
  const drafts = req.db.prepare(
    `SELECT ${cols} FROM notes n JOIN patients p ON p.id = n.patient_id
     WHERE n.author_id = ? AND n.status = 'draft' ORDER BY n.service_date, n.id`).all(req.user.id);
  const signed = req.db.prepare(
    `SELECT ${cols} FROM notes n JOIN patients p ON p.id = n.patient_id
     WHERE n.author_id = ? AND n.status = 'signed' ORDER BY n.signed_at DESC, n.id DESC LIMIT 25`).all(req.user.id);
  audit(req, "view", "note", null, null, "my notes list");
  const table = (rows, signedCol) => html`<div class="table-wrap"><table class="table">
    <thead><tr><th>Service date</th><th>Patient</th><th>Type</th><th>Status</th><th>${signedCol ? "Signed" : "Last saved"}</th></tr></thead>
    <tbody>${rows.map((n) => html`<tr>
      <td><a href="/ehr/notes/${n.id}">${fmtDate(n.service_date)}</a></td>
      <td><a href="/ehr/patients/${n.patient_id}/notes">${patientName(n)}</a> <span class="muted">${n.mrn}</span></td>
      <td>${typeLabel(n)}</td><td>${badge(n.status)}</td>
      <td>${fmtTimestamp(signedCol ? n.signed_at : n.updated_at)}</td></tr>`)}</tbody></table></div>`;
  res.send(page(req, { title: "My notes", active: "notes", body: html`
    <div class="page-head"><h1>My notes</h1></div>
    <section class="card"><div class="card__head"><h2>Unsigned drafts (${drafts.length})</h2></div>
      ${drafts.length ? table(drafts, false) : html`<p class="muted">No unsigned notes. Nice work.</p>`}</section>
    <section class="card"><div class="card__head"><h2>Recently signed</h2></div>
      ${signed.length ? table(signed, true) : html`<p class="muted">No signed notes yet.</p>`}</section>` }));
});

/* ------------------------------------------------------------------ */
/* View / edit / sign / addenda / delete                              */
/* ------------------------------------------------------------------ */
router.get("/notes/:noteId", requirePerm("clinical:read"), (req, res) => {
  const loaded = loadNote(req, res);
  if (!loaded) return;
  audit(req, "view", "note", loaded.note.id, loaded.patient.id);
  renderNote(req, res, loaded);
});

function editGuard(req, res, note) {
  if (note.author_id !== req.user.id) { deny(req, res, "Only the note's author can edit it."); return false; }
  if (note.status !== "draft") { deny(req, res, "Signed notes can't be edited. Add an addendum instead."); return false; }
  return true;
}

router.get("/notes/:noteId/edit", requirePerm("clinical:write"), (req, res) => {
  const loaded = loadNote(req, res);
  if (!loaded || !editGuard(req, res, loaded.note)) return;
  const { note, patient } = loaded;
  audit(req, "view", "note", note.id, patient.id, "edit form");
  noteForm(req, res, { patient, type: note.type, values: { ...parseContent(note), service_date: note.service_date },
    action: `/ehr/notes/${note.id}/edit`, title: `Edit ${typeLabel(note).toLowerCase()}`, noteId: note.id });
});

router.post("/notes/:noteId/edit", requirePerm("clinical:write"), (req, res) => {
  const loaded = loadNote(req, res);
  if (!loaded || !editGuard(req, res, loaded.note)) return;
  const { note, patient } = loaded;
  const form = readForm(req.body, note.type, parseContent(note), req.db);
  if (Object.keys(form.errors).length) {
    return noteForm(req, res, { patient, type: note.type, values: { ...form.content, service_date: form.service_date }, errors: form.errors,
      action: `/ehr/notes/${note.id}/edit`, title: `Edit ${typeLabel(note).toLowerCase()}`, noteId: note.id, status: 400 });
  }
  const r = req.db.prepare(
    `UPDATE notes SET content = ?, service_date = ?, updated_at = datetime('now')
     WHERE id = ? AND author_id = ? AND status = 'draft'`).run(JSON.stringify(form.content), form.service_date, note.id, req.user.id);
  if (r.changes !== 1) return deny(req, res, "Signed notes can't be edited. Add an addendum instead.");
  audit(req, "update", "note", note.id, patient.id);
  req.flash("success", "Draft saved.");
  res.redirect(`/ehr/notes/${note.id}`);
});

router.post("/notes/:noteId/compliance-review", requirePerm("clinical:write"), async (req, res) => {
  const loaded = loadNote(req, res);
  if (!loaded) return;
  if (!COMPLIANCE_TYPES.includes(loaded.note.type)) return deny(req, res, "Compliance checks apply to billable clinical notes.");
  const review = await reviewNote(req.db, loaded.note);
  audit(req, "compliance_review", "note", loaded.note.id, loaded.patient.id,
    `rules:${review.rules.length} ai:${review.ai.ok ? review.ai.findings.length : review.ai.skipped ? "off" : "error"}`);
  renderNote(req, res, loaded, { review });
});

/** Record a signed TRT visit note's vitals and scores for the TRT tab (once per note). Returns the new row id or null. */
function recordVisitCheck(db, note, content, userId) {
  if (note.type !== "trt_visit") return null;
  if (db.prepare("SELECT id FROM trt_visits WHERE note_id = ?").get(note.id)) return null;
  const row = NT.visitRow(content);
  if (!row) return null;
  const keys = Object.keys(row);
  return Number(db.prepare(`INSERT INTO trt_visits (patient_id, visit_date, ${keys.join(", ")}, source, note_id, entered_by)
    VALUES (?, ?, ${keys.map(() => "?").join(", ")}, 'note', ?, ?)`).run(note.patient_id, note.service_date, ...keys.map((k) => row[k]), note.id, userId).lastInsertRowid);
}

router.post("/notes/:noteId/sign", requirePerm("clinical:write"), (req, res) => {
  const loaded = loadNote(req, res);
  if (!loaded) return;
  const { note, patient } = loaded;
  if (note.author_id !== req.user.id) return deny(req, res, "Only the note's author can sign it.");
  if (note.status !== "draft") return deny(req, res, "This note is already signed.");
  const errors = signErrors(note);
  const late = lateInfo(note);
  const lateReason = str(req.body.late_entry_reason, 2000);
  const clone = findClone(req.db, note);
  const pw = typeof req.body.password === "string" ? req.body.password : "";
  const stored = req.db.prepare("SELECT password_hash FROM users WHERE id = ?").get(req.user.id);
  if (!pw || !stored || !verifyPassword(pw, stored.password_hash)) {
    errors.password = "Password is incorrect. Re-enter your password to sign.";
    audit(req, "sign_failed", "note", note.id, patient.id, "password");
  }
  if (Object.keys(errors).length) {
    if (!errors.password) audit(req, "sign_failed", "note", note.id, patient.id, "incomplete");
    return renderNote(req, res, loaded, { signErrs: errors, status: 400, lateReason });
  }
  const c = parseContent(note);
  if (late.late) Object.assign(c, { late_entry: true, late_entry_reason: lateReason, late_entry_hours: late.hours });
  const result = tx(req.db, () => {
    const r = req.db.prepare(
      `UPDATE notes SET status = 'signed', signed_at = datetime('now'), signed_by = ?, updated_at = datetime('now'),
         content = CASE WHEN ? THEN json_set(?, '$.late_entry_at', datetime('now')) ELSE content END
       WHERE id = ? AND author_id = ? AND status = 'draft'`).run(req.user.id, late.late ? 1 : 0, JSON.stringify(c), note.id, req.user.id);
    if (r.changes !== 1) return null;
    return { visitId: recordVisitCheck(req.db, note, c, req.user.id) };
  });
  if (!result) return deny(req, res, "This note is already signed.");
  audit(req, "sign", "note", note.id, patient.id, [late.late ? "late entry" : "", clone ? `similar to note ${clone.note_id}` : ""].filter(Boolean).join("; ") || null);
  if (result.visitId) audit(req, "create", "trt_visit", result.visitId, patient.id, `from note ${note.id}`);
  req.flash("success", result.visitId ? "Note signed. Vitals and symptom scores were added to the TRT tab." : "Note signed.");
  if (late.late && !lateReason) req.flash("warn", "Signed as a late entry without a reason. Add an addendum explaining the delay.");
  if (clone) req.flash("warn", `Possible copied-forward note: ${cloneMessage(clone)}`);
  res.redirect(`/ehr/notes/${note.id}`);
});

router.post("/notes/:noteId/addenda", requirePerm("clinical:write"), (req, res) => {
  const loaded = loadNote(req, res);
  if (!loaded) return;
  const { note, patient } = loaded;
  if (note.status !== "signed") return deny(req, res, "Addenda can only be added to signed notes. Edit the draft instead.");
  const content = str(req.body.content);
  if (!content) return renderNote(req, res, loaded, { addendumError: "Addendum text is required.", status: 400 });
  const addId = Number(req.db.prepare("INSERT INTO note_addenda (note_id, author_id, content) VALUES (?, ?, ?)")
    .run(note.id, req.user.id, content).lastInsertRowid);
  audit(req, "addendum", "note", note.id, patient.id, `addendum ${addId}`);
  req.flash("success", "Addendum added.");
  res.redirect(`/ehr/notes/${note.id}`);
});

router.post("/notes/:noteId/delete", requirePerm("clinical:write"), (req, res) => {
  const loaded = loadNote(req, res);
  if (!loaded) return;
  const { note, patient } = loaded;
  if (note.author_id !== req.user.id) return deny(req, res, "Only the note's author can delete it.");
  if (note.status !== "draft") return deny(req, res, "Signed notes can't be deleted.");
  const r = req.db.prepare("DELETE FROM notes WHERE id = ? AND author_id = ? AND status = 'draft'").run(note.id, req.user.id);
  if (r.changes !== 1) return deny(req, res, "Signed notes can't be deleted.");
  audit(req, "delete", "note", note.id, patient.id);
  req.flash("success", "Draft deleted.");
  res.redirect(`/ehr/patients/${patient.id}/notes`);
});

module.exports = { router, reviewPanel, TYPES, signErrors, readForm, findClone, lateInfo, sessionMinutes, fieldsFor,
  CLONE_TYPES, COMPLIANCE_TYPES, APPT_DEFAULT_TYPE, DEFAULT_TYPE };
