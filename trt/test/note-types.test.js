"use strict";
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { start } = require("./helpers");
const NT = require("../src/note-types");

const PW = "Test-Password-123!";
let t, pid, lotId, expiredLotId;

before(async () => {
  t = await start();
  pid = t.ctx.patients[1];
  const U = t.ctx.users;
  // TRT fixtures: two baseline draws and one on-treatment draw with high hematocrit and PSA; a program; two lots.
  const lab = t.db.prepare(`INSERT INTO trt_labs (patient_id, drawn_on, timing, total_t, free_t, estradiol, hematocrit, psa, lh, fsh, entered_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  lab.run(pid, "2026-01-05", "baseline", 262, 51, 18, 44.8, 0.7, 4.2, 5.0, U.provider);
  lab.run(pid, "2026-01-12", "baseline", 248, 47, 17, 45.0, 0.8, null, null, U.provider);
  lab.run(pid, "2026-10-01", "trough", 712, 140, 41, 55.2, 4.6, null, null, U.provider);
  t.db.prepare(`INSERT INTO trt_programs (patient_id, status, medication, dose_mg, route, frequency_days, prescriber_id, start_date, created_by)
    VALUES (?, 'active', 'cypionate', 120, 'im', 7, ?, '2026-02-01', ?)`).run(pid, U.provider, U.provider);
  const lot = t.db.prepare(`INSERT INTO trt_lots (product, lot_number, expiration, concentration_mg_ml, received_on, received_by) VALUES (?, ?, ?, 200, '2026-01-01', ?)`);
  lotId = Number(lot.run("Testosterone cypionate 200 mg/mL", "LOT-OPEN-1", "2099-12-31", U.admin).lastInsertRowid);
  expiredLotId = Number(lot.run("Testosterone cypionate 200 mg/mL", "LOT-OLD-9", "2020-01-31", U.admin).lastInsertRowid);
  t.db.prepare("INSERT INTO medications (patient_id, name, dose, frequency, active) VALUES (?, 'Lisinopril', '10 mg', 'Once daily', 1)").run(pid);
  t.db.prepare("INSERT INTO allergies (patient_id, substance, reaction, active) VALUES (?, 'Penicillin', 'Hives', 1)").run(pid);
});
after(async () => { await t.stop(); });

const noteIdFrom = (res) => Number((res.location || "").match(/\/ehr\/notes\/(\d+)$/)[1]);
const SD = "2026-11-02";
const VALID = {
  trt_intake: { chief_complaint: "Synthetic: fatigue and low libido.", onset: "About 2 years, gradual.", prior_use: "None",
    fertility_plans: "No plans for (more) children", contraindications: ["None identified"], diagnosis: "E29.1",
    assessment: "Synthetic: symptomatic hypogonadism confirmed on two morning draws.", start_trt: "yes", medication: "cypionate",
    dose_mg: "100", frequency: "7", route: "Intramuscular (IM)", followup_labs: "6 weeks", consent: "1" },
  trt_visit: { interval_history: "Synthetic interval history.", side_effects: ["Acne / oily skin"], assessment: "Synthetic assessment.",
    dose_action: "continue", next_visit: "3 months", sx_energy: "6" },
  visit: { focus: "Erectile dysfunction", subjective: "Synthetic subjective.", objective: "Synthetic objective.", assessment: "Synthetic assessment.", plan: "Synthetic plan." },
  injection: { medication: "cypionate", dose_mg: "120", route: "Intramuscular (IM)", site: "Left glute", given_by: "Taylor Nurse, RN", tolerance: "well" },
  lab_review: { results_reviewed: "Synthetic: Hct 55.2%.", interpretation: "Synthetic: erythrocytosis.", actions: ["Phlebotomy referral (high hematocrit)"],
    patient_notified: "Phone" },
  contact: { contact_who: "Pharmacy", contact_how: "Phone", summary: "Synthetic: confirmed refill." },
  discharge: { discharge_reason: "Patient choice", discharge_status: "Stable", stop_plan: "Stop now, no taper",
    stop_instructions: "Synthetic: symptoms may return over 4-8 weeks." },
};
async function create(c, type, extra = {}) {
  const r = await c.post(`/ehr/patients/${pid}/notes`, { type, format: NT.TYPES[type].format, service_date: SD, ...VALID[type], ...extra });
  assert.equal(r.status, 302, `${type}: ${r.text.slice(0, 300)}`);
  return noteIdFrom(r);
}

test("the 7 contract types with their formats", () => {
  assert.deepEqual(NT.TYPE_KEYS.sort(), ["contact", "discharge", "injection", "lab_review", "trt_intake", "trt_visit", "visit"]);
  const fmt = Object.fromEntries(NT.TYPE_KEYS.map((k) => [k, NT.TYPES[k].format]));
  assert.deepEqual(fmt, { trt_intake: "intake", trt_visit: "soap", visit: "soap", injection: "narrative", lab_review: "narrative", contact: "narrative", discharge: "narrative" });
});

test("every type can be created and signed, and shows on the read view", async () => {
  const c = await t.login("provider");
  for (const type of NT.TYPE_KEYS) {
    const id = await create(c, type);
    const s = await c.post(`/ehr/notes/${id}/sign`, { password: PW });
    assert.equal(s.status, 302, `${type}: ${s.text.slice(0, 600)}`);
    const n = t.db.prepare("SELECT status, type, format FROM notes WHERE id = ?").get(id);
    assert.equal(n.status, "signed", type);
    const v = await c.get(`/ehr/notes/${id}`);
    assert.equal(v.status, 200, type);
    assert.match(v.text, new RegExp(NT.TYPES[type].label.replace(/[/()]/g, ".")), type);
  }
});

test("every type refuses to sign with its required fields empty", async () => {
  const c = await t.login("provider");
  const expect = { trt_intake: /Chief complaint is required/, trt_visit: /Interval history is required/, visit: /Subjective is required/,
    injection: /Medication is required/, lab_review: /Results reviewed is required/, contact: /Contact with is required/, discharge: /Reason is required/ };
  for (const type of NT.TYPE_KEYS) {
    const blank = Object.fromEntries(Object.keys(VALID[type]).map((k) => [k, ""]));
    const id = await create(c, type, blank);
    const s = await c.post(`/ehr/notes/${id}/sign`, { password: PW });
    assert.equal(s.status, 400, type);
    assert.match(s.text, expect[type], type);
    assert.equal(t.db.prepare("SELECT status FROM notes WHERE id = ?").get(id).status, "draft");
  }
});

test("TRT intake: chart and lab prefill, contraindication screen, consent required when starting", async () => {
  const c = await t.login("provider");
  const form = await c.get(`/ehr/patients/${pid}/notes/new?type=trt_intake`);
  assert.equal(form.status, 200);
  assert.match(form.text, /Lisinopril 10 mg Once daily/);
  assert.match(form.text, /Penicillin \(Hives\)/);
  assert.match(form.text, /name="tt_1" value="712"/); // newest total T first
  assert.match(form.text, /name="tt_2" value="248"/);
  assert.match(form.text, /name="lh" value="4.2"/);
  assert.match(form.text, /Above 54%/); // hematocrit 55.2 against the default threshold
  assert.match(form.text, /Above 4 ng\/mL/);
  for (const x of ["E29.1", "E23.0", "R68.82", "N52.9", "E66.9"]) assert.match(form.text, new RegExp(`<option value="${x.replace(".", "\\.")}"`));
  for (const x of ["Prostate cancer", "Breast cancer", "PSA over 4", "Hematocrit over 54%", "obstructive sleep apnea", "heart failure", "Heart attack or stroke", "Wants fertility now"]) {
    assert.match(form.text, new RegExp(x));
  }
  assert.match(form.text, /name="medication"[^>]*>.*Testosterone cypionate injection/s);

  // "None identified" can't be combined with a contraindication.
  const bad = await c.post(`/ehr/patients/${pid}/notes`, { type: "trt_intake", format: "intake", service_date: SD, ...VALID.trt_intake,
    contraindications: ["None identified", "Breast cancer"] });
  assert.equal(bad.status, 400);
  assert.match(bad.text, /can&#39;t be combined|can't be combined/);

  // Starting therapy without consent, medication or dose.
  const id = await create(c, "trt_intake", { consent: "", medication: "", dose_mg: "" });
  let s = await c.post(`/ehr/notes/${id}/sign`, { password: PW });
  assert.equal(s.status, 400);
  assert.match(s.text, /Consent discussion must be documented/);
  assert.match(s.text, /Medication is required/);
  assert.match(s.text, /Dose is required/);
  // A contraindication with "start" needs a rationale.
  await c.post(`/ehr/notes/${id}/edit`, { service_date: SD, ...VALID.trt_intake, contraindications: ["Hematocrit over 54%"] });
  s = await c.post(`/ehr/notes/${id}/sign`, { password: PW });
  assert.equal(s.status, 400);
  assert.match(s.text, /Why therapy is starting despite a contraindication is required/);
  // Not starting: consent and medication aren't needed.
  await c.post(`/ehr/notes/${id}/edit`, { service_date: SD, ...VALID.trt_intake, start_trt: "defer", consent: "", medication: "", dose_mg: "", frequency: "", route: "",
    contraindications: ["Wants fertility now"] });
  s = await c.post(`/ehr/notes/${id}/sign`, { password: PW });
  assert.equal(s.status, 302, s.text.slice(0, 500));
  const v = await c.get(`/ehr/notes/${id}`);
  assert.match(v.text, /E29\.1 Testicular hypofunction/);
  assert.match(v.text, /Not yet: repeat labs or further workup/);
});

test("TRT visit: latest labs pulled into Objective with alert badges", async () => {
  const c = await t.login("provider");
  const form = await c.get(`/ehr/patients/${pid}/notes/new?type=trt_visit`);
  assert.match(form.text, /name="total_t" value="712"/);
  assert.match(form.text, /name="hematocrit" value="55.2"/);
  assert.match(form.text, /name="psa" value="4.6"/);
  assert.match(form.text, /name="estradiol" value="41"/);
  assert.match(form.text, /Above 450–600 target/);
  assert.match(form.text, /Above 54%/);
  assert.match(form.text, /Total T Oct 1, 2026/);
  for (const se of ["Acne / oily skin", "Mood changes / irritability", "Breast tenderness / gynecomastia", "Injection site reaction", "Swelling / edema", "Sleep apnea symptoms / snoring"]) {
    assert.match(form.text, new RegExp(`value="${se.replace(/[/()]/g, ".")}"`));
  }
  // Thresholds follow trt_settings.
  t.db.prepare("UPDATE trt_settings SET hct_max = 56 WHERE id = 1").run();
  const relaxed = await c.get(`/ehr/patients/${pid}/notes/new?type=trt_visit`);
  assert.doesNotMatch(relaxed.text, /Above 54%|Above 56%/);
  t.db.prepare("UPDATE trt_settings SET hct_max = 54 WHERE id = 1").run();
});

test("injection note: lot from open stock, site dropdown, given by, reaction details, dose-log link", async () => {
  const c = await t.login("nurse");
  const form = await c.get(`/ehr/patients/${pid}/notes/new?type=injection`);
  assert.equal(form.status, 200);
  assert.match(form.text, /LOT-OPEN-1/);
  assert.doesNotMatch(form.text, /LOT-OLD-9/);
  for (const s of ["Left glute", "Right glute", "Left deltoid", "Right deltoid", "Left thigh", "Right thigh", "Abdomen"]) assert.match(form.text, new RegExp(`<option value="${s}"`));
  assert.match(form.text, new RegExp(`href="/ehr/patients/${pid}/trt#doses"`));
  assert.match(form.text, /<option value="Taylor Nurse, RN" selected>/); // given by defaults to the signed-in clinician
  assert.match(form.text, /name="dose_mg" value="120"/); // from the TRT program
  assert.match(form.text, /<option value="cypionate" selected>/);

  const exp = await c.post(`/ehr/patients/${pid}/notes`, { type: "injection", format: "narrative", service_date: SD, ...VALID.injection, lot_id: String(expiredLotId) });
  assert.equal(exp.status, 400);
  assert.match(exp.text, /Choose an open, unexpired lot/);
  const doses = t.db.prepare("SELECT COUNT(*) AS n FROM trt_doses").get().n;
  const id = await create(c, "injection", { lot_id: String(lotId), tolerance: "reaction", reaction: "" });
  let s = await c.post(`/ehr/notes/${id}/sign`, { password: PW });
  assert.equal(s.status, 400);
  assert.match(s.text, /Reaction details is required/);
  await c.post(`/ehr/notes/${id}/edit`, { service_date: SD, ...VALID.injection, lot_id: String(lotId), tolerance: "reaction", reaction: "Synthetic: mild redness at the site." });
  s = await c.post(`/ehr/notes/${id}/sign`, { password: PW });
  assert.equal(s.status, 302, s.text.slice(0, 500));
  const content = JSON.parse(t.db.prepare("SELECT content FROM notes WHERE id = ?").get(id).content);
  assert.equal(content.lot_id, String(lotId));
  assert.match(content.lot, /Lot LOT-OPEN-1 · Testosterone cypionate/);
  assert.equal(content.site, "Left glute");
  const v = await c.get(`/ehr/notes/${id}`);
  assert.match(v.text, /Lot LOT-OPEN-1/);
  assert.match(v.text, /120 mg/);
  assert.match(v.text, /Reaction \(describe below\)/);
  // The note doesn't record a dose itself: the dose log stays the one place doses are recorded.
  assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM trt_doses").get().n, doses);
  // Dose must be positive.
  const zero = await create(c, "injection", { dose_mg: "0" });
  assert.match((await c.post(`/ehr/notes/${zero}/sign`, { password: PW })).text, /Dose must be more than 0 mg/);
});

test("lab review and discharge prefill from the latest draw", async () => {
  const c = await t.login("provider");
  const lr = await c.get(`/ehr/patients/${pid}/notes/new?type=lab_review`);
  assert.match(lr.text, /Drawn Oct 1, 2026 \(trough\): Total testosterone 712 ng\/dL; Free testosterone 140 pg\/mL; Estradiol 41 pg\/mL; Hematocrit 55.2 %; PSA 4.6 ng\/mL/);
  for (const a of ["No change", "Dose change", "Hold therapy", "Repeat lab", "Phlebotomy referral", "Urology referral"]) assert.match(lr.text, new RegExp(a));
  const dc = await c.get(`/ehr/patients/${pid}/notes/new?type=discharge`);
  assert.match(dc.text, /name="final_labs"[^>]*>Drawn Oct 1, 2026/);
  const both = await c.post(`/ehr/patients/${pid}/notes`, { type: "lab_review", format: "narrative", service_date: SD, ...VALID.lab_review, actions: ["No change", "Repeat lab"] });
  assert.equal(both.status, 400);
  assert.match(both.text, /No change&quot; can|"No change" can/);
});

test("front desk cannot open new note forms", async () => {
  const c = await t.login("frontdesk");
  for (const type of NT.TYPE_KEYS) assert.equal((await c.get(`/ehr/patients/${pid}/notes/new?type=${type}`)).status, 403, type);
});

test("noteSections and visitRow helpers", () => {
  const note = { type: "injection", content: JSON.stringify({ medication: "cypionate", dose_mg: "120", site: "Right deltoid", lot: "Lot X", tolerance: "well", old_field: "Older text" }) };
  const sec = NT.noteSections(note);
  assert.deepEqual(sec.find((s) => s.label === "Medication"), { label: "Medication", value: "Testosterone cypionate injection" });
  assert.equal(sec.find((s) => s.label === "Dose").value, "120 mg");
  assert.equal(sec.find((s) => s.label === "Lot").value, "Lot X");
  assert.equal(sec.find((s) => s.label === "Old field").value, "Older text");
  assert.equal(NT.visitRow({}), null);
  const row = NT.visitRow({ sx_energy: "5", side_effects: ["Acne / oily skin"], side_effects_notes: "back" });
  assert.equal(row.energy, 5);
  assert.equal(row.side_effects, "Acne / oily skin — back");
});
