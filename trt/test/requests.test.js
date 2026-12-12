"use strict";
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { start } = require("./helpers");
const requests = require("../src/routes/requests");

let t;
before(async () => { t = await start(); });
after(async () => { await t.stop(); });
beforeEach(() => requests.__resetRateLimit());

const valid = (extra = {}) => ({
  first_name: "  Avery ", last_name: "Fixture", preferred_name: "", date_of_birth: "1990-05-06",
  phone: "(555) 010-3001", email: "avery.fixture@example.com", contact_method: "text", voicemail_ok: "yes",
  service: "low-t-symptoms", preferred_time: "weekday-morning", insurance_provider: "Demo Plan",
  how_heard: "search", reason: "Testing the form.", consent: "yes", website: "", ...extra,
});
const latest = () => t.db.prepare("SELECT * FROM appointment_requests ORDER BY id DESC").get();
const count = () => t.db.prepare("SELECT COUNT(*) AS n FROM appointment_requests").get().n;

test("public JSON submit stores a mapped, trimmed request", async () => {
  const r = await t.client().post("/api/appointment-requests", valid({ last_name: "JsonCase" }), { json: true });
  assert.equal(r.status, 201);
  assert.deepEqual(JSON.parse(r.text), { ok: true });
  assert.doesNotMatch(r.text, /Avery|JsonCase/);
  const row = latest();
  assert.equal(row.first_name, "Avery");
  assert.equal(row.last_name, "JsonCase");
  assert.equal(row.dob, "1990-05-06");
  assert.equal(row.ok_voicemail, "yes");
  assert.equal(row.insurance, "Demo Plan");
  assert.equal(row.service, "low_t_symptoms");
  assert.equal(row.visit_preference, "weekday_morning");
  assert.equal(row.referral_source, "search");
  assert.equal(row.care_for, null);
  assert.equal(row.preferred_name, null);
  assert.equal(row.status, "new");
  assert.ok(row.ip);
  assert.equal(r.headers.get("cache-control"), "no-store");
});

test("public urlencoded HTML form post redirects 303", async () => {
  const r = await t.client().request("POST", "/api/appointment-requests", valid({ last_name: "FormCase" }),
    { headers: { accept: "text/html,application/xhtml+xml,*/*;q=0.8" } });
  assert.equal(r.status, 303);
  assert.equal(r.location, "/request?submitted=1");
  assert.equal(latest().last_name, "FormCase");
});

test("urlencoded fetch without HTML accept gets JSON", async () => {
  const r = await t.client().post("/api/appointment-requests", valid({ email: "" }));
  assert.equal(r.status, 201);
});

test("validation errors return 400 with field messages and store nothing", async () => {
  const before = count();
  const cases = [
    [{ first_name: "" }, "first_name"],
    [{ last_name: "x".repeat(101) }, "last_name"],
    [{ phone: "", email: "" }, "phone"],
    [{ email: "not-an-email" }, "email"],
    [{ consent: "" }, "consent"],
    [{ reason: "x".repeat(1001) }, "reason"],
    [{ service: "brain-surgery" }, "service"],
    [{ service: "" }, "service"],
    [{ preferred_time: "midnight" }, "visit_preference"],
    [{ how_heard: "carrier-pigeon" }, "referral_source"],
    [{ date_of_birth: "2999-01-01" }, "dob"],
  ];
  for (const [extra, field] of cases) {
    const body = valid(extra);
    if (extra.consent === "") delete body.consent;
    const r = await t.client().post("/api/appointment-requests", body, { json: true });
    requests.__resetRateLimit();
    assert.equal(r.status, 400, field);
    const j = JSON.parse(r.text);
    assert.equal(j.error, "validation");
    assert.ok(j.fields[field], `expected error for ${field}`);
    assert.doesNotMatch(r.text, /Avery/);
  }
  assert.equal(count(), before);
});

test("email only (no phone) is accepted", async () => {
  const r = await t.client().post("/api/appointment-requests", valid({ phone: "" }), { json: true });
  assert.equal(r.status, 201);
});

