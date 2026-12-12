"use strict";
// Billing dropdowns: modifier slots, place of service list, fee schedule "Add a code" picker.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { start } = require("./helpers");
const { addDays, today } = require("../src/views");
const billing = require("../src/routes/billing");

let t, pid;
const dos = () => addDays(today(), -3);
const lastCharge = (p) => t.db.prepare("SELECT * FROM charges WHERE patient_id = ? ORDER BY id DESC").get(p);
const charge = (body) => ({
  date_of_service: dos(), cpt_code: "99213", units: "1", rendering_provider_id: t.ctx.users.provider, bill_to: "insurance", dx_other: "E29.1", ...body,
});
// The <select name="..."> element's HTML, for checking options inside one dropdown only.
const selectHtml = (text, name) => {
  const m = text.match(new RegExp(`<select[^>]*name="${name}"[^>]*>[\\s\\S]*?</select>`));
  return m ? m[0] : "";
};

before(async () => {
  t = await start();
  pid = t.ctx.patients[t.ctx.patients.length - 1];
  t.db.prepare("DELETE FROM fee_schedule").run();
  billing.ensureDefaultFees(t.db);
});
after(async () => { await t.stop(); });

test("charge form shows four modifier dropdowns and the full place-of-service list", async () => {
  const c = await t.login("billing");
  const r = await c.get(`/ehr/patients/${pid}/charges/new`);
  assert.equal(r.status, 200);
  for (const i of [1, 2, 3, 4]) {
    const s = selectHtml(r.text, `modifier_${i}`);
    assert.ok(s, `modifier_${i} select present`);
    assert.match(s, /<option value="" selected>—<\/option>/);
    assert.match(s, /<option value="JW">/);
    assert.match(s, /<option value="JZ">/);
    assert.match(s, /<option value="25">/);
    assert.match(s, /<optgroup label="Telehealth">/);
    for (const gone of ["HO", "HM", "HQ", "FQ", "HR", "HE", "HK"]) assert.doesNotMatch(s, new RegExp(`<option value="${gone}">`), gone);
  }
  assert.doesNotMatch(r.text, /<input name="modifier"/);
  const pos = selectHtml(r.text, "pos");
  for (const code of ["11", "02", "10", "12", "49", "22", "81", "99"]) assert.match(pos, new RegExp(`<option value="${code}"`));
  for (const code of ["53", "57", "55", "03"]) assert.doesNotMatch(pos, new RegExp(`<option value="${code}"`), code);
});

test("suggested modifiers are pre-selected in the slots on first render", async () => {
  const c = await t.login("billing");
  const d = dos();
  const appt = Number(t.db.prepare(`INSERT INTO appointments (patient_id, clinician_id, start_at, end_at, type, status, modality)
    VALUES (?, ?, ?, ?, 'follow_up', 'completed', 'telehealth')`).run(pid, t.ctx.users.nurse, `${d}T09:00`, `${d}T09:55`).lastInsertRowid);
  const r = await c.get(`/ehr/patients/${pid}/charges/new?appointment_id=${appt}`);
  assert.equal(r.status, 200);
  assert.match(selectHtml(r.text, "modifier_1"), /<option value="95" selected>/);
  assert.match(selectHtml(r.text, "modifier_2"), /<option value="" selected>/);
});

test("modifier slots combine into the stored space-separated value; old text field still works", async () => {
  const c = await t.login("billing");
  let r = await c.post(`/ehr/patients/${pid}/charges`, charge({ modifier_1: "25", modifier_2: "95", modifier_3: "", modifier_4: "" }));
  assert.equal(r.status, 302, r.text.slice(0, 1500));
  assert.equal(lastCharge(pid).modifier, "25 95");

  // blank slots in the middle are skipped, order kept
  r = await c.post(`/ehr/patients/${pid}/charges`, charge({ modifier_1: "", modifier_2: "XE", modifier_3: "", modifier_4: "59" }));
  assert.equal(r.status, 302);
  assert.equal(lastCharge(pid).modifier, "XE 59");

  // no modifiers -> NULL, as before
  r = await c.post(`/ehr/patients/${pid}/charges`, charge({ modifier_1: "", modifier_2: "" }));
  assert.equal(r.status, 302);
  assert.equal(lastCharge(pid).modifier, null);

  // older free-text fields
  r = await c.post(`/ehr/patients/${pid}/charges`, charge({ modifier: "gt 25" }));
  assert.equal(r.status, 302);
  assert.equal(lastCharge(pid).modifier, "GT 25");
  r = await c.post(`/ehr/patients/${pid}/charges`, charge({ modifiers: "95" }));
  assert.equal(r.status, 302);
  assert.equal(lastCharge(pid).modifier, "95");

  // a less common but valid modifier still passes MODIFIER_RE validation; a bad one does not
  r = await c.post(`/ehr/patients/${pid}/charges`, charge({ modifier_1: "U4" }));
  assert.equal(r.status, 302);
  assert.equal(lastCharge(pid).modifier, "U4");
  r = await c.post(`/ehr/patients/${pid}/charges`, charge({ modifier_1: "ABC" }));
  assert.equal(r.status, 400);
  assert.match(r.text, /Each modifier must be 2 letters or digits/);

  // more than 4 (slots plus old text) is rejected
  r = await c.post(`/ehr/patients/${pid}/charges`, charge({ modifier_1: "25", modifier_2: "95", modifier_3: "XE", modifier_4: "59", modifier: "GT" }));
  assert.equal(r.status, 400);
  assert.match(r.text, /at most 4 modifiers/);
  // the re-rendered form keeps the chosen slots
  assert.match(selectHtml(r.text, "modifier_1"), /<option value="25" selected>/);
  assert.match(selectHtml(r.text, "modifier_4"), /<option value="59" selected>/);
});

