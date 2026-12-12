"use strict";
/*
 * ChartReady TRT sales website (the software, not a clinic):
 *   GET  /software            product page: what it does, screenshots, pricing, what's coming, HIPAA, FAQ, book a demo
 *   POST /software/demo       "Book a demo" form → sales_leads (+ email to EHR_SALES_EMAIL when email is set up)
 *   GET  /ehr/admin/leads     (admin) the leads, with status
 *
 * EHR_SITE_MODE decides what the site root (/) shows: "product" (default) = this page, "ehr" = straight to the EHR
 * sign-in (customer clinics). Pricing lives in PLANS below. Keep every claim on this page true of the shipped product:
 * anything not built yet belongs under COMING.
 */
const crypto = require("node:crypto");
const express = require("express");
const { requirePerm } = require("../auth");
const { audit } = require("../audit");
const { html, raw, page, csrfField, fmtTimestamp } = require("../views");
const { PRODUCT, salesEmail, demoUrl } = require("../product");
const mailer = require("../mailer");

const publicRouter = express.Router();
const router = express.Router();

const PLANS = [
  { name: "Solo", price: 149, blurb: "One prescriber running a lean clinic.",
    features: ["1 prescriber, plus front desk and billing logins", "Everything in the EHR, including the portal and check-in", "Email support"] },
  { name: "Clinic", price: 349, featured: true, blurb: "A clinic with nurses or MAs giving injections.",
    features: ["Up to 5 staff logins", "Everything in Solo", "An onboarding call", "Help moving patients and stock from your old system"] },
  { name: "Multi-site", price: 699, from: true, blurb: "Several locations or a larger team.",
    features: ["More staff and locations, priced per clinic", "Everything in Clinic", "Priority support", "Data setup help"] },
];

/* What it does, grouped the way a TRT clinic thinks about its day. Plain sentences, no slogans. */
const SECTIONS = [
  ["Dosing", [
    ["Dose log and injection schedule", "Each injection, pellet insertion or take-home supply is logged with the lot, dose, volume and site. The next due date follows from the regimen, so the dashboard shows who is due today and who is late."],
    ["Lab monitoring with alerts", "Total and free testosterone, estradiol, hematocrit, hemoglobin, PSA, LH and FSH. Hematocrit over 54%, PSA over 4 or a PSA rise of more than 1.4 in a year raise an alert, and trough levels are checked against a 450–600 ng/dL target by default. Each clinic can change the thresholds."],
    ["Lab trends", "Charts of testosterone, estradiol, hematocrit and PSA over time, next to the symptom scores, so a dose change can be judged at a glance."],
  ]],
  ["Controlled substances", [
    ["A Schedule III ledger", "Every lot received, dose given or dispensed, waste with a witness, adjustment and void is a ledger entry. Balances are calculated, never typed in, and the ledger exports for inspection."],
    ["Stock with lot and expiry", "Open lots show what is on hand. Lots that run low or expire within 30 days show up on the dashboard."],
  ]],
  ["Visits", [
    ["TRT note templates", "Intake with the contraindication screen and baseline labs, follow-up visits with the dose decision, injection notes, lab reviews, contact notes and stop-therapy notes. Latest labs fill in for you, and signed notes can only be changed by addendum."],
    ["Lobby check-in with symptom scores", "Patients check in on their phone or a lobby iPad, confirm their details and insurance, and score energy, libido, mood, sleep, erections and focus from 0 to 10. Staff see the change since the last visit."],
    ["Patient portal", "Patients see appointments and results, message the clinic and download their record."],
  ]],
  ["Billing and data", [
    ["Billing built around injections", "Doses in the log that have not been billed are listed, and one click turns them into 96372 plus the testosterone J-code with units in mg. Superbills carry your NPI and tax ID; your biller or clearinghouse submits the claims."],
    ["A standard FHIR API", "FHIR R4 with SMART on FHIR sign-in, so labs, partners and data warehouses can read records with scoped access."],
    ["Export any time", "Patient records, the audit log, the stock ledger and encrypted backups. Month to month, and the data stays yours."],
  ]],
];