test("honeypot returns 200 ok and stores nothing", async () => {
  const before = count();
  const r = await t.client().post("/api/appointment-requests", valid({ website: "http://spam.example" }), { json: true });
  assert.equal(r.status, 200);
  assert.deepEqual(JSON.parse(r.text), { ok: true });
  assert.equal(count(), before);
});

test("rate limit: 6th submission in 10 minutes gets 429", async () => {
  const c = t.client();
  for (let i = 0; i < 5; i++) {
    const r = await c.post("/api/appointment-requests", valid(), { json: true });
    assert.equal(r.status, 201);
  }
  const r = await c.post("/api/appointment-requests", valid(), { json: true });
  assert.equal(r.status, 429);
  assert.deepEqual(JSON.parse(r.text), { error: "rate_limited" });
  requests.__resetRateLimit();
  assert.equal((await c.post("/api/appointment-requests", valid(), { json: true })).status, 201);
});

test("inbox requires login and the requests:manage permission", async () => {
  const anon = await t.client().get("/ehr/requests");
  assert.equal(anon.status, 302);
  assert.match(anon.location, /^\/ehr\/login/);
  for (const key of ["billing", "nurse"]) {
    const c = await t.login(key);
    assert.equal((await c.get("/ehr/requests")).status, 403, key);
    const id = latest().id;
    assert.equal((await c.get(`/ehr/requests/${id}`)).status, 403, key);
    assert.equal((await c.post(`/ehr/requests/${id}`, { status: "closed" })).status, 403, key);
  }
  for (const key of ["frontdesk", "admin"]) {
    const c = await t.login(key);
    assert.equal((await c.get("/ehr/requests")).status, 200, key);
  }
});

test("inbox filters by status, shows age, and is audited", async () => {
  const c = await t.login("frontdesk");
  const open = await c.get("/ehr/requests");
  assert.match(open.text, /Skyler/);         // core seed, status new
  assert.match(open.text, /Jordan/);         // module seed, contacted
  assert.doesNotMatch(open.text, /Quinn/);   // closed
  assert.match(open.text, /days? ago|hours? ago|just now/);
  const closed = await c.get("/ehr/requests?status=closed");
  assert.match(closed.text, /Quinn/);
  assert.doesNotMatch(closed.text, /Skyler/);
  const all = await c.get("/ehr/requests?status=all");
  assert.match(all.text, /Quinn/);
  assert.match(all.text, /Skyler/);
  const a = t.db.prepare("SELECT * FROM audit_log WHERE action='view' AND entity_type='appointment_request' AND entity_id IS NULL ORDER BY id DESC").get();
  assert.ok(a);
  assert.equal(a.user_id, c.userId);
});

test("detail view is audited, escapes content, and update changes status + notes", async () => {
  await t.client().post("/api/appointment-requests", valid({ first_name: "<script>x</script>", last_name: "Escape" }), { json: true });
  const id = latest().id;
  const c = await t.login("frontdesk");
  const d = await c.get(`/ehr/requests/${id}`);
  assert.equal(d.status, 200);
  assert.doesNotMatch(d.text, /<script>x<\/script>/);
  assert.match(d.text, /&lt;script&gt;/);
  assert.ok(t.db.prepare("SELECT 1 FROM audit_log WHERE action='view' AND entity_type='appointment_request' AND entity_id=?").get(id));

  const u = await c.post(`/ehr/requests/${id}`, { status: "contacted", staff_notes: "Called, left message." });
  assert.equal(u.status, 302);
  assert.equal(u.location, `/ehr/requests/${id}`);
  const row = t.db.prepare("SELECT * FROM appointment_requests WHERE id=?").get(id);
  assert.equal(row.status, "contacted");
  assert.equal(row.staff_notes, "Called, left message.");
  assert.equal(row.handled_by, c.userId);
  const au = t.db.prepare("SELECT * FROM audit_log WHERE action='update' AND entity_type='appointment_request' AND entity_id=? ORDER BY id DESC").get(id);
  assert.ok(au);
  assert.doesNotMatch(au.detail, /Called/);
  const after = await c.get(`/ehr/requests/${id}`);
  assert.match(after.text, /Request updated/);

  assert.equal((await c.post(`/ehr/requests/${id}`, { status: "bogus" })).status, 302);
  assert.equal(t.db.prepare("SELECT status FROM appointment_requests WHERE id=?").get(id).status, "contacted");
  assert.equal((await c.get("/ehr/requests/999999")).status, 404);
});

