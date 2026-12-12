"use strict";
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { start } = require("./helpers");

let t, pid;
before(async () => {
  t = await start();
  pid = Number(t.db.prepare("INSERT INTO patients (mrn, first_name, last_name, dob) VALUES ('DX-0001', 'Banner', 'Dxtest', '1978-04-04')").run().lastInsertRowid);
});
after(async () => { await t.stop(); });

const TRT_CODES = ["E29.1", "E23.0", "R68.82", "N52.9", "E66.9", "E78.5", "G47.33", "D75.1", "R97.20", "Z79.890"];

test("chart banner shows active diagnoses to clinical staff, not front desk or billing", async () => {
  t.db.prepare("INSERT INTO diagnoses (patient_id, icd10_code, description, status, is_primary) VALUES (?, 'E29.1', 'Testicular hypofunction', 'active', 1)").run(pid);
  for (const role of ["nurse", "provider", "admin"]) {
    const r = await (await t.login(role)).get(`/ehr/patients/${pid}`);
    assert.match(r.text, /chart-head__dx/, role);
    assert.match(r.text, /E29\.1/, role);
  }
  for (const role of ["frontdesk", "billing"]) {
    const r = await (await t.login(role)).get(`/ehr/patients/${pid}`);
    assert.doesNotMatch(r.text, /chart-head__dx/, role);
  }
  // Banner appears on other chart tabs too
  const c = await t.login("nurse");
  assert.match((await c.get(`/ehr/patients/${pid}/trt`)).text, /E29\.1/);
});

test("diagnosis quick-picks are TRT and men's health codes", async () => {
  const c = await t.login("provider");
  const r = await c.get(`/ehr/patients/${pid}`);
  const sel = r.text.slice(r.text.indexOf('name="icd10_code"'), r.text.indexOf("</select>", r.text.indexOf('name="icd10_code"')));
  for (const code of TRT_CODES) assert.match(sel, new RegExp(`<option value="${code.replace(".", "\\.")}"`), code);
  assert.doesNotMatch(sel, /value="F\d/, "no behavioral health F-codes");
  assert.match(sel, /D75\.1 · Secondary polycythemia/);

  // Picking a quick-pick fills the description
  assert.equal((await c.post(`/ehr/patients/${pid}/diagnoses`, { icd10_code: "Z79.890", icd10_code_other: "" })).status, 302);
  assert.equal(t.db.prepare("SELECT description FROM diagnoses WHERE patient_id = ? AND icd10_code = 'Z79.890'").get(pid).description, "Hormone replacement therapy");
  // Other codes still work with a description
  assert.equal((await c.post(`/ehr/patients/${pid}/diagnoses`, { icd10_code: "__other", icd10_code_other: "E28.39", description: "Other primary ovarian failure" })).status, 302);
});

test("front desk cannot add diagnoses", async () => {
  const r = await (await t.login("frontdesk")).post(`/ehr/patients/${pid}/diagnoses`, { icd10_code: "N52.9" });
  assert.equal(r.status, 403);
});
