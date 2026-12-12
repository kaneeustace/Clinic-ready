"use strict";
// Note dropdowns and checkboxes: contact who/how, discharge reason, symptom scores, side effects, diagnosis.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { start } = require("./helpers");
const NT = require("../src/note-types");

const PW = "Test-Password-123!";
let t, pid;
before(async () => { t = await start(); pid = t.ctx.patients[1]; });
after(async () => { await t.stop(); });

const noteIdFrom = (res) => Number((res.location || "").match(/\/ehr\/notes\/(\d+)$/)[1]);
const content = (id) => JSON.parse(t.db.prepare("SELECT content FROM notes WHERE id = ?").get(id).content);
async function create(c, fields) {
  const r = await c.post(`/ehr/patients/${pid}/notes`, { service_date: "2026-11-02", ...fields });
  assert.equal(r.status, 302, r.text.slice(0, 400));
  return noteIdFrom(r);
}
const visit = (extra = {}) => ({ type: "trt_visit", format: "soap", interval_history: "Synthetic history.", side_effects: ["None reported"],
  assessment: "Synthetic assessment.", dose_action: "continue", next_visit: "3 months", ...extra });

test("contact note: who/how dropdowns use the TRT lists (no behavioral health entries) and are required to sign", async () => {
  const c = await t.login("nurse");
  const r = await c.get(`/ehr/patients/${pid}/notes/new?type=contact`);
  assert.equal(r.status, 200);
  assert.match(r.text, /<select id="contact_who" name="contact_who"/);
  for (const w of ["Patient", "Pharmacy", "Lab", "Other provider", "Family member \\(with patient consent\\)"]) assert.match(r.text, new RegExp(`<option value="${w}">`));
  for (const h of ["Phone", "Patient portal", "Text message", "In person"]) assert.match(r.text, new RegExp(`<option value="${h}">`));
  assert.match(r.text, /name="contact_who_other"/);
  assert.doesNotMatch(r.text, /Psychiatric prescriber|Probation|Crisis team|Housing provider/);

  const id = await create(c, { type: "contact", format: "narrative", contact_who: "__other", contact_who_other: "Compounding pharmacy rep", contact_how: "Fax", summary: "Synthetic summary." });
  assert.equal(content(id).contact_who, "Compounding pharmacy rep");
  assert.equal(content(id).contact_how, "Fax");
  const e = await c.get(`/ehr/notes/${id}/edit`);
  assert.match(e.text, /name="contact_who_other" id="contact_who_other" value="Compounding pharmacy rep"/);
  assert.match(e.text, /<option value="Fax" selected>/);
  assert.equal((await c.post(`/ehr/notes/${id}/sign`, { password: PW })).status, 302);

  const bad = await c.post(`/ehr/patients/${pid}/notes`, { service_date: "2026-11-02", type: "contact", format: "narrative", contact_who: "Pharmacy", contact_how: "Carrier pigeon", summary: "x" });
  assert.equal(bad.status, 400);
  assert.match(bad.text, /Choose a valid option for Method/);
  const noHow = await create(c, { type: "contact", format: "narrative", contact_who: "Lab", contact_how: "", summary: "Synthetic." });
  const s = await c.post(`/ehr/notes/${noHow}/sign`, { password: PW });
  assert.equal(s.status, 400);
  assert.match(s.text, /Method is required/);
});

test("discharge reason is a dropdown with Other; listed and typed values save; required to sign", async () => {
  const c = await t.login("provider");
  const r = await c.get(`/ehr/patients/${pid}/notes/new?type=discharge`);
  assert.match(r.text, /<select id="discharge_reason" name="discharge_reason"/);
  for (const x of NT.DISCHARGE_REASONS) assert.match(r.text, new RegExp(`<option value="${x}">`));
  assert.match(r.text, /name="discharge_reason_other"/);
  assert.doesNotMatch(r.text, /Referred to a higher level of care|Incarcerated/);
  const base = { type: "discharge", format: "narrative", discharge_status: "Stable", stop_plan: "Taper dose before stopping", stop_instructions: "Synthetic instructions." };
  const listed = await create(c, { ...base, discharge_reason: "Contraindication developed" });
  assert.equal(content(listed).discharge_reason, "Contraindication developed");
  assert.equal((await c.post(`/ehr/notes/${listed}/sign`, { password: PW })).status, 302);
  const typed = await create(c, { ...base, discharge_reason: "__other", discharge_reason_other: "Cost of therapy" });
  assert.equal(content(typed).discharge_reason, "Cost of therapy");
  const v = await c.get(`/ehr/notes/${typed}`);
  assert.match(v.text, /Cost of therapy/);
  const none = await create(c, { ...base, discharge_reason: "" });
  const s = await c.post(`/ehr/notes/${none}/sign`, { password: PW });
  assert.equal(s.status, 400);
  assert.match(s.text, /Reason is required/);
});

test("symptom scores are 0-10 dropdowns for each trt.SYMPTOMS item", async () => {
  const c = await t.login("provider");
  const r = await c.get(`/ehr/patients/${pid}/notes/new?type=trt_visit`);
  for (const k of ["energy", "libido", "mood", "sleep", "erectile", "focus"]) assert.match(r.text, new RegExp(`<select name="sx_${k}">`));
  assert.match(r.text, /<option value="10"\s*>10<\/option>/);
  const id = await create(c, visit({ sx_libido: "3", sx_focus: "10" }));
  assert.equal(content(id).sx_libido, "3");
  assert.equal(content(id).sx_focus, "10");
  assert.equal(content(id).sx_energy, "");
});

test("side effects are checkboxes; 'None reported' is exclusive; details text is kept", async () => {
  const c = await t.login("provider");
  const id = await create(c, visit({ side_effects: ["Acne / oily skin", "Injection site reaction", "Made up"], side_effects_notes: "Synthetic: upper back" }));
  assert.deepEqual(content(id).side_effects, ["Acne / oily skin", "Injection site reaction"]);
  const e = await c.get(`/ehr/notes/${id}/edit`);
  assert.match(e.text, /value="Acne \/ oily skin" checked/);
  assert.match(e.text, /value="Synthetic: upper back"/);
  const bad = await c.post(`/ehr/patients/${pid}/notes`, { service_date: "2026-11-02", ...visit({ side_effects: ["None reported", "Acne / oily skin"] }) });
  assert.equal(bad.status, 400);
});

test("diagnosis dropdown lists the TRT codes with Other", async () => {
  const c = await t.login("provider");
  const id = await create(c, visit({ diagnosis: "__other", diagnosis_other: "E89.5 Postprocedural testicular hypofunction" }));
  assert.equal(content(id).diagnosis, "E89.5 Postprocedural testicular hypofunction");
  const id2 = await create(c, visit({ diagnosis: "E23.0" }));
  const v = await c.get(`/ehr/notes/${id2}`);
  assert.match(v.text, /E23\.0 Hypopituitarism/);
});