test("convert creates a patient with an MRN, links the request, and audits", async () => {
  await t.client().post("/api/appointment-requests", valid({ first_name: "Convert", last_name: "Me", phone: "(555) 010-3999", email: "convert.me@example.com" }), { json: true });
  const id = latest().id;
  const c = await t.login("frontdesk");
  const r = await c.post(`/ehr/requests/${id}/convert`, {});
  assert.equal(r.status, 302);
  const m = r.location.match(/^\/ehr\/patients\/(\d+)$/);
  assert.ok(m, r.location);
  const p = t.db.prepare("SELECT * FROM patients WHERE id=?").get(Number(m[1]));
  assert.match(p.mrn, /^CR-\d{6}$/);
  assert.equal(p.first_name, "Convert");
  assert.equal(p.dob, "1990-05-06");
  assert.equal(p.preferred_contact, "text");
  assert.equal(p.ok_voicemail, 1);
  const row = t.db.prepare("SELECT * FROM appointment_requests WHERE id=?").get(id);
  assert.equal(row.patient_id, p.id);
  assert.equal(row.status, "contacted");
  assert.ok(t.db.prepare("SELECT 1 FROM audit_log WHERE action='create' AND entity_type='patient' AND entity_id=?").get(p.id));

  // Converting again doesn't create a second patient.
  const n = t.db.prepare("SELECT COUNT(*) AS n FROM patients").get().n;
  await c.post(`/ehr/requests/${id}/convert`, {});
  assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM patients").get().n, n);

  // A later request from the same person shows the duplicate and can be linked.
  await t.client().post("/api/appointment-requests", valid({ first_name: "convert", last_name: "ME", phone: "555.010.3999", email: "" }), { json: true });
  const id2 = latest().id;
  const d = await c.get(`/ehr/requests/${id2}`);
  assert.match(d.text, new RegExp(p.mrn));
  assert.match(d.text, /Name and date of birth/);
  assert.match(d.text, /Phone/);
  const l = await c.post(`/ehr/requests/${id2}/convert`, { patient_id: p.id });
  assert.equal(l.location, `/ehr/patients/${p.id}`);
  assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM patients").get().n, n);
  assert.equal(t.db.prepare("SELECT patient_id FROM appointment_requests WHERE id=?").get(id2).patient_id, p.id);
});

test("convert without a DOB asks for one", async () => {
  await t.client().post("/api/appointment-requests", valid({ date_of_birth: "", last_name: "NoDob" }), { json: true });
  const id = latest().id;
  const c = await t.login("admin");
  const page1 = await c.get(`/ehr/requests/${id}`);
  assert.match(page1.text, /name="dob"/);
  const n = t.db.prepare("SELECT COUNT(*) AS n FROM patients").get().n;
  const r = await c.post(`/ehr/requests/${id}/convert`, {});
  assert.equal(r.status, 400);
  assert.match(r.text, /date of birth/i);
  assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM patients").get().n, n);
  const ok = await c.post(`/ehr/requests/${id}/convert`, { dob: "1985-01-02" });
  assert.equal(ok.status, 302);
  const row = t.db.prepare("SELECT * FROM appointment_requests WHERE id=?").get(id);
  assert.ok(row.patient_id);
  assert.equal(row.dob, "1985-01-02");
});

/* ---------------- public "Request a consult" page ---------------- */

// src/app.js does not mount pageRouter yet (the integrator adds `app.use("/request", noStore, require("./routes/requests").pageRouter)`),
// so these tests mount it on a small app the same way, next to the public API.
async function publicApp() {
  const express = require("express");
  const app = express();
  app.use((req, res, next) => { req.db = t.db; next(); });
  app.use(express.urlencoded({ extended: false, limit: "200kb" }));
  app.use("/request", requests.pageRouter);
  app.use("/api", requests.publicRouter);
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const form = (path, body) => fetch(base + path, { method: "POST", redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "text/html" }, body: new URLSearchParams(body).toString() });
  return { base, form, stop: () => new Promise((r) => server.close(r)) };
}

