"use strict";
/*
 * Dashboard workboard: To do / In progress / Done for a clinician's documentation, with signature deadlines.
 *   To do        visits (completed or checked in) that have no note yet             due: visit end + SIGN_HOURS
 *                (injection and lab-draw visits are skipped when the dose or lab is already recorded for that day)
 *   In progress  the clinician's unsigned drafts                                    due: visit end + SIGN_HOURS
 *   Done         notes the clinician signed in the last 7 days
 */
const { html, patientName, fmtDateTime, fmtDate, humanize, today, addDays } = require("./views");
const { countdown } = require("./countdown");
const sup = require("./supervision");

const TYPE_LABELS = { trt_intake: "TRT intake", trt_visit: "TRT visit", visit: "Visit note", injection: "Injection note",
  lab_review: "Lab review", contact: "Contact note", discharge: "Stop therapy / discharge" };
const typeLabel = (t) => TYPE_LABELS[t] || humanize(t);

function buildWorkboard(db, user) {
  const signH = sup.SIGN_HOURS();
  const since = addDays(today(), -30);
  const items = { todo: [], progress: [], done: [] };

  // To do: my visits without a note. An injection visit with a recorded dose, or a lab draw with a recorded lab,
  // that day is already documented in the TRT record.
  const appts = db.prepare(
    `SELECT a.*, p.first_name, p.last_name, p.preferred_name FROM appointments a JOIN patients p ON p.id = a.patient_id
     WHERE a.clinician_id = ? AND a.status IN ('completed','checked_in') AND substr(a.start_at,1,10) >= ?
       AND NOT EXISTS (SELECT 1 FROM notes n WHERE n.appointment_id = a.id)
       AND NOT (a.type = 'injection' AND EXISTS (SELECT 1 FROM trt_doses d WHERE d.patient_id = a.patient_id
         AND d.given_on = substr(a.start_at,1,10) AND d.voided_at IS NULL))
       AND NOT (a.type = 'lab_draw' AND EXISTS (SELECT 1 FROM trt_labs l WHERE l.patient_id = a.patient_id
         AND l.drawn_on = substr(a.start_at,1,10)))
     ORDER BY a.start_at`).all(user.id, since);
  for (const a of appts) {
    const end = sup.localToMs(a.end_at.slice(0, 10), a.end_at.slice(11, 16));
    items.todo.push({ kind: "write", patient: a, patientId: a.patient_id, title: `${humanize(a.type)} on ${fmtDateTime(a.start_at)}`,
      what: "Write and sign the note", dueMs: end + signH * 3.6e6, total: signH,
      href: `/ehr/patients/${a.patient_id}/notes/new?appointment_id=${a.id}`, action: "Write note" });
  }

  // In progress (a): my drafts
  const drafts = db.prepare(
    `SELECT n.*, p.first_name, p.last_name, p.preferred_name, ap.end_at AS appt_end FROM notes n JOIN patients p ON p.id = n.patient_id
     LEFT JOIN appointments ap ON ap.id = n.appointment_id WHERE n.author_id = ? AND n.status = 'draft' ORDER BY n.created_at`).all(user.id);
  for (const n of drafts) {
    const end = sup.serviceEndMs(n, n.appt_end ? { end_at: n.appt_end } : null) || Date.parse(n.created_at.replace(" ", "T") + "Z");
    items.progress.push({ kind: "sign", patient: n, patientId: n.patient_id, title: `${typeLabel(n.type)}${n.service_date ? ` · ${fmtDate(n.service_date)}` : ""}`,
      what: "Waiting on your signature", dueMs: end + signH * 3.6e6, total: signH, href: `/ehr/notes/${n.id}`, action: "Review & sign" });
  }

  // Done: signed in the last 7 days
  const done = db.prepare(
    `SELECT n.*, p.first_name, p.last_name, p.preferred_name FROM notes n JOIN patients p ON p.id = n.patient_id
     WHERE n.status = 'signed' AND n.author_id = ? AND n.signed_at >= datetime('now','-7 days')
     ORDER BY n.signed_at DESC LIMIT 15`).all(user.id);
  for (const n of done) {
    items.done.push({ kind: "done", patient: n, patientId: n.patient_id, title: `${typeLabel(n.type)}${n.service_date ? ` · ${fmtDate(n.service_date)}` : ""}`,
      what: "Signed", href: `/ehr/notes/${n.id}`, action: "View" });
  }

  const now = Date.now();
  const urgent = [...items.todo, ...items.progress].filter((i) => i.dueMs != null && i.dueMs - now < 12 * 3.6e6)
    .sort((a, b) => a.dueMs - b.dueMs);
  items.todo.sort((a, b) => a.dueMs - b.dueMs);
  items.progress.sort((a, b) => a.dueMs - b.dueMs);
  return { ...items, urgent, signH };
}

const iso = (ms) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");

function card(i) {
  return html`<li class="wb-card wb-card--${i.kind}">
    <div class="wb-card__top"><a href="/ehr/patients/${i.patientId}"><strong>${patientName(i.patient)}</strong></a>
      ${i.dueMs != null ? countdown(iso(i.dueMs), i.total) : html`<span class="badge badge--good">Done</span>`}</div>
    <p class="wb-card__title">${i.title}</p>
    <p class="wb-card__what muted small">${i.what}</p>
    <a class="btn btn--sm${i.kind === "done" ? "" : " btn--primary"}" href="${i.href}">${i.action}</a>
  </li>`;
}

function renderWorkboard(wb) {
  const col = (key, title, list, empty) => html`
    <section class="wb-col wb-col--${key}" aria-labelledby="wb-${key}">
      <h3 id="wb-${key}">${title} <span class="pill">${list.length}</span></h3>
      ${list.length ? html`<ul class="wb-list">${list.map(card)}</ul>` : html`<p class="muted small">${empty}</p>`}
    </section>`;
  return html`
    ${wb.urgent.length ? html`
      <section class="card card--alert wb-alert" role="alert" aria-labelledby="wb-alert-h">
        <h2 id="wb-alert-h">Signatures due</h2>
        <p class="muted small">Clinicians sign within ${wb.signH} hours of the visit.</p>
        <ul class="list-plain">${wb.urgent.map((i) => html`<li class="row">
          ${countdown(iso(i.dueMs), i.total)} <a href="${i.href}"><strong>${patientName(i.patient)}</strong></a>
          <span class="muted">${i.title} · ${i.what}</span></li>`)}</ul>
      </section>` : ""}
    <section class="card" aria-labelledby="wb-h">
      <div class="card__head"><h2 id="wb-h">Workboard</h2>
        <span class="muted small">Sign within ${wb.signH} h of the visit</span></div>
      <div class="wb">
        ${col("todo", "To do", wb.todo, "No visits waiting for a note.")}
        ${col("progress", "In progress", wb.progress, "Nothing waiting on a signature.")}
        ${col("done", "Done", wb.done, "Nothing signed in the last 7 days.")}
      </div>
    </section>`;
}

module.exports = { buildWorkboard, renderWorkboard, typeLabel };
