"use strict";
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { start } = require("./helpers");

let t;
before(async () => { t = await start(); });
after(async () => { await t.stop(); });

test("no repo-root clinic website is served, and source files are not", async () => {
  const c = t.client();
  assert.equal((await c.get("/")).status, 302); // sales page by default (EHR_SITE_MODE)
  for (const p of ["/index.html", "/services.html", "/crisis.html", "/assets/css/styles.css", "/ehr/src/db.js", "/ehr/package.json", "/.git/config", "/README.md", "/ehr/data/ehr.sqlite"]) {
    const r = await c.get(p);
    assert.notEqual(r.status, 200, p);
  }
});

test("EHR requires login", async () => {
  const r = await t.client().get("/ehr/patients");
  assert.equal(r.status, 302);
  assert.match(r.location, /^\/ehr\/login/);
});

test("login with bad password fails and is audited", async () => {
  const r = await t.client().post("/ehr/login", { email: "admin@example.com", password: "wrong" });
  assert.equal(r.status, 401);
  const row = t.db.prepare("SELECT * FROM audit_log WHERE action = 'login_failed' ORDER BY id DESC").get();
  assert.ok(row);
});

test("account locks after repeated failures", async () => {
  const c = t.client();
  for (let i = 0; i < 5; i++) await c.post("/ehr/login", { email: "billing@example.com", password: "nope" });
  const r = await c.post("/ehr/login", { email: "billing@example.com", password: "Test-Password-123!" });
  assert.equal(r.status, 429);
  t.db.prepare("UPDATE users SET locked_until = NULL, failed_logins = 0 WHERE email = 'billing@example.com'").run();
});

