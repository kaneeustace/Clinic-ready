"use strict";
// Wave 2 note dropdowns for TRT: discharge status and stop plan, dose decision with frequency, next visit,
// follow-up labs, labs to order, lab review actions and notification, plus the signErrors rules.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { start } = require("./helpers");
const O = require("../src/options");

const PW = "Test-Password-123!";
let t, pid;
before(async () => { t = await start(); pid = t.ctx.patients[2]; });
after(async () => { await t.stop(); });

const noteIdFrom = (res) => Number((res.location || "").match(/\/ehr\/notes\/(\d+)$/)[1]);
const content = (id) => JSON.parse(t.db.prepare("SELECT content FROM notes WHERE id = ?").get(id).content);
const status = (id) => t.db.prepare("SELECT status FROM notes WHERE id = ?").get(id).status;
async function create(c, fields) {
  const r = await c.post(`/ehr/patients/${pid}/notes`, { service_date: "2026-11-02", ...fields });
  assert.equal(r.status, 302, r.text.slice(0, 600));
  return noteIdFrom(r);
}
let seq = 0;
const visit = (extra = {}) => {
  const n = ++seq * 7919;
  return { type: "trt_visit", format: "soap", interval_history: `Synthetic history ${n}.`, side_effects: ["None reported"],
    assessment: `Synthetic assessment ${n}.`, dose_action: "continue", next_visit: "3 months", ...extra };
};

test("discharge 'Status at discharge' and stop plan are dropdowns with Other; signing still requires them", async () => {
  const c = await t.login("provider");
  const form = await c.get(`/ehr/patients/${pid}/notes/new?type=discharge`);
  assert.match(form.text, /<select id="discharge_status" name="discharge_status"/);
  assert.match(form.text, /<option value="Improved">/);
  assert.match(form.text, /name="discharge_status_other"/);
  assert.match(form.text, /<select id="stop_plan" name="stop_plan"/);
  assert.match(form.text, /Switch to fertility-preserving therapy/);
  const base = { type: "discharge", format: "narrative", discharge_reason: "Fertility plans", stop_instructions: "Synthetic instructions." };
  const id = await create(c, { ...base, discharge_status: "__other", discharge_status_other: "Symptoms returning", stop_plan: "" });
  assert.equal(content(id).discharge_status, "Symptoms returning");
  const s = await c.post(`/ehr/notes/${id}/sign`, { password: PW });
  assert.equal(s.status, 400);
  assert.match(s.text, /Taper \/ stop plan is required/);
  await c.post(`/ehr/notes/${id}/edit`, { service_date: "2026-11-02", ...base, discharge_status: "__other", discharge_status_other: "Symptoms returning",
    stop_plan: "Switch to fertility-preserving therapy (hCG / SERM)", referral: "Fertility specialist" });
  assert.equal((await c.post(`/ehr/notes/${id}/sign`, { password: PW })).status, 302);
  const v = await c.get(`/ehr/notes/${id}`);
  assert.match(v.text, /Symptoms returning/);
  assert.match(v.text, /Fertility specialist/);
});

test("dose decision: adjust uses the TRT frequency list; hold and stop need a reason", async () => {
  const c = await t.login("provider");
  const form = await c.get(`/ehr/patients/${pid}/notes/new?type=trt_visit`);
  for (const o of O.TRT_FREQ_DAYS) assert.match(form.text, new RegExp(`<option value="${o.value}">`));
  for (const a of ["Continue current dose", "Adjust dose", "Hold therapy", "Stop therapy"]) assert.match(form.text, new RegExp(a));
  const id = await create(c, visit({ dose_action: "adjust", new_dose_mg: "160", new_frequency: "7", dose_reason: "Synthetic: trough below target." }));
  assert.equal(content(id).new_frequency, "7");
  assert.equal((await c.post(`/ehr/notes/${id}/sign`, { password: PW })).status, 302);
  const v = await c.get(`/ehr/notes/${id}`);
  assert.match(v.text, /Adjust dose/);
  assert.match(v.text, /160 mg/);
  assert.match(v.text, /Weekly \(7 days\)/);
  const bad = await c.post(`/ehr/patients/${pid}/notes`, { service_date: "2026-11-02", ...visit({ new_frequency: "5" }) });
  assert.equal(bad.status, 400);
  assert.match(bad.text, /Choose a valid option for New frequency/);
  const hold = await create(c, visit({ dose_action: "hold" }));
  const s = await c.post(`/ehr/notes/${hold}/sign`, { password: PW });
  assert.equal(s.status, 400);
  assert.match(s.text, /Reason for the dose decision is required/);
  assert.equal(status(hold), "draft");
});

