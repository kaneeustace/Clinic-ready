"use strict";
/* Wave 2 dropdowns: TRT side effects, stop reason, ancillary meds, void reason, frequency, supplier. */
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { start } = require("./helpers");
const { today, addDays } = require("../src/views");

let t, pid;
before(async () => {
  t = await start();
  pid = t.ctx.patients[3];
});
after(async () => { await t.stop(); });

const prog = () => t.db.prepare("SELECT * FROM trt_programs WHERE patient_id = ?").get(pid);
const base = { status: "active", medication: "cypionate", route: "im", dose_mg: "100", start_date: addDays(today(), -30) };

test("TRT frequency dropdown: listed value, Other whole number, invalid Other refused", async () => {
  const c = await t.login("nurse");
  let tab = await c.get(`/ehr/patients/${pid}/trt`);
  assert.match(tab.text, /<select id="frequency_days" name="frequency_days"/);
  assert.match(tab.text, /Every 2 weeks \(14 days\)/);
  let r = await c.post(`/ehr/patients/${pid}/trt/program`, { ...base, frequency_days: "14" });
  assert.equal(r.status, 302, r.text.slice(0, 300));
  assert.equal(prog().frequency_days, 14);
  r = await c.post(`/ehr/patients/${pid}/trt/program`, { ...base, frequency_days: "__other", frequency_days_other: "5" });
  assert.equal(r.status, 302);
  assert.equal(prog().frequency_days, 5);
  tab = await c.get(`/ehr/patients/${pid}/trt`);
  assert.match(tab.text, /name="frequency_days_other" id="frequency_days_other" value="5"/);
  for (const bad of ["0", "400", "2.5", "abc"]) {
    r = await c.post(`/ehr/patients/${pid}/trt/program`, { ...base, frequency_days: "__other", frequency_days_other: bad });
    assert.equal(r.status, 400, bad);
  }
  assert.equal(prog().frequency_days, 5);
});

test("TRT ancillary meds: checkboxes with doses plus Other, stored as text, pre-checked; plain text still works", async () => {
  const c = await t.login("nurse");
  let r = await c.post(`/ehr/patients/${pid}/trt/program`, { ...base, frequency_days: "7",
    anc: ["Anastrozole", "hCG (human chorionic gonadotropin)"], anc_dose_0: "0.5 mg twice weekly", anc_dose_1: "500 IU twice weekly", ancillary_other: "DHEA 25 mg daily" });
  assert.equal(r.status, 302);
  assert.equal(prog().ancillary, "Anastrozole 0.5 mg twice weekly; hCG 500 IU twice weekly; DHEA 25 mg daily");
  const tab = await c.get(`/ehr/patients/${pid}/trt`);
  assert.match(tab.text, /name="anc" value="Anastrozole" checked/);
  assert.match(tab.text, /name="anc_dose_0"[^>]*value="0\.5 mg twice weekly"/);
  assert.match(tab.text, /name="anc" value="hCG \(human chorionic gonadotropin\)" checked/);
  assert.doesNotMatch(tab.text, /name="anc" value="Finasteride" checked/);
  assert.match(tab.text, /name="ancillary_other"[^>]*value="DHEA 25 mg daily"/);
  r = await c.post(`/ehr/patients/${pid}/trt/program`, { ...base, frequency_days: "7", ancillary: "Anastrozole 1 mg weekly" });
  assert.equal(prog().ancillary, "Anastrozole 1 mg weekly");
  r = await c.post(`/ehr/patients/${pid}/trt/program`, { ...base, frequency_days: "7", anc: "Finasteride" });
  assert.equal(prog().ancillary, "Finasteride");
});

test("TRT stop reason: dropdown with Other, required when stopped", async () => {
  const c = await t.login("nurse");
  let r = await c.post(`/ehr/patients/${pid}/trt/program`, { ...base, status: "stopped", frequency_days: "7" });
  assert.equal(r.status, 400);
  assert.match(r.text, /Say why therapy stopped/);
  assert.match(r.text, /<select id="stop_reason" name="stop_reason"/);
  r = await c.post(`/ehr/patients/${pid}/trt/program`, { ...base, status: "stopped", frequency_days: "7", stop_reason: "Hematocrit too high" });
  assert.equal(r.status, 302);
  assert.equal(prog().stop_reason, "Hematocrit too high");
  r = await c.post(`/ehr/patients/${pid}/trt/program`, { ...base, status: "stopped", frequency_days: "7", stop_reason: "__other", stop_reason_other: "Moved away" });
  assert.equal(prog().stop_reason, "Moved away");
  r = await c.post(`/ehr/patients/${pid}/trt/program`, { ...base, status: "stopped", frequency_days: "7", stop_reason: "__other", stop_reason_other: "" });
  assert.equal(r.status, 400);
  // back to active for the rest
  r = await c.post(`/ehr/patients/${pid}/trt/program`, { ...base, frequency_days: "7" });
  assert.equal(r.status, 302);
});