test("consult request page: TRT wording, reason/time/how-heard dropdowns, honeypot, no BH wording", async () => {
  const p = await publicApp();
  try {
    const r = await fetch(p.base + "/request");
    assert.equal(r.status, 200);
    const text = await r.text();
    assert.match(text, /<h1>Request a consult<\/h1>/);
    assert.match(text, /action="\/api\/appointment-requests"/);
    for (const v of ["low_t_symptoms", "on_trt_transfer", "ed", "weight", "other"]) assert.match(text, new RegExp(`<select name="service"[\\s\\S]*value="${v}"`));
    assert.match(text, /Already on TRT and want to transfer care/);
    assert.match(text, /Erectile dysfunction \(ED\)/);
    assert.match(text, /Weight management/);
    assert.match(text, /name="preferred_time"/);
    assert.match(text, /name="how_heard"/);
    assert.match(text, /name="website" tabindex="-1"/);
    assert.doesNotMatch(text, /therapy|psychiatry|988|Suicide|crisis line|counsel/i);
    assert.equal(r.headers.get("cache-control"), "no-store");
    assert.doesNotMatch(text, /<script>/, "no inline script");
  } finally { await p.stop(); }
});

test("consult request page: form post saves, redirects to the thank-you page; errors re-render with values", async () => {
  const p = await publicApp();
  try {
    const bad = await p.form("/api/appointment-requests", { first_name: "Riley", last_name: "", phone: "(555) 010-4444", service: "ed", consent: "yes" });
    assert.equal(bad.status, 400);
    const bt = await bad.text();
    assert.match(bt, /Last name is required/);
    assert.match(bt, /name="first_name" value="Riley"/);
    assert.match(bt, /<option value="ed" selected>/);

    const n = count();
    const ok = await p.form("/api/appointment-requests", { first_name: "Riley", last_name: "Webform", phone: "(555) 010-4444", contact_method: "text",
      voicemail_ok: "yes", preferred_time: "saturday", service: "on_trt_transfer", reason: "On 100 mg weekly elsewhere.", how_heard: "podcast_radio", consent: "yes", website: "" });
    assert.equal(ok.status, 303);
    assert.equal(ok.headers.get("location"), "/request?submitted=1");
    assert.equal(count(), n + 1);
    const row = latest();
    assert.deepEqual([row.last_name, row.service, row.visit_preference, row.referral_source, row.ok_voicemail], ["Webform", "on_trt_transfer", "saturday", "podcast_radio", "yes"]);
    const thanks = await (await fetch(p.base + "/request?submitted=1")).text();
    assert.match(thanks, /We got your request/);

    // Honeypot: thank-you redirect, nothing stored
    const spam = await p.form("/api/appointment-requests", { first_name: "Bot", last_name: "Spam", phone: "(555) 010-4445", service: "ed", consent: "yes", website: "http://spam.example" });
    assert.equal(spam.status, 303);
    assert.equal(count(), n + 1);
  } finally { await p.stop(); }
});

test("staff inbox shows reason, preferred time and how they heard with readable labels", async () => {
  await t.client().post("/api/appointment-requests", valid({ last_name: "Labelcase", service: "weight", preferred_time: "weekday_evening", how_heard: "friend_family" }), { json: true });
  const id = latest().id;
  const c = await t.login("frontdesk");
  const list = await c.get("/ehr/requests");
  assert.match(list.text, /Consult requests/);
  assert.match(list.text, /Weekday evenings/);
  const d = await c.get(`/ehr/requests/${id}`);
  assert.match(d.text, /Weight management/);
  assert.match(d.text, /Weekday evenings/);
  assert.match(d.text, /Friend or family/);
  assert.doesNotMatch(d.text, /Care is for|Main concern/);
});