/* On the roadmap, not built. Say so plainly. */
const COMING = [
  ["EPCS e-prescribing", "Sending prescriptions for controlled substances to pharmacies electronically, through a certified partner. Today prescriptions are written and signed in the chart and printed, or recorded from your e-prescribing system."],
  ["Memberships with card-on-file billing", "Monthly TRT memberships charged automatically."],
  ["Lab interfaces", "Orders to and results from Quest and LabCorp. Today results are entered from the lab report."],
  ["Online booking", "Patients pick their own injection slot from your website."],
  ["Telehealth", "Video visits inside the EHR. Today a telehealth appointment carries a link to the video service you already use."],
];

const FAQ = [
  ["Does it submit claims?", "Not yet. It builds the charges, checks codes and units and prints superbills. Your billing service or clearinghouse submits the claims. Many TRT clinics are cash-pay, and that works too."],
  ["Can it e-prescribe testosterone?", "Not yet. Electronic prescribing of controlled substances (EPCS) is on the roadmap through a certified partner. Today you write and sign the prescription in the chart and print it, or record one sent from your e-prescribing system."],
  ["Do lab results come in automatically?", "Not yet. Results are entered from the lab report in a few seconds per draw. Quest and LabCorp interfaces are on the roadmap."],
  ["Can we change the alert thresholds?", "Yes. The hematocrit, PSA and testosterone target defaults follow common guidance, and each clinic can set its own."],
  ["Can staff use it on their phones?", "Yes. It installs to the home screen on iPhone and Android, and nothing is stored on the phone."],
  ["Can we bring our patients from another system?", "Yes. We help import patients, regimens and open stock when you start."],
  ["Is there a contract?", "No. It's month to month, and you can export everything whenever you like."],
];

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function productPage(req, res, { sent = false, error = null, values = {} } = {}, status = 200) {
  const demo = demoUrl();
  const shot = (name, alt, cls = "") => html`<figure class="shot ${cls}"><img src="/ehr/static/product/${name}.jpg?v=3" alt="${alt}" loading="lazy" decoding="async"><figcaption>${alt}</figcaption></figure>`;
  const body = html`
<a class="skip" href="#main">Skip to content</a>
<header class="nav"><div class="wrap nav__in">
  <a class="brand" href="/software">${PRODUCT.name}</a>
  <nav aria-label="Main"><a href="#what-it-does">What it does</a><a href="#pricing">Pricing</a><a href="#coming">What's coming</a><a href="#security">HIPAA</a><a href="#questions">Questions</a></nav>
  <div class="nav__cta"><a href="/ehr/login">Sign in</a><a class="btn" href="#demo">Book a demo</a></div>
</div></header>
<main id="main">
  <section class="intro"><div class="wrap">
    <p class="eyebrow">The EHR for TRT and men's health clinics</p>
    <h1>Doses, labs and controlled-substance stock in one chart.</h1>
    <p class="lede">${PRODUCT.name} logs every injection against a lot, tells you who is due today, flags hematocrit and PSA before the next dose, and keeps the Schedule III ledger that an inspector will ask for. Notes, check-in, a patient portal and billing are built in.</p>
    <p class="intro__ctas"><a class="btn btn--lg" href="#demo">Book a 20-minute demo</a>${demo ? html` <a class="link-arrow" href="${demo}" target="_blank" rel="noopener">or open the demo yourself</a>` : ""}</p>
    ${demo ? html`<p class="small muted">The demo is a made-up clinic with made-up patients. Sign in as <code>provider@example.com</code> with <code>Demo-Password-2026!</code></p>` : ""}
    ${shot("dashboard", "The morning dashboard: doses due today, labs overdue, hematocrit and PSA alerts, and stock running low.")}
  </div></section>

  <section class="note"><div class="wrap note__in">
    <p class="note__label">Why it exists</p>
    <div>
      <p>General EHRs treat testosterone as one more prescription. A TRT clinic runs on a weekly rhythm of injections, trough labs and stock counts, and on catching the hematocrit or PSA that should stop the next dose.</p>
      <p>${PRODUCT.name} does fewer things than the big systems, on purpose, and does those the way a men's health clinic works.</p>
    </div>
  </div></section>

  <section id="what-it-does" class="section"><div class="wrap">
    <h2>What it does</h2>
    <div class="groups">${SECTIONS.map(([g, items]) => html`
      <div class="group"><h3>${g}</h3>
        <dl>${items.map(([t, d]) => html`<div><dt>${t}</dt><dd>${d}</dd></div>`)}</dl></div>`)}</div>
  </div></section>

  <section class="section section--rule" id="screens"><div class="wrap split">
    <div><h2>Every dose, every lab, on the patient's TRT tab</h2>
      <p>The regimen, the dose log with lot and site, the next due date and the lab history sit on one page. Trend charts show testosterone against the target band, with hematocrit and PSA limits drawn in.</p>
      <p>Change the dose and the schedule follows. Put a patient on hold for a high hematocrit and he drops off the due list until you restart him.</p></div>
    ${shot("dosing", "A patient's TRT tab: regimen, dose log and lab trends.")}
  </div></section>

  <section class="section section--rule"><div class="wrap split split--rev">
    ${shot("stock", "Controlled-substance stock: open lots, amounts on hand and expiry dates.")}
    <div><h2>A stock record that balances</h2>
      <p>Receive a lot with its NDC, lot number, expiry and invoice. Each dose given or dispensed takes the volume out of that lot, waste needs a witness, and voids leave a trail. The on-hand amount is always the sum of the ledger.</p>
      <p>Low and expiring lots show on the dashboard, and the full ledger exports as CSV.</p></div>
  </div></section>

  <section class="section section--rule"><div class="wrap split split--phone">
    <div><h2>Patients check themselves in</h2>
      <p>A link goes out before the visit, or the patient taps in on the lobby iPad. He confirms his details, photographs a new insurance card, signs consent and scores his symptoms from 0 to 10. Returning patients can check in with one tap.</p>
      <p>The scores land in the chart next to his labs, so the conversation starts from what changed.</p></div>
    ${shot("checkin-phone", "Check-in on the patient's phone.", "shot--phone")}
  </div></section>

  <section id="pricing" class="section section--tint"><div class="wrap">
    <h2>Pricing</h2>
    <p class="muted">Per clinic, per month. No contract, and a Business Associate Agreement is included.</p>
    <div class="prices-wrap"><table class="prices">
      <thead><tr><th scope="col"></th>${PLANS.map((p) => html`<th scope="col">${p.name}<span>${p.from ? html`<small>from </small>` : ""}$${p.price}<small> / month</small></span></th>`)}</tr></thead>
      <tbody>
        <tr><th scope="row">Best for</th>${PLANS.map((p) => html`<td>${p.blurb}</td>`)}</tr>
        <tr><th scope="row">Includes</th>${PLANS.map((p) => html`<td><ul>${p.features.map((f) => html`<li>${f}</li>`)}</ul></td>`)}</tr>
      </tbody>
    </table></div>
  </div></section>

  <section id="coming" class="section"><div class="wrap split split--text">
    <div><h2>What's coming</h2>
      <p class="muted">These are on the roadmap and not in the product today. We'll tell you when each one ships.</p></div>
    <ul class="plain">${COMING.map(([t, d]) => html`<li><b>${t}.</b> ${d}</li>`)}</ul>
  </div></section>

  <section id="security" class="section section--rule"><div class="wrap split split--text">
    <h2>HIPAA and protected health information</h2>
    <ul class="plain">
      <li><b>A Business Associate Agreement</b> with every clinic.</li>
      <li><b>Access by role.</b> Prescribers, nurses, front desk, billing and administrators each see what their job needs.</li>
      <li><b>Two-factor sign-in</b> with an authenticator app, automatic sign-out and lockout after repeated failures.</li>
      <li><b>An audit log that can't be quietly edited.</b> Every view and change is recorded and chained.</li>
      <li><b>Encrypted backups</b>, restore checks and a full export.</li>
      <li><b>No clinical details in texts or emails.</b> Reminders carry a link and nothing else.</li>
    </ul>
  </div></section>

  <section id="questions" class="section section--rule"><div class="wrap faq">
    <h2>Questions clinics ask</h2>
    ${FAQ.map(([q, a]) => html`<details><summary>${q}</summary><p>${a}</p></details>`)}
  </div></section>

  <section id="demo" class="section section--tint"><div class="wrap demo">
    <div><h2>Book a 20-minute demo</h2>
      <p>We'll walk through a morning at your clinic: the due list, an injection logged against a lot, a lab result that trips the hematocrit alert, a follow-up note and the charges it creates. Bring your stock sheet and your questions.</p></div>
    <form class="demo__form" method="post" action="/software/demo#demo">
      ${sent ? html`<div class="alert alert--success" role="status">Thank you. We'll be in touch within one business day to find a time.</div>` : ""}
      ${error ? html`<div class="alert alert--error" role="alert">${error}</div>` : ""}
      ${sent ? "" : html`
      <div class="form-grid">
        <label>Your name <input name="name" maxlength="120" required value="${values.name || ""}" autocomplete="name"></label>
        <label>Work email <input type="email" name="email" maxlength="160" required value="${values.email || ""}" autocomplete="email"></label>
        <label>Phone <span class="hint">(optional)</span><input type="tel" name="phone" maxlength="40" value="${values.phone || ""}" autocomplete="tel"></label>
        <label>Clinic or organization <input name="organization" maxlength="160" value="${values.organization || ""}" autocomplete="organization"></label>
        <label>Your role <select name="role">${["", "Owner", "Medical director", "Prescriber (MD, DO, NP, PA)", "Nurse / MA", "Office manager", "Billing", "Other"].map((r) => html`<option ${r === values.role ? raw("selected") : ""}>${r}</option>`)}</select></label>
        <label>Number of staff <select name="clinicians">${["", "1–2", "3–5", "6–20", "20+"].map((r) => html`<option ${r === values.clinicians ? raw("selected") : ""}>${r}</option>`)}</select></label>
        <label class="span-all">Anything we should know? <span class="hint">(please leave out any patient information)</span><textarea name="message" rows="3" maxlength="2000">${values.message || ""}</textarea></label>
        <label class="hp" aria-hidden="true">Leave this empty <input name="website" tabindex="-1" autocomplete="off"></label>
      </div>
      <button class="btn btn--lg" type="submit">Request a demo</button>`}
    </form>
  </div></section>
</main>
<footer class="foot"><div class="wrap foot__in">
  <span><b>${PRODUCT.name}</b>, the EHR for TRT and men's health clinics</span>
  <span><a href="/ehr/login">Sign in</a>${demo ? html` · <a href="${demo}" target="_blank" rel="noopener">Demo</a>` : ""}${salesEmail() ? html` · <a href="mailto:${salesEmail()}">${salesEmail()}</a>` : ""}</span>
  <span class="muted small">© ${new Date().getFullYear()} ${PRODUCT.name}. Software for clinics; it does not provide medical care or medical advice.</span>
</div></footer>`;
  res.status(status).set("Cache-Control", "no-cache").send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(PRODUCT.name)}: the EHR for TRT and men's health clinics</title>
<meta name="description" content="ChartReady TRT is the EHR for testosterone replacement and men's health clinics: dose log and injection schedule, hematocrit and PSA alerts, a Schedule III stock ledger, TRT notes, check-in, a patient portal and billing.">
<meta name="theme-color" content="#f6f5f1">
<link rel="icon" href="/ehr/static/icons/icon-32.png" type="image/png">
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=IBM+Plex+Sans:wght@400;500;600&family=Source+Serif+4:ital,opsz,wght@0,8..60,400;0,8..60,600;1,8..60,400&display=swap" rel="stylesheet">
<link rel="stylesheet" href="/ehr/static/product.css?v=4">
</head><body>${body}</body></html>`);
}

