"use strict";
/*
 * Home dashboard (GET /ehr): the TRT clinic's day on one screen.
 *   Tiles   appointments today, doses due or late, labs overdue, lab alerts, stock low or expiring, my unsigned notes,
 *           unbilled charges (each shown only to roles that may see it)
 *   Cards   needs review, doses due today, labs due, stock, today's schedule, check-ins, onboarding, workboard
 * TRT patient lists need clinical:read. Front desk sees the schedule, check-ins and the stock count; billing sees
 * unbilled charges. The full TRT roster stays at /ehr/trt.
 */
const express = require("express");
const { can } = require("../permissions");
const { buildWorkboard, renderWorkboard } = require("../workboard");
const { apptColors, colorFor } = require("../appt-colors");
const { html, page, badge, fmtTime, fmtDate, today, nowLocal, patientName, humanize } = require("../views");

const router = express.Router();

const fmtNum = (n, d = 1) => (n == null ? "" : Number(Number(n).toFixed(d)).toString());

function reviewCard(d) {
  return html`
    <section class="card${d.review.length ? " card--alert" : ""}" aria-labelledby="dash-review">
      <div class="card__head"><h2 id="dash-review">Needs review</h2><a class="btn btn--sm" href="/ehr/trt">All TRT patients</a></div>
      ${d.review.length ? html`<ul class="list-plain stack">${d.review.map((r) => html`
        <li><a href="/ehr/patients/${r.patient_id}/trt"><strong>${r.name}</strong></a> <span class="muted small">MRN ${r.mrn}</span>
          <ul class="list-plain">${r.flags.map((f) => html`<li class="small"><span class="badge badge--bad">Alert</span> ${f.text}</li>`)}</ul></li>`)}</ul>`
        : html`<p class="muted">No lab alerts or overdue labs.</p>`}
    </section>`;
}

function dosesCard(d, t) {
  return html`
    <section class="card" aria-labelledby="dash-doses">
      <div class="card__head"><h2 id="dash-doses">Doses due today</h2></div>
      ${d.dosesDue.length ? html`
        <table class="table">
          <thead><tr><th>Patient</th><th>Regimen</th><th>Last dose</th><th>Due</th><th><span class="visually-hidden">Action</span></th></tr></thead>
          <tbody>${d.dosesDue.map((r) => html`
            <tr>
              <td><a href="/ehr/patients/${r.patient_id}/trt">${r.name}</a></td>
              <td>${r.regimen}</td>
              <td>${r.last ? html`${fmtDate(r.last.given_on)}${r.last.dose_mg != null ? ` · ${fmtNum(r.last.dose_mg, 2)} mg` : ""}` : html`<span class="muted">None</span>`}</td>
              <td>${r.late ? badge("late_cancel", `Late since ${fmtDate(r.next)}`) : r.next === t ? badge("scheduled", "Today") : fmtDate(r.next)}</td>
              <td><a class="btn btn--sm btn--primary" href="/ehr/patients/${r.patient_id}/trt#doses">Record dose</a></td>
            </tr>`)}</tbody>
        </table>` : html`<p class="muted">No doses due today.</p>`}
    </section>`;
}

function labsCard(d) {
  return html`
    <section class="card" aria-labelledby="dash-labs">
      <div class="card__head"><h2 id="dash-labs">Labs due in the next 14 days or overdue</h2></div>
      ${d.labsDue.length ? html`
        <table class="table">
          <thead><tr><th>Patient</th><th>MRN</th><th>Due</th></tr></thead>
          <tbody>${d.labsDue.map((r) => html`
            <tr><td><a href="/ehr/patients/${r.patient_id}/trt">${r.name}</a></td><td>${r.mrn}</td>
              <td>${r.overdue ? badge("denied", `Overdue since ${fmtDate(r.due)}`) : fmtDate(r.due)}</td></tr>`)}</tbody>
        </table>` : html`<p class="muted">No labs due in the next 14 days.</p>`}
    </section>`;
}

function stockCard(d, linked) {
  return html`
    <section class="card" aria-labelledby="dash-stock">
      <div class="card__head"><h2 id="dash-stock">Stock</h2>${linked ? html`<a class="btn btn--sm" href="/ehr/trt/inventory">Open stock</a>` : ""}</div>
      ${d.stock.length ? html`
        <table class="table">
          <thead><tr><th>Product</th><th>Lot</th><th>Expires</th><th>On hand</th></tr></thead>
          <tbody>${d.stock.map((l) => html`
            <tr><td>${l.product}</td><td>${l.lot_number}</td>
              <td>${fmtDate(l.expiration)} ${l.expired ? badge("denied", "Expired") : l.expiring ? badge("draft", "Expiring") : ""}</td>
              <td>${fmtNum(l.on_hand, 2)} mL ${l.low ? badge("draft", "Low") : ""}</td></tr>`)}</tbody>
        </table>` : html`<p class="muted">No lots are low or expiring in the next 30 days.</p>`}
    </section>`;
}

