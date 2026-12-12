"use strict";
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { start } = require("./helpers");
const { today } = require("../src/views");

let t, pid, apptId;
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
before(async () => {
  t = await start();
  pid = t.ctx.patients[6] || t.ctx.patients[t.ctx.patients.length - 1];
  t.db.prepare("DELETE FROM trt_programs WHERE patient_id = ?").run(pid);
  t.db.prepare(`INSERT INTO trt_programs (patient_id, status, medication, dose_mg, route, frequency_days, start_date)
    VALUES (?, 'active', 'cypionate', 100, 'im', 7, date('now','-200 days'))`).run(pid);
  // An earlier staff-entered visit check to compare against
  t.db.prepare(`INSERT INTO trt_visits (patient_id, visit_date, energy, libido, mood, sleep, erectile, focus, source)
    VALUES (?, date('now','-30 days'), 4, 5, 6, 6, 5, 7, 'staff')`).run(pid);
  t.db.prepare("UPDATE patients SET last_name = 'Checkington', dob = '1990-02-03', phone = '(602) 555-0199', email = 'old@example.com' WHERE id = ?").run(pid);
  apptId = Number(t.db.prepare(`INSERT INTO appointments (patient_id, clinician_id, start_at, end_at, type, modality, status)
    VALUES (?, ?, ?, ?, 'follow_up', 'in_person', 'scheduled')`).run(pid, t.ctx.users.nurse, `${today()}T23:00`, `${today()}T23:50`).lastInsertRowid);
});
after(async () => { await t.stop(); });

const tokenFrom = (loc) => (loc.match(/\/checkin\/s\/([A-Za-z0-9_-]+)/) || [])[1];

test("lobby lookup: wrong details fail; right details start a check-in without exposing contact details", async () => {
  const c = t.client();
  assert.match((await c.get("/checkin")).text, /Check in for your appointment/);
  let r = await c.post("/checkin", { last_name: "Nobody", dob: "1990-02-03" });
  assert.equal(r.status, 404);
  r = await c.post("/checkin", { last_name: "checkington", dob: "1990-02-03" });
  assert.equal(r.status, 303);
  const tok = tokenFrom(r.location);
  assert.ok(tok);
  const page = await c.get(`/checkin/s/${tok}`);
  assert.match(page.text, /Is your contact information still correct/);
  assert.match(page.text, /•••-0199/);
  assert.doesNotMatch(page.text, /555-0199|old@example\.com/);
  assert.ok(t.db.prepare("SELECT 1 FROM checkins WHERE patient_id = ? AND started_at IS NOT NULL").get(pid));
});