publicRouter.get("/", (req, res) => productPage(req, res, { sent: req.query.sent === "1" }));

const attempts = new Map();
const smallForm = express.urlencoded({ extended: false, limit: "20kb" });
publicRouter.post("/demo", smallForm, async (req, res) => {
  const b = req.body || {};
  const v = {};
  for (const [k, n] of [["name", 120], ["email", 160], ["phone", 40], ["organization", 160], ["role", 60], ["clinicians", 20], ["message", 2000]]) v[k] = String(b[k] || "").trim().slice(0, n);
  if (b.website) return productPage(req, res, { sent: true }); // honeypot: pretend success
  const key = crypto.createHash("sha256").update(String(req.ip)).digest("hex");
  const now = Date.now(), a = attempts.get(key) || { n: 0, reset: now + 3600e3 };
  if (now > a.reset) { a.n = 0; a.reset = now + 3600e3; }
  a.n++; attempts.set(key, a);
  if (a.n > 5) return productPage(req, res, { error: "Thanks, we already have your request. We'll be in touch soon.", values: v }, 429);
  if (!v.name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.email)) return productPage(req, res, { error: "Please add your name and a work email.", values: v }, 400);
  const id = Number(req.db.prepare(`INSERT INTO sales_leads (name, email, phone, organization, role, clinicians, message) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(v.name, v.email, v.phone || null, v.organization || null, v.role || null, v.clinicians || null, v.message || null).lastInsertRowid);
  const to = salesEmail();
  const mc = mailer.mailConfig();
  if (to && mc.enabled) {
    const lines = [["Name", v.name], ["Email", v.email], ["Phone", v.phone], ["Organization", v.organization], ["Role", v.role], ["Clinicians", v.clinicians], ["Message", v.message]].filter(([, x]) => x);
    mailer.sendMail({ to, subject: `New ${PRODUCT.name} demo request: ${v.organization || v.name}`,
      text: lines.map(([k, x]) => `${k}: ${x}`).join("\n"),
      html: `<table>${lines.map(([k, x]) => `<tr><td style="color:#5d6b7e;padding:4px 12px 4px 0">${esc(k)}</td><td>${esc(x)}</td></tr>`).join("")}</table>` }, mc)
      .catch((e) => console.error("[sales] lead email failed:", e.message));
  }
  console.log(`[sales] new demo request #${id}`);
  res.redirect(303, "/software?sent=1#demo");
});
publicRouter.get("/thanks", (req, res) => res.redirect("/software?sent=1#demo"));

/* ---------------- Admin: leads ---------------- */
const STATUSES = ["new", "contacted", "demo_scheduled", "won", "lost"];
const LABEL = { new: "New", contacted: "Contacted", demo_scheduled: "Demo scheduled", won: "Won", lost: "Lost" };
router.get("/admin/leads", requirePerm("admin"), (req, res) => {
  const rows = req.db.prepare("SELECT * FROM sales_leads ORDER BY status = 'new' DESC, created_at DESC LIMIT 500").all();
  audit(req, "view", "sales_leads", null, null, `${rows.length}`);
  res.send(page(req, { title: "Sales leads", active: "admin", body: html`
    <div class="page-head"><div><h1>Sales leads</h1><p>Demo requests from the ${PRODUCT.name} website (<a href="/software" target="_blank" rel="noopener">/software</a>).${salesEmail() ? ` New requests are also emailed to ${salesEmail()}.` : " Set EHR_SALES_EMAIL to get an email for each new request."}</p></div>
      <a class="btn btn--sm" href="/ehr/admin">Back to administration</a></div>
    <section class="card">${rows.length ? html`<div class="table-wrap"><table class="table">
      <thead><tr><th>Received</th><th>Name</th><th>Organization</th><th>Contact</th><th>Size</th><th>Status</th></tr></thead>
      <tbody>${rows.map((l) => html`<tr>
        <td class="small">${fmtTimestamp(l.created_at)}</td>
        <td><strong>${l.name}</strong>${l.role ? html`<br><span class="small muted">${l.role}</span>` : ""}${l.message ? html`<br><span class="small">${l.message}</span>` : ""}</td>
        <td>${l.organization || html`<span class="muted">—</span>`}</td>
        <td class="small"><a href="mailto:${l.email}">${l.email}</a>${l.phone ? html`<br><a href="tel:${l.phone}">${l.phone}</a>` : ""}</td>
        <td>${l.clinicians || "—"}</td>
        <td><form class="inline-form" method="post" action="/ehr/admin/leads/${l.id}">${csrfField(req)}
          <select name="status" aria-label="Status for ${l.name}">${STATUSES.map((s) => html`<option value="${s}" ${s === l.status ? raw("selected") : ""}>${LABEL[s]}</option>`)}</select>
          <button class="btn btn--sm" type="submit">Save</button></form></td></tr>`)}</tbody></table></div>`
      : html`<p class="muted">No demo requests yet. Share your website: <strong>/software</strong>.</p>`}</section>` }));
});
router.post("/admin/leads/:id", requirePerm("admin"), (req, res) => {
  const st = String((req.body || {}).status || "");
  if (STATUSES.includes(st)) req.db.prepare("UPDATE sales_leads SET status = ?, updated_at = datetime('now') WHERE id = ?").run(st, Number(req.params.id));
  audit(req, "update", "sales_lead", Number(req.params.id), null, st);
  res.redirect("/ehr/admin/leads");
});

module.exports = { siteRouter: publicRouter, router, PLANS };