test("login, dashboard, logout", async () => {
  const c = await t.login("nurse");
  const d = await c.get("/ehr");
  assert.equal(d.status, 200);
  assert.match(d.text, /Today's schedule/);
  assert.equal(d.headers.get("cache-control"), "no-store");
  const out = await c.post("/ehr/logout");
  assert.equal(out.status, 302);
  assert.equal((await c.get("/ehr")).status, 302);
});

test("POST without CSRF token is rejected", async () => {
  const c = await t.login("admin");
  const r = await c.post("/ehr/logout", { _csrf: "bogus" });
  assert.equal(r.status, 403);
});

test("cross-origin POST is rejected", async () => {
  const c = await t.login("admin");
  const r = await c.request("POST", "/ehr/logout", { _csrf: c.csrf }, { headers: { origin: "https://evil.example" } });
  assert.equal(r.status, 403);
});

test("security headers present", async () => {
  const r = await t.client().get("/ehr/login");
  assert.match(r.headers.get("content-security-policy"), /frame-ancestors 'none'/);
  assert.equal(r.headers.get("x-content-type-options"), "nosniff");
});

test("html helper escapes interpolations", () => {
  const { html } = require("../src/views");
  assert.equal(String(html`<p>${"<script>"}</p>`), "<p>&lt;script&gt;</p>");
});

test("home-screen app: manifest, service worker and icons load without signing in", async () => {
  const c = t.client();
  const m = await c.get("/ehr/manifest.webmanifest");
  assert.equal(m.status, 200);
  const man = JSON.parse(m.text);
  assert.equal(man.display, "standalone");
  assert.equal(man.start_url, "/ehr");
  assert.match(man.description, /TRT/);
  assert.doesNotMatch(m.text, /Behavioral/i);
  const sw = await c.get("/ehr/sw.js");
  assert.equal(sw.status, 200);
  assert.match(sw.headers.get("content-type"), /javascript/);
  assert.equal(sw.headers.get("service-worker-allowed"), "/ehr");
  assert.doesNotMatch(sw.text, /caches\.open\([^)]*\)\.then\(\(c\) => c\.addAll/); // caches only the offline page
  for (const f of ["icons/icon-180.png", "icons/icon-512.png", "offline.html"]) assert.equal((await c.get(`/ehr/static/${f}`)).status, 200, f);
  const login = await c.get("/ehr/login");
  assert.match(login.text, /apple-touch-icon/);
  assert.match(login.text, /rel="manifest"/);
});

const navLinks = (html) => [...html.split('<aside class="sidebar"')[1].split("</aside>")[0].matchAll(/<a href="(\/ehr[^"]*)"[^>]*>.*?<span>([^<]+)<\/span>/g)].map((m) => [m[1], m[2]]);

test("navigation: TRT items, consult requests, TRT settings; product name and tagline", async () => {
  const admin = await t.login("admin");
  const dash = await admin.get("/ehr");
  const nav = navLinks(dash.text);
  assert.deepEqual(nav.map(([, l]) => l), ["Dashboard", "Patients", "Schedule", "TRT patients", "Stock", "My notes", "Messages", "Prescriptions",
    "Note scanner", "Consult requests", "Billing", "TRT settings", "Security", "Backups", "Administration"]);
  assert.ok(nav.some(([h, l]) => h === "/ehr/trt/inventory" && l === "Stock"));
  assert.ok(nav.some(([h, l]) => h === "/ehr/trt/settings" && l === "TRT settings"));
  assert.doesNotMatch(dash.text, /Hormone therapy|Intake requests|Census/);
  assert.match(dash.text, /EHR for TRT and men&#39;s health clinics/);
  // Phone tab bar: Home, Patients, Schedule, TRT
  const bottom = dash.text.split('<nav class="bottomnav"')[1].split("<details")[0];
  assert.deepEqual([...bottom.matchAll(/<span>([^<]+)<\/span>/g)].map((m) => m[1]), ["Home", "Patients", "Schedule", "TRT"]);
  // Stock page highlights Stock
  const stock = await admin.get("/ehr/trt/inventory");
  assert.match(stock.text, /<a href="\/ehr\/trt\/inventory" aria-current="page">/);
  // Front desk and billing see no TRT items
  for (const key of ["frontdesk", "billing"]) {
    const labels = navLinks((await (await t.login(key)).get("/ehr")).text).map(([, l]) => l);
    assert.ok(!labels.includes("TRT patients") && !labels.includes("Stock") && !labels.includes("TRT settings"), key);
  }
});

test("chart tabs: Overview, TRT, Notes, Appointments, Prescriptions, Billing, Portal, Pictures; New note is a TRT visit", async () => {
  const c = await t.login("provider");
  const pid = t.ctx.patients[0];
  const r = await c.get(`/ehr/patients/${pid}`);
  assert.equal(r.status, 200);
  const tabs = r.text.split('<nav class="tabs"')[1].split("</nav>")[0];
  assert.deepEqual([...tabs.matchAll(/>([^<>]+)<\/a>/g)].map((m) => m[1]), ["Overview", "TRT", "Notes", "Appointments", "Prescriptions", "Billing", "Portal", "Pictures"]);
  assert.match(tabs, new RegExp(`href="/ehr/patients/${pid}/trt"`));
  assert.match(r.text, new RegExp(`href="/ehr/patients/${pid}/notes/new\\?type=trt_visit">New note`));
  const fd = await t.login("frontdesk");
  const ft = (await fd.get(`/ehr/patients/${pid}`)).text.split('<nav class="tabs"')[1].split("</nav>")[0];
  assert.doesNotMatch(ft, />TRT</);
});

test("dashboard: TRT tiles and cards for clinicians; front desk sees stock counts only; billing sees unbilled charges", async () => {
  const { today, addDays } = require("../src/views");
  const db = t.db;
  const tday = today();
  const pid = t.ctx.patients[7];
  // A patient on weekly cypionate, last dose 8 days ago (dose due), hematocrit above the limit, labs overdue
  db.prepare("DELETE FROM trt_programs WHERE patient_id = ?").run(pid);
  db.prepare(`INSERT INTO trt_programs (patient_id, status, medication, route, dose_mg, frequency_days, start_date)
    VALUES (?, 'active', 'cypionate', 'im', 100, 7, ?)`).run(pid, addDays(tday, -400));
  db.prepare("INSERT INTO trt_labs (patient_id, drawn_on, timing, total_t, hematocrit, psa) VALUES (?, ?, 'baseline', 250, 45, 0.8)").run(pid, addDays(tday, -410));
  db.prepare("INSERT INTO trt_labs (patient_id, drawn_on, total_t, hematocrit, psa) VALUES (?, ?, 600, 55.5, 0.9)").run(pid, addDays(tday, -300));
  db.prepare("INSERT INTO trt_doses (patient_id, given_on, kind, medication, dose_mg) VALUES (?, ?, 'administered', 'cypionate', 100)").run(pid, addDays(tday, -8));
  // A lot that expires soon
  const lot = Number(db.prepare(`INSERT INTO trt_lots (product, lot_number, expiration, concentration_mg_ml, received_on)
    VALUES ('Testosterone cypionate 200 mg/mL', 'DASH-LOT-1', ?, 200, ?)`).run(addDays(tday, 10), addDays(tday, -30)).lastInsertRowid);
  db.prepare("INSERT INTO trt_ledger (lot_id, event, quantity_ml, occurred_on) VALUES (?, 'received', 10, ?)").run(lot, addDays(tday, -30));
  const name = db.prepare("SELECT last_name FROM patients WHERE id = ?").get(pid).last_name;

  const prov = await (await t.login("provider")).get("/ehr");
  assert.equal(prov.status, 200);
  for (const label of ["Doses due or late", "Labs overdue", "Lab alerts", "Stock low or expiring", "My unsigned notes"]) assert.match(prov.text, new RegExp(label), label);
  for (const h of ["Needs review", "Doses due today", "Labs due in the next 14 days or overdue", "Stock", "Today.s schedule"]) assert.match(prov.text, new RegExp(`<h2[^>]*>${h}</h2>`), h);
  const review = prov.text.split(">Needs review</h2>")[1].split("</section>")[0];
  assert.match(review, new RegExp(name));
  assert.match(review, /Hematocrit 55\.5%/);
  assert.match(review, /Labs overdue/);
  assert.match(review, new RegExp(`href="/ehr/patients/${pid}/trt"`));
  const doses = prov.text.split(">Doses due today</h2>")[1].split("</section>")[0];
  assert.match(doses, new RegExp(name));
  assert.match(doses, /Late since/);
  assert.match(doses, new RegExp(`href="/ehr/patients/${pid}/trt#doses">Record dose`));
  assert.match(prov.text, /DASH-LOT-1/);
  assert.match(prov.text, /href="\/ehr\/trt\/inventory"/);

  const fd = await (await t.login("frontdesk")).get("/ehr");
  assert.equal(fd.status, 200);
  assert.match(fd.text, /Stock low or expiring/);
  assert.match(fd.text, /DASH-LOT-1/);
  assert.doesNotMatch(fd.text, /Needs review|Doses due|Lab alerts|Hematocrit/);
  assert.doesNotMatch(fd.text, /href="\/ehr\/trt\/inventory"/);

  const bill = await (await t.login("billing")).get("/ehr");
  assert.equal(bill.status, 200);
  assert.match(bill.text, /Unbilled charges/);
  assert.doesNotMatch(bill.text, /Needs review|Stock low|DASH-LOT-1|Hematocrit/);
});