test("full flow: contact change, new insurance with card photos, consent, TRT symptom scores saved as a visit check", async () => {
  const staff = await t.login("frontdesk");
  const link = await staff.post(`/ehr/appointments/${apptId}/checkin-link`, {});
  assert.equal(link.status, 200);
  const tok = tokenFrom(link.text);
  const c = t.client();
  const base = `/checkin/s/${tok}`;
  assert.match((await c.get(base)).text, /Step 1 of 4/, "contact, insurance, consent and symptoms");
  assert.equal((await c.post(`${base}/contact`, { same: "0", phone: "(480) 555-0111", email: "bad" })).status, 400);
  assert.equal((await c.post(`${base}/contact`, { same: "0", phone: "(480) 555-0111", email: "new@example.com" })).status, 303);
  assert.match((await c.get(base)).text, /Has your insurance changed/);
  assert.equal((await c.post(`${base}/insurance`, { changed: "1", payer: "", image_data: "" })).status, 400);
  assert.equal((await c.post(`${base}/insurance`, { changed: "1", payer: "Aetna", member_id: "W12345678", image_data: `data:image/png;base64,${PNG}` })).status, 303);
  assert.match((await c.get(base)).text, /Back of your card/);
  await c.post(`${base}/card-back`, { image_data: `data:image/png;base64,${PNG}` });
  const consent = await c.get(base);
  assert.match(consent.text, /Notice of Privacy Practices/);
  assert.doesNotMatch(consent.text, /988|PHQ|GAD|In crisis/i);
  assert.equal((await c.post(`${base}/consent`, { signature: "Pat Checkington" })).status, 400);
  await c.post(`${base}/consent`, { agree: "1", signature: "Pat Checkington" });
  // Symptoms step: the TRT 0-10 questions
  const sym = await c.get(base);
  assert.match(sym.text, /How have you been feeling/);
  assert.match(sym.text, /Step 4 of 4/);
  for (const label of ["Energy", "Libido", "Mood", "Sleep", "Erections", "Focus"]) assert.match(sym.text, new RegExp(`<legend>${label}`));
  assert.match(sym.text, /name="erectile" value="10"/);
  assert.equal(t.db.prepare("SELECT completed_at FROM checkins WHERE appointment_id = ?").get(apptId).completed_at, null, "not done before symptoms");
  const bad = await c.post(`${base}/symptoms`, { energy: "6", libido: "11" });
  assert.equal(bad.status, 400);
  assert.match(bad.text, /from 0 to 10/);
  assert.match(bad.text, /name="energy" value="6" checked/, "answers kept on error");
  const r = await c.post(`${base}/symptoms`, { energy: "7", libido: "5", mood: "8", sleep: "4", erectile: "6", focus: "7" });
  assert.equal(r.status, 303);
  const done = await c.get(base);
  assert.match(done.text, /You&#39;re checked in|You're checked in/);
  assert.equal(t.db.prepare("SELECT status FROM appointments WHERE id = ?").get(apptId).status, "checked_in");
  const ci = t.db.prepare("SELECT * FROM checkins WHERE appointment_id = ?").get(apptId);
  assert.equal(JSON.parse(ci.contact_changes).email, "new@example.com");
  assert.equal(ci.insurance_payer, "Aetna");
  assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM patient_images WHERE patient_id = ? AND uploaded_by IS NULL").get(pid).n, 2);
  // The trt_visits row, linked from the check-in
  assert.ok(ci.trt_visit_id);
  const v = t.db.prepare("SELECT * FROM trt_visits WHERE id = ?").get(ci.trt_visit_id);
  assert.equal(v.patient_id, pid);
  assert.equal(v.source, "checkin");
  assert.equal(v.visit_date, today());
  assert.equal(v.entered_by, null);
  assert.deepEqual([v.energy, v.libido, v.mood, v.sleep, v.erectile, v.focus], [7, 5, 8, 4, 6, 7]);
  // Audit has no answers
  const au = t.db.prepare("SELECT detail FROM audit_log WHERE entity_type = 'trt_visit' AND entity_id = ?").get(ci.trt_visit_id);
  assert.ok(au && !/\d/.test(au.detail));

  // Staff see it on the dashboard and can apply the contact changes
  const dash = await staff.get("/ehr");
  assert.match(dash.text, /Checked in today/);
  const review = await staff.get(`/ehr/checkins/${ci.id}`);
  assert.match(review.text, /Aetna/);
  assert.match(review.text, /new@example\.com/);
  assert.match(review.text, /Symptom scores/);
  assert.match(review.text, /Clinical staff can see the scores/, "front desk does not see the scores");
  assert.doesNotMatch(review.text, /▲|▼/);
  await staff.post(`/ehr/checkins/${ci.id}/apply-contact`, {});
  assert.equal(t.db.prepare("SELECT email FROM patients WHERE id = ?").get(pid).email, "new@example.com");
  // Clinicians see the scores with the change since the last visit check
  const nurse = await t.login("nurse");
  const cr = await nurse.get(`/ehr/checkins/${ci.id}`);
  const card = cr.text.slice(cr.text.indexOf('id="symptoms"'));
  assert.match(card, /Energy<\/td><td class="num"><strong>7<\/strong><\/td><td class="num">4<\/td><td><span class="badge badge--good">▲ \+3/);
  assert.match(card, /Sleep<\/td><td class="num"><strong>4<\/strong><\/td><td class="num">6<\/td><td><span class="badge badge--warn">▼ -2/);
  assert.match(card, /Libido<\/td><td class="num"><strong>5<\/strong><\/td><td class="num">5<\/td><td><span class="muted">No change/);
  // The TRT tab lists it as a check-in visit
  assert.match((await nurse.get(`/ehr/patients/${pid}/trt`)).text, /Check-in/);
  // A finished check-in can't be changed with the same link
  await c.post(`${base}/consent`, { agree: "1", signature: "Someone Else" });
  await c.post(`${base}/symptoms`, { energy: "1", libido: "1", mood: "1", sleep: "1", erectile: "1", focus: "1" });
  assert.equal(t.db.prepare("SELECT consent_name FROM checkins WHERE id = ?").get(ci.id).consent_name, "Pat Checkington");
  assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM trt_visits WHERE patient_id = ? AND source = 'checkin'").get(pid).n, 1);
});

test("symptoms step is skipped for patients without an active TRT program, and can be skipped by choice", async () => {
  const np = Number(t.db.prepare("INSERT INTO patients (mrn, first_name, last_name, dob) VALUES ('CI-NOTRT', 'Nora', 'Notrt', '1985-05-05')").run().lastInsertRowid);
  const a1 = Number(t.db.prepare(`INSERT INTO appointments (patient_id, clinician_id, start_at, end_at, type, modality, status)
    VALUES (?, ?, ?, ?, 'consult', 'in_person', 'scheduled')`).run(np, t.ctx.users.provider, `${today()}T23:10`, `${today()}T23:40`).lastInsertRowid);
  const ck = require("../src/routes/checkin");
  const c = t.client();
  let tok = ck.newToken(t.db, a1, np);
  assert.match((await c.get(`/checkin/s/${tok}`)).text, /Step 1 of 3/);
  await c.post(`/checkin/s/${tok}/contact`, { same: "1" });
  await c.post(`/checkin/s/${tok}/insurance`, { changed: "0" });
  const cons = await c.get(`/checkin/s/${tok}`);
  assert.match(cons.text, /Last step/);
  await c.post(`/checkin/s/${tok}/consent`, { agree: "1", signature: "Nora Notrt" });
  assert.match((await c.get(`/checkin/s/${tok}`)).text, /checked in/);
  let ci = t.db.prepare("SELECT * FROM checkins WHERE appointment_id = ?").get(a1);
  assert.ok(ci.completed_at);
  assert.equal(ci.trt_visit_id, null);
  const nurse = await t.login("nurse");
  assert.match((await nurse.get(`/ehr/checkins/${ci.id}`)).text, /Not asked \(no active TRT program\)/);

  // Paused program: not asked either. Active: asked, and "skip" completes without a visit row.
  t.db.prepare(`INSERT INTO trt_programs (patient_id, status, medication, frequency_days) VALUES (?, 'active', 'cypionate', 14)`).run(np);
  const a2 = Number(t.db.prepare(`INSERT INTO appointments (patient_id, clinician_id, start_at, end_at, type, modality, status)
    VALUES (?, ?, ?, ?, 'injection', 'in_person', 'scheduled')`).run(np, t.ctx.users.nurse, `${today()}T23:45`, `${today()}T23:55`).lastInsertRowid);
  tok = ck.newToken(t.db, a2, np);
  const quick = await c.get(`/checkin/s/${tok}`);
  assert.match(quick.text, /Welcome back/);
  assert.match(quick.text, /rate a few symptoms/);
  await c.post(`/checkin/s/${tok}/quick`, { action: "checkin" });
  assert.match((await c.get(`/checkin/s/${tok}`)).text, /How have you been feeling/);
  await c.post(`/checkin/s/${tok}/symptoms`, { skip: "1" });
  ci = t.db.prepare("SELECT * FROM checkins WHERE appointment_id = ?").get(a2);
  assert.ok(ci.completed_at);
  assert.equal(ci.trt_visit_id, null);
  assert.match((await nurse.get(`/ehr/checkins/${ci.id}`)).text, /Not answered at check-in/);
});

test("security: bad or expired tokens, lobby rate limit, staff-only pages", async () => {
  const c = t.client();
  assert.equal((await c.get("/checkin/s/not-a-real-token-xxxxxxxxxxxxxxxx")).status, 404);
  t.db.prepare("UPDATE checkins SET token_expires_at = datetime('now','-1 minute')").run();
  assert.equal((await c.get("/ehr/checkins")).status, 302); // requires staff login
  let last;
  for (let i = 0; i < 10; i++) last = await c.post("/checkin", { last_name: "Nobody", dob: "2000-01-01" });
  assert.equal(last.status, 429);
});

test("returning patient: one-tap check-in skips contact, insurance and consent signed in the last 30 days", async () => {
  const qp = t.ctx.patients[9] || t.ctx.patients[2];
  t.db.prepare("UPDATE patients SET last_name = 'Repeatson', dob = '1979-09-09' WHERE id = ?").run(qp);
  t.db.prepare("DELETE FROM appointments WHERE patient_id = ? AND substr(start_at,1,10) = ?").run(qp, today());
  // An earlier visit 5 days ago with a completed check-in and consent
  const prev = Number(t.db.prepare(`INSERT INTO appointments (patient_id, clinician_id, start_at, end_at, type, modality, status)
    VALUES (?, ?, date('now','-5 days') || 'T09:00', date('now','-5 days') || 'T09:50', 'injection', 'in_person', 'completed')`).run(qp, t.ctx.users.nurse).lastInsertRowid);
  t.db.prepare(`INSERT INTO checkins (appointment_id, patient_id, step, started_at, completed_at, consent_name, consent_at)
    VALUES (?, ?, 'done', datetime('now','-5 days'), datetime('now','-5 days'), 'R Repeatson', datetime('now','-5 days'))`).run(prev, qp);
  // Not in an active TRT program, so no symptom questions
  t.db.prepare("DELETE FROM trt_programs WHERE patient_id = ?").run(qp);
  const appt = Number(t.db.prepare(`INSERT INTO appointments (patient_id, clinician_id, start_at, end_at, type, modality, status)
    VALUES (?, ?, ?, ?, 'injection', 'in_person', 'scheduled')`).run(qp, t.ctx.users.nurse, `${today()}T23:00`, `${today()}T23:50`).lastInsertRowid);
  require("../src/routes/checkin").resetRateLimit();
  const c = t.client();
  const r = await c.post("/checkin", { last_name: "Repeatson", dob: "1979-09-09" });
  const base = r.location.replace(/^https?:\/\/[^/]+/, "");
  const page = await c.get(base);
  assert.match(page.text, /Welcome back/);
  const done = await c.post(`${base}/quick`, { action: "checkin" });
  assert.equal(done.status, 303);
  assert.match((await c.get(base)).text, /checked in/);
  assert.equal(t.db.prepare("SELECT status FROM appointments WHERE id = ?").get(appt).status, "checked_in");
  const ci = t.db.prepare("SELECT * FROM checkins WHERE appointment_id = ?").get(appt);
  assert.equal(ci.quick, 1);
  // Staff review shows the consent on file
  const staff = await t.login("frontdesk");
  assert.match((await staff.get(`/ehr/checkins/${ci.id}`)).text, /On file: signed by <strong>R Repeatson/);
});

test("returning patient can still choose to update contact details and insurance", async () => {
  const qp = t.ctx.patients[9] || t.ctx.patients[2];
  const appt = Number(t.db.prepare(`INSERT INTO appointments (patient_id, clinician_id, start_at, end_at, type, modality, status)
    VALUES (?, ?, ?, ?, 'follow_up', 'in_person', 'scheduled')`).run(qp, t.ctx.users.nurse2, `${today()}T23:30`, `${today()}T23:55`).lastInsertRowid);
  const tok = require("../src/routes/checkin").newToken(t.db, appt, qp);
  const c = t.client();
  assert.match((await c.get(`/checkin/s/${tok}`)).text, /Welcome back/);
  await c.post(`/checkin/s/${tok}/quick`, { action: "update" });
  assert.match((await c.get(`/checkin/s/${tok}`)).text, /Is your contact information still correct/);
  await c.post(`/checkin/s/${tok}/contact`, { same: "1" });
  assert.match((await c.get(`/checkin/s/${tok}`)).text, /Has your insurance changed/);
  await c.post(`/checkin/s/${tok}/insurance`, { changed: "0" });
  // consent still on file from 5 days ago -> done
  assert.match((await c.get(`/checkin/s/${tok}`)).text, /checked in/);
});

test("check-ins page: one roster of today's appointments, no group cards", async () => {
  const [g1, g2] = [t.ctx.patients[3], t.ctx.patients[4]];
  const ids = [g1, g2].map((p) => Number(t.db.prepare(`INSERT INTO appointments (patient_id, clinician_id, start_at, end_at, type, modality, status)
    VALUES (?, ?, ?, ?, 'injection', 'in_person', 'scheduled')`).run(p, t.ctx.users.nurse2, `${today()}T22:00`, `${today()}T22:15`).lastInsertRowid));
  t.db.prepare("UPDATE appointments SET status = 'no_show' WHERE id = ?").run(ids[1]);
  const staff = await t.login("frontdesk");
  const pg = await staff.get("/ehr/checkins");
  assert.equal(pg.status, 200);
  assert.doesNotMatch(pg.text, /Group sessions/);
  assert.match(pg.text, /Not here yet/);
  assert.match(pg.text, /No-show/);
  assert.match(pg.text, /Symptom scores/, "badge on the check-in with scores");
  assert.match(pg.text, /patients check in at/);
});