router.get("/", (req, res) => {
  const db = req.db;
  const u = req.user;
  const t = today();
  const mineOnly = u.role === "clinician";
  const clinical = can(u, "clinical:read");
  const appts = can(u, "schedule:read") ? db.prepare(
    `SELECT a.*, p.first_name, p.last_name, p.preferred_name, us.name AS clinician_name
     FROM appointments a JOIN patients p ON p.id = a.patient_id JOIN users us ON us.id = a.clinician_id
     WHERE substr(a.start_at,1,10) = ? ${mineOnly ? "AND a.clinician_id = ?" : ""}
     ORDER BY a.start_at`).all(...(mineOnly ? [t, u.id] : [t])) : [];
  const drafts = can(u, "clinical:write")
    ? db.prepare("SELECT COUNT(*) AS n FROM notes WHERE author_id = ? AND status = 'draft'").get(u.id).n : null;
  const newRequests = can(u, "requests:manage")
    ? db.prepare("SELECT COUNT(*) AS n FROM appointment_requests WHERE status = 'new'").get().n : null;
  const unbilled = can(u, "billing:read")
    ? db.prepare("SELECT COUNT(*) AS n FROM charges WHERE status = 'unbilled'").get().n : null;
  // Stock counts go to every role that runs the front of the clinic; the patient lists need clinical:read.
  const showStock = clinical || u.role === "frontdesk";
  const trt = showStock ? require("./trt").dashboardData(db, u, t) : null;
  const colors = apptColors(db);
  const tile = (label, value, href, tone = "") => value === null || value === undefined ? "" : href ? html`
    <a class="tile${tone && value ? ` tile--${tone}` : ""}" href="${href}"><span class="tile__num">${value}</span><span class="tile__label">${label}</span></a>` : html`
    <div class="tile${tone && value ? ` tile--${tone}` : ""}"><span class="tile__num">${value}</span><span class="tile__label">${label}</span></div>`;
  const hour = Number(nowLocal().slice(11, 13));

  res.send(page(req, {
    title: "Dashboard",
    active: "dashboard",
    body: html`
      <section class="hero">
        <div class="hero__text">
          <p class="hero__date">${fmtDate(t)}</p>
          <h1>Good ${hour < 12 ? "morning" : hour < 17 ? "afternoon" : "evening"}, ${u.name.split(" ")[0]}</h1>
          <p>${appts.length ? `${appts.length} appointment${appts.length === 1 ? "" : "s"} on ${mineOnly ? "your" : "the"} schedule today` : `No appointments on ${mineOnly ? "your" : "the"} schedule today`}${trt && clinical && trt.counts.dosesDue ? ` · ${trt.counts.dosesDue} dose${trt.counts.dosesDue === 1 ? "" : "s"} due` : ""}</p>
        </div>
        <div class="hero__actions no-print">${can(u, "patients:write") ? html`<a class="btn btn--light" href="/ehr/patients/new">New patient</a>` : ""}${can(u, "schedule:write") ? html`<a class="btn btn--glass" href="/ehr/schedule/new">Book appointment</a>` : ""}</div>
      </section>
      ${can(u, "admin") && !require("../clinic").getClinic(db).billingReady ? html`<div class="alert alert--info" role="note"><strong>Finish your clinic setup:</strong> add your logo, group NPI, tax ID and address so they appear on superbills and printouts. <a href="/ehr/admin/clinic">Open Clinic settings</a></div>` : ""}
      <div class="tiles">
        ${tile(mineOnly ? "My appointments today" : "Appointments today", can(u, "schedule:read") ? appts.length : null, "/ehr/schedule")}
        ${clinical ? tile("Doses due or late", trt.counts.dosesDue, "/ehr/trt", "warn") : ""}
        ${clinical ? tile("Labs overdue", trt.counts.labsOverdue, "/ehr/trt", "bad") : ""}
        ${clinical ? tile("Lab alerts", trt.counts.labAlerts, "/ehr/trt", "bad") : ""}
        ${trt ? tile("Stock low or expiring", trt.counts.stock, clinical ? "/ehr/trt/inventory" : null, "warn") : ""}
        ${tile("My unsigned notes", drafts, "/ehr/notes")}
        ${tile("New consult requests", newRequests, "/ehr/requests")}
        ${tile("Unbilled charges", unbilled, "/ehr/billing")}
      </div>
      ${require("../onboarding").onboardingCard(db, u)}
      ${clinical ? reviewCard(trt) : ""}
      ${clinical ? dosesCard(trt, t) : ""}
      ${clinical ? labsCard(trt) : ""}
      ${trt && (clinical || trt.stock.length) ? stockCard(trt, clinical) : ""}
      ${can(u, "schedule:read") ? html`
        <section class="card">
          <div class="card__head"><h2>Today's schedule</h2><a class="btn btn--sm" href="/ehr/schedule">Open schedule</a></div>
          ${appts.length ? html`
            <table class="table">
              <thead><tr><th>Time</th><th>Patient</th><th>Type</th>${mineOnly ? "" : html`<th>Clinician</th>`}<th>Status</th></tr></thead>
              <tbody>${appts.map((a) => html`
                <tr>
                  <td>${fmtTime(a.start_at)}</td>
                  <td><a href="/ehr/patients/${a.patient_id}">${patientName(a)}</a></td>
                  <td><span class="type-dot" style="--appt:${colorFor(colors, a.type)}"></span>${humanize(a.type)}${a.modality === "telehealth" ? html` <span class="pill">Telehealth</span>` : ""}</td>
                  ${mineOnly ? "" : html`<td>${a.clinician_name}</td>`}
                  <td>${badge(a.status)}</td>
                </tr>`)}</tbody>
            </table>` : html`<p class="muted">No appointments today.</p>`}
        </section>` : ""}
      ${require("./checkin").dashboardCard(db, u)}
      ${can(u, "clinical:write") ? renderWorkboard(buildWorkboard(db, u)) : ""}`,
  }));
});

module.exports = { router };