test("TRT side effects: checkboxes + notes joined into side_effects; pre-checked on error re-render; plain text works", async () => {
  const c = await t.login("nurse");
  const tab = await c.get(`/ehr/patients/${pid}/trt`);
  assert.match(tab.text, /name="side_effect" value="Acne \/ oily skin"/);
  let r = await c.post(`/ehr/patients/${pid}/trt/visits`, { visit_date: today(), bp_sys: "120", bp_dia: "80", side_effect: ["Acne / oily skin", "Headache"], side_effects_notes: "mild, improving" });
  assert.equal(r.status, 302, r.text.slice(0, 300));
  const last = () => t.db.prepare("SELECT side_effects FROM trt_visits WHERE patient_id = ? ORDER BY id DESC LIMIT 1").get(pid).side_effects;
  assert.equal(last(), "Acne / oily skin; Headache — mild, improving");
  r = await c.post(`/ehr/patients/${pid}/trt/visits`, { visit_date: today(), side_effect: "Hair loss" });
  assert.equal(r.status, 302);
  assert.equal(last(), "Hair loss");
  r = await c.post(`/ehr/patients/${pid}/trt/visits`, { visit_date: today(), side_effects: "Mild acne" });
  assert.equal(last(), "Mild acne");
  // Error (bad BP) keeps the ticks and notes
  r = await c.post(`/ehr/patients/${pid}/trt/visits`, { visit_date: today(), bp_sys: "999", bp_dia: "80", side_effect: ["Swelling / edema"], side_effects_notes: "ankles" });
  assert.equal(r.status, 400);
  assert.match(r.text, /name="side_effect" value="Swelling \/ edema" checked/);
  assert.doesNotMatch(r.text, /name="side_effect" value="Headache" checked/);
  assert.match(r.text, /name="side_effects_notes"[^>]*value="ankles"/);
});

test("TRT void reason: dropdown with Other, required; supplier datalist lists suppliers used", async () => {
  const c = await t.login("nurse");
  let r = await c.post(`/ehr/patients/${pid}/trt/doses`, { given_on: today(), kind: "administered", medication: "cypionate", dose_mg: "100" });
  assert.equal(r.status, 302, r.text.slice(0, 300));
  const doses = () => t.db.prepare("SELECT * FROM trt_doses WHERE patient_id = ? ORDER BY id DESC").all(pid);
  let d = doses()[0];
  const tab = await c.get(`/ehr/patients/${pid}/trt`);
  assert.match(tab.text, new RegExp(`<select id="void_reason_${d.id}" name="void_reason" required`));
  r = await c.post(`/ehr/patients/${pid}/trt/doses/${d.id}/void`, { void_reason: "" });
  assert.equal(r.status, 400);
  r = await c.post(`/ehr/patients/${pid}/trt/doses/${d.id}/void`, { void_reason: "__other", void_reason_other: "" });
  assert.equal(r.status, 400);
  r = await c.post(`/ehr/patients/${pid}/trt/doses/${d.id}/void`, { void_reason: "Duplicate entry" });
  assert.equal(r.status, 302);
  assert.equal(doses()[0].void_reason, "Duplicate entry");
  await c.post(`/ehr/patients/${pid}/trt/doses`, { given_on: today(), kind: "administered", medication: "cypionate", dose_mg: "100" });
  d = doses()[0];
  r = await c.post(`/ehr/patients/${pid}/trt/doses/${d.id}/void`, { void_reason: "__other", void_reason_other: "Pharmacy recall" });
  assert.equal(r.status, 302);
  assert.equal(doses()[0].void_reason, "Pharmacy recall");

  for (const [lot, supplier] of [["S1", "Acme Pharma"], ["S2", "Acme Pharma"], ["S3", "Beta Wholesale"]]) {
    r = await c.post("/ehr/trt/inventory/lots", { product: "Testosterone cypionate 200 mg/mL", lot_number: lot, expiration: addDays(today(), 300), concentration_mg_ml: "200", quantity_ml: "10", received_on: today(), supplier });
    assert.equal(r.status, 302, r.text.slice(0, 300));
  }
  const inv = await c.get("/ehr/trt/inventory");
  assert.match(inv.text, /name="supplier"[^>]*list="trt-suppliers"/);
  const dl = inv.text.match(/<datalist id="trt-suppliers">([\s\S]*?)<\/datalist>/)[1];
  assert.equal((dl.match(/value="Acme Pharma"/g) || []).length, 1);
  assert.match(dl, /value="Beta Wholesale"/);
});