test("next visit and follow-up labs accept a listed or typed value; labs to order are checkboxes", async () => {
  const c = await t.login("provider");
  const id = await create(c, visit({ next_visit: "__other", next_visit_other: "After vacation, about 5 weeks", labs_ordered: ["Total testosterone", "CBC / hematocrit", "PSA"] }));
  const k = content(id);
  assert.equal(k.next_visit, "After vacation, about 5 weeks");
  assert.deepEqual(k.labs_ordered, ["Total testosterone", "CBC / hematocrit", "PSA"]);
  const bad = await c.post(`/ehr/patients/${pid}/notes`, { service_date: "2026-11-02", ...visit({ labs_ordered: ["None this visit", "PSA"] }) });
  assert.equal(bad.status, 400);
  const form = await c.get(`/ehr/patients/${pid}/notes/new?type=trt_intake`);
  for (const w of ["6 weeks", "8 weeks", "10 weeks", "12 weeks"]) assert.match(form.text, new RegExp(`<option value="${w}">`));
  assert.match(form.text, /name="followup_labs_other"/);
});

test("lab review: action checkboxes with Other, notified dropdown required to sign", async () => {
  const c = await t.login("provider");
  const base = { type: "lab_review", format: "narrative", results_reviewed: "Synthetic results.", interpretation: "Synthetic interpretation." };
  const id = await create(c, { ...base, actions: ["Urology referral (PSA rise or high PSA)"], actions_other: "Repeat PSA in 6 weeks", patient_notified: "" });
  assert.deepEqual(content(id).actions, ["Urology referral (PSA rise or high PSA)"]);
  assert.equal(content(id).actions_other, "Repeat PSA in 6 weeks");
  const s = await c.post(`/ehr/notes/${id}/sign`, { password: PW });
  assert.equal(s.status, 400);
  assert.match(s.text, /Patient notified is required/);
  await c.post(`/ehr/notes/${id}/edit`, { service_date: "2026-11-02", ...base, actions: ["Urology referral (PSA rise or high PSA)"], patient_notified: "Patient portal" });
  assert.equal((await c.post(`/ehr/notes/${id}/sign`, { password: PW })).status, 302);
});

test("signErrors: required, conditional and cross-field rules", () => {
  const { signErrors } = require("../src/routes/notes");
  const note = (type, c, extra = {}) => ({ type, format: "x", service_date: "2026-11-02", content: JSON.stringify(c), ...extra });
  assert.deepEqual(Object.keys(signErrors(note("contact", { contact_who: "Lab", contact_how: "Phone", summary: "x" }))), []);
  assert.ok(signErrors(note("contact", { contact_who: "Lab", contact_how: "Phone", summary: "x" }, { service_date: null })).service_date);
  const intake = { chief_complaint: "x", onset: "x", prior_use: "None", fertility_plans: "Undecided", contraindications: ["None identified"],
    diagnosis: "E29.1", assessment: "x", start_trt: "no", followup_labs: "8 weeks" };
  assert.deepEqual(signErrors(note("trt_intake", intake)), {});
  const starting = signErrors(note("trt_intake", { ...intake, start_trt: "yes" }));
  for (const k of ["medication", "dose_mg", "frequency", "route", "consent"]) assert.ok(starting[k], k);
  const contra = signErrors(note("trt_intake", { ...intake, start_trt: "yes", medication: "gel", dose_mg: "50", frequency: "1", route: "Topical", consent: "1",
    contraindications: ["Breast cancer"] }));
  assert.deepEqual(Object.keys(contra), ["contra_rationale"]);
  assert.ok(signErrors(note("injection", { medication: "cypionate", dose_mg: "0", route: "Intramuscular (IM)", site: "Abdomen", given_by: "x", tolerance: "well" })).dose_mg);
  assert.ok(signErrors(note("trt_visit", { interval_history: "x", side_effects: [], side_effects_other: "", assessment: "x", dose_action: "continue", next_visit: "6 weeks" })).side_effects);
});