test("place of service is checked against the TRT list; JW/JZ and 95/93 rules apply", async () => {
  const c = await t.login("billing");
  let r = await c.post(`/ehr/patients/${pid}/charges`, charge({ pos: "49" }));
  assert.equal(r.status, 302);
  assert.equal(lastCharge(pid).pos, "49");
  r = await c.post(`/ehr/patients/${pid}/charges`, charge({ pos: "10", modifier_1: "95" }));
  assert.equal(r.status, 302, "telehealth POS 02/10 are allowed");
  assert.equal(lastCharge(pid).pos, "10");
  for (const pos of ["XX", "53"]) {
    r = await c.post(`/ehr/patients/${pid}/charges`, charge({ pos }));
    assert.equal(r.status, 400, pos);
  }
  r = await c.post(`/ehr/patients/${pid}/charges`, charge({ modifier_1: "95", modifier_2: "93" }));
  assert.equal(r.status, 400);
  assert.match(r.text, /Use 95 \(audio-video\) or 93 \(audio-only\), not both/);
  r = await c.post(`/ehr/patients/${pid}/charges`, charge({ modifier_1: "JW" }));
  assert.equal(r.status, 400);
  assert.match(r.text, /JW and JZ go only on drug codes/);
  r = await c.post(`/ehr/patients/${pid}/charges`, charge({ cpt_code: "J1071", units: "100", modifier_1: "JW", modifier_2: "JZ" }));
  assert.equal(r.status, 400);
  r = await c.post(`/ehr/patients/${pid}/charges`, charge({ cpt_code: "J1071", units: "100", modifier_1: "JW" }));
  assert.equal(r.status, 302);
  assert.equal(lastCharge(pid).modifier, "JW");
});

test("fee schedule: Add a code is a dropdown; a listed code fills the description; Other saves a custom code", async () => {
  const a = await t.login("admin");
  const page = await a.get("/ehr/billing/fee-schedule");
  assert.equal(page.status, 200);
  const s = selectHtml(page.text, "cpt_code");
  assert.match(s, /<option value="84270">/);
  assert.match(s, /<optgroup label="Telehealth visits">/);
  assert.doesNotMatch(s, /90837|H0004|H2019/);
  assert.match(s, /<option value="__other">/);
  assert.match(page.text, /name="cpt_code_other"/);

  t.db.prepare("DELETE FROM fee_schedule WHERE cpt_code IN ('84270', '0592T', 'G2211')").run();
  let r = await a.post("/ehr/billing/fee-schedule", { cpt_code: "84270", cpt_code_other: "", description: "", fee: "30", active: "1" });
  assert.equal(r.status, 302, r.text.slice(0, 1500));
  let row = t.db.prepare("SELECT * FROM fee_schedule WHERE cpt_code = '84270'").get();
  assert.equal(row.description, "SHBG (sex hormone binding globulin)");
  assert.equal(row.fee_cents, 3000);

  // a typed description wins
  r = await a.post("/ehr/billing/fee-schedule", { cpt_code: "84270", description: "SHBG (custom)", fee: "31", active: "1" });
  assert.equal(r.status, 302);
  assert.equal(t.db.prepare("SELECT description FROM fee_schedule WHERE cpt_code = '84270'").get().description, "SHBG (custom)");
  // updating an existing code without a description keeps the saved description
  r = await a.post("/ehr/billing/fee-schedule", { cpt_code: "84270", fee: "32", active: "1" });
  assert.equal(r.status, 302);
  row = t.db.prepare("SELECT * FROM fee_schedule WHERE cpt_code = '84270'").get();
  assert.equal(row.description, "SHBG (custom)");
  assert.equal(row.fee_cents, 3200);

  // Other: custom code, validated by CPT_RE
  r = await a.post("/ehr/billing/fee-schedule", { cpt_code: "__other", cpt_code_other: "0592t", description: "Custom category III", fee: "45", active: "1" });
  assert.equal(r.status, 302, r.text.slice(0, 1500));
  assert.equal(t.db.prepare("SELECT fee_cents FROM fee_schedule WHERE cpt_code = '0592T'").get().fee_cents, 4500);
  r = await a.post("/ehr/billing/fee-schedule", { cpt_code: "__other", cpt_code_other: "9X83A", description: "Bad", fee: "45", active: "1" });
  assert.equal(r.status, 400);
  assert.match(r.text, /Code must be a CPT code/);
  // Other without a description for an unlisted code still needs one
  r = await a.post("/ehr/billing/fee-schedule", { cpt_code: "__other", cpt_code_other: "G2211", description: "", fee: "45", active: "1" });
  assert.equal(r.status, 400);
  assert.match(r.text, /Description is required/);
  // nothing chosen
  r = await a.post("/ehr/billing/fee-schedule", { cpt_code: "", cpt_code_other: "", description: "x", fee: "45", active: "1" });
  assert.equal(r.status, 400);
});
