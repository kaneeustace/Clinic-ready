"use strict";
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { start } = require("./helpers");
const { addDays, today } = require("../src/views");
const billing = require("../src/routes/billing");

let t;
let pid; // a patient with no seeded billing activity, for clean balance math
let dosePid; // a patient for the dose-billing tests
before(async () => {
  t = await start();
  // Don't depend on the seed's fee list: start from the TRT defaults.
  t.db.prepare("DELETE FROM fee_schedule").run();
  billing.ensureDefaultFees(t.db);
  pid = t.ctx.patients[t.ctx.patients.length - 1];
  dosePid = t.ctx.patients[t.ctx.patients.length - 2];
  for (const p of [pid, dosePid]) {
    t.db.prepare("DELETE FROM payments WHERE patient_id = ?").run(p);
    t.db.prepare("DELETE FROM charges WHERE patient_id = ?").run(p);
    t.db.prepare("DELETE FROM diagnoses WHERE patient_id = ?").run(p);
  }
  t.db.prepare("INSERT INTO diagnoses (patient_id, icd10_code, description, is_primary) VALUES (?, 'R53.83', 'Other fatigue', 0)").run(pid);
  t.db.prepare("INSERT INTO diagnoses (patient_id, icd10_code, description, is_primary) VALUES (?, 'E29.1', 'Testicular hypofunction', 1)").run(pid);
  t.db.prepare("INSERT INTO diagnoses (patient_id, icd10_code, description, is_primary) VALUES (?, 'E29.1', 'Testicular hypofunction', 1)").run(dosePid);
});
after(async () => { await t.stop(); });

const balance = (patientId) => {
  const c = t.db.prepare("SELECT COALESCE(SUM(fee_cents),0) n FROM charges WHERE patient_id = ? AND status != 'void'").get(patientId).n;
  const p = t.db.prepare("SELECT COALESCE(SUM(amount_cents),0) n FROM payments WHERE patient_id = ?").get(patientId).n;
  return c - p;
};
const fee = (cpt) => t.db.prepare("SELECT fee_cents FROM fee_schedule WHERE cpt_code = ?").get(cpt).fee_cents;
const selectHtml = (text, name) => {
  const m = text.match(new RegExp(`<select[^>]*name="${name}"[^>]*>[\\s\\S]*?</select>`));
  return m ? m[0] : "";
};

function pastCompletedAppt(patientId, type = "follow_up", { modality = "in_person", daysAgo = 3 } = {}) {
  const d = addDays(today(), -daysAgo);
  return Number(t.db.prepare(`INSERT INTO appointments (patient_id, clinician_id, start_at, end_at, type, status, modality)
    VALUES (?, ?, ?, ?, ?, 'completed', ?)`).run(patientId, t.ctx.users.provider, `${d}T09:00`, `${d}T09:30`, type, modality).lastInsertRowid);
}
function dose(patientId, { daysAgo, kind = "administered", medication = "cypionate", mg = 200, voided = false }) {
  return Number(t.db.prepare(`INSERT INTO trt_doses (patient_id, given_on, kind, medication, dose_mg, given_by, voided_at, void_reason)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(patientId, addDays(today(), -daysAgo), kind, medication, mg, t.ctx.users.nurse,
    voided ? "2026-01-01 00:00:00" : null, voided ? "Duplicate entry" : null).lastInsertRowid);
}

test("TRT fee schedule loads lazily when empty; /billing/fees is an alias", async () => {
  t.db.prepare("DELETE FROM fee_schedule").run();
  const c = await t.login("billing");
  const r = await c.get("/ehr/billing/fees");
  assert.equal(r.status, 200);
  assert.equal(t.db.prepare("SELECT COUNT(*) n FROM fee_schedule").get().n, billing.DEFAULT_FEES.length);
  for (const code of ["99204", "99213", "99214", "96372", "J1071", "J3121", "S0189", "11980", "36415", "84403", "84153", "85014"]) {
    assert.match(r.text, new RegExp(`<td>${code}`), code);
  }
  assert.equal(t.db.prepare("SELECT description FROM fee_schedule WHERE cpt_code = 'J1071'").get().description, "Injection, testosterone cypionate, 1 mg");
  assert.doesNotMatch(r.text, /90837|H0004|AHCCCS/);
  // Not empty any more: nothing is added or overwritten.
  t.db.prepare("UPDATE fee_schedule SET fee_cents = 12345 WHERE cpt_code = '99213'").run();
  assert.equal(billing.ensureDefaultFees(t.db), 0);
  assert.equal(fee("99213"), 12345);
  t.db.prepare("DELETE FROM fee_schedule").run();
  assert.equal(billing.ensureDefaultFees(t.db), billing.DEFAULT_FEES.length);
  assert.equal((await c.get("/ehr/billing/fee-schedule")).status, 200);
});

test("billing dashboard renders totals, work queue, doses and charges", async () => {
  const c = await t.login("billing");
  const r = await c.get("/ehr/billing");
  assert.equal(r.status, 200);
  assert.match(r.text, /Unbilled charges/);
  assert.match(r.text, /Completed appointments without charges/);
  assert.match(r.text, /Doses not yet billed/);
  assert.match(r.text, /Create charge/);
  const f = await c.get("/ehr/billing?status=unbilled&from=2000-01-01&to=2100-01-01");
  assert.equal(f.status, 200);
  assert.ok(t.db.prepare("SELECT 1 FROM audit_log WHERE entity_type = 'charge' AND action = 'view' AND detail = 'billing dashboard'").get());
});

test("suggested code follows the appointment type; the linked note's type takes precedence", async () => {
  const c = await t.login("billing");
  for (const [type, code] of [["follow_up", "99213"], ["consult", "99204"], ["new_patient", "99204"], ["injection", "96372"], ["lab_draw", "36415"], ["pellet", "11980"]]) {
    const a = pastCompletedAppt(pid, type);
    const form = await c.get(`/ehr/patients/${pid}/charges/new?appointment_id=${a}`);
    assert.equal(form.status, 200, type);
    assert.match(selectHtml(form.text, "cpt_code"), new RegExp(`<option value="${code}" selected>`), type);
    t.db.prepare("DELETE FROM appointments WHERE id = ?").run(a);
  }
  assert.equal(billing.suggestCpt({ type: "other" }), "");

  // A signed TRT intake note on a follow-up appointment: 99204, not 99213.
  const a = pastCompletedAppt(pid, "follow_up");
  const nid = Number(t.db.prepare(`INSERT INTO notes (patient_id, author_id, appointment_id, type, format, content, status, service_date, signed_at, signed_by)
    VALUES (?, ?, ?, 'trt_intake', 'intake', '{}', 'signed', date('now'), datetime('now'), ?)`).run(pid, t.ctx.users.provider, a, t.ctx.users.provider).lastInsertRowid);
  let form = await c.get(`/ehr/patients/${pid}/charges/new?appointment_id=${a}`);
  assert.match(selectHtml(form.text, "cpt_code"), /<option value="99204" selected>/);
  assert.match(selectHtml(form.text, "note_id"), new RegExp(`<option value="${nid}" selected>`));
  assert.ok(form.text.indexOf("E29.1") < form.text.indexOf("R53.83"), "primary diagnosis first");

  t.db.prepare("UPDATE notes SET type = 'trt_visit', format = 'soap' WHERE id = ?").run(nid);
  form = await c.get(`/ehr/patients/${pid}/charges/new?appointment_id=${a}`);
  assert.match(selectHtml(form.text, "cpt_code"), /<option value="99213" selected>/);
  assert.match(form.text, /99214 when the visit was moderate complexity/);
  t.db.prepare("UPDATE notes SET type = 'injection', format = 'narrative' WHERE id = ?").run(nid);
  form = await c.get(`/ehr/patients/${pid}/charges/new?appointment_id=${a}`);
  assert.match(selectHtml(form.text, "cpt_code"), /<option value="96372" selected>/);
  assert.match(form.text, /J-code/);

  assert.deepEqual(billing.suggestCode({ appt: { type: "follow_up" }, note: { type: "trt_intake" } }).code, "99204");
  assert.equal(billing.suggestCode({ appt: { type: "follow_up" }, note: { type: "lab_review" } }).code, "99213");
  // Warn when the suggestion isn't in the active fee schedule.
  t.db.prepare("UPDATE fee_schedule SET active = 0 WHERE cpt_code = '11980'").run();
  const p = pastCompletedAppt(pid, "pellet");
  form = await c.get(`/ehr/patients/${pid}/charges/new?appointment_id=${p}`);
  assert.match(form.text, /Suggested code 11980 isn&#39;t in the active fee schedule|Suggested code 11980 isn't in the active fee schedule/);
  t.db.prepare("UPDATE fee_schedule SET active = 1 WHERE cpt_code = '11980'").run();
  t.db.prepare("DELETE FROM notes WHERE id = ?").run(nid);
  t.db.prepare("DELETE FROM appointments WHERE id IN (?, ?)").run(a, p);
});

test("charge form prefills from the appointment and creates a charge from the fee schedule", async () => {
  const c = await t.login("billing");
  const apptId = pastCompletedAppt(pid);
  const q = await c.get("/ehr/billing");
  assert.match(q.text, new RegExp(`appointment_id=${apptId}`));

  const r = await c.post(`/ehr/patients/${pid}/charges`, {
    appointment_id: apptId, date_of_service: t.db.prepare("SELECT substr(start_at,1,10) d FROM appointments WHERE id = ?").get(apptId).d,
    cpt_code: "99213", units: "1", fee: "", rendering_provider_id: t.ctx.users.provider, bill_to: "insurance", dx: ["R53.83", "E29.1"],
  });
  assert.equal(r.status, 302, r.text.slice(0, 2000));
  const ch = t.db.prepare("SELECT * FROM charges WHERE appointment_id = ?").get(apptId);
  assert.equal(ch.fee_cents, fee("99213"));
  assert.equal(ch.status, "unbilled");
  assert.equal(ch.diagnosis_codes, "E29.1,R53.83"); // problem-list order, primary first
  assert.ok(t.db.prepare("SELECT 1 FROM audit_log WHERE action = 'create' AND entity_type = 'charge' AND entity_id = ?").get(ch.id));
  const q2 = await c.get("/ehr/billing");
  assert.doesNotMatch(q2.text, new RegExp(`appointment_id=${apptId}"`));
});

test("drug codes take units = mg (up to 9999); other codes up to 10", async () => {
  const c = await t.login("billing");
  const base = { date_of_service: "2026-01-05", rendering_provider_id: t.ctx.users.nurse, bill_to: "patient", dx_other: "E29.1" };
  let r = await c.post(`/ehr/patients/${pid}/charges`, { ...base, cpt_code: "J1071", units: "200", modifier_1: "JZ" });
  assert.equal(r.status, 302, r.text.slice(0, 1500));
  let ch = t.db.prepare("SELECT * FROM charges WHERE patient_id = ? AND cpt_code = 'J1071' ORDER BY id DESC").get(pid);
  assert.equal(ch.units, 200);
  assert.equal(ch.fee_cents, fee("J1071") * 200);
  assert.equal(ch.modifier, "JZ");
  r = await c.post(`/ehr/patients/${pid}/charges`, { ...base, cpt_code: "36415", units: "2" });
  assert.equal(r.status, 302);
  ch = t.db.prepare("SELECT * FROM charges WHERE patient_id = ? AND cpt_code = '36415' ORDER BY id DESC").get(pid);
  assert.equal(ch.fee_cents, fee("36415") * 2);
  const n = t.db.prepare("SELECT COUNT(*) n FROM charges").get().n;
  r = await c.post(`/ehr/patients/${pid}/charges`, { ...base, cpt_code: "J1071", units: "10000" });
  assert.equal(r.status, 400);
  assert.match(r.text, /between 1 and 9999/);
  r = await c.post(`/ehr/patients/${pid}/charges`, { ...base, cpt_code: "99213", units: "11" });
  assert.equal(r.status, 400);
  assert.match(r.text, /between 1 and 10/);
  assert.equal(t.db.prepare("SELECT COUNT(*) n FROM charges").get().n, n);
});

test("invalid charges are rejected with 400", async () => {
  const c = await t.login("billing");
  const base = { date_of_service: "2026-01-05", units: "1", rendering_provider_id: t.ctx.users.nurse, dx_other: "E29.1" };
  const before = t.db.prepare("SELECT COUNT(*) n FROM charges").get().n;
  for (const body of [
    { ...base, cpt_code: "12345" },             // not in fee schedule
    { ...base, cpt_code: "9921" },              // bad format
    { ...base, cpt_code: "99213", units: "0" },
    { ...base, cpt_code: "99213", units: "" },
    { ...base, cpt_code: "99213", dx_other: "not-a-code" },
    { ...base, cpt_code: "99213", modifier_1: "JW" },              // JW on a non-drug code
    { ...base, cpt_code: "J1071", modifier_1: "JW", modifier_2: "JZ" },
    { ...base, cpt_code: "99213", modifier_1: "95", modifier_2: "93" },
  ]) {
    const r = await c.post(`/ehr/patients/${pid}/charges`, body);
    assert.equal(r.status, 400, JSON.stringify(body));
  }
  // appointment belonging to another patient
  const other = t.ctx.patients[0];
  const otherAppt = pastCompletedAppt(other);
  const r = await c.post(`/ehr/patients/${pid}/charges`, { ...base, cpt_code: "99213", appointment_id: otherAppt });
  assert.equal(r.status, 400);
  assert.match(r.text, /does not belong to this patient/);
  assert.equal(t.db.prepare("SELECT COUNT(*) n FROM charges").get().n, before);
});

test("same-day and modifier checks", async () => {
  const R = billing.checkChargeRules;
  assert.match(R({ cpt: "J1071", modifiers: ["JW", "JZ"] }).errors.modifier, /not both/);
  assert.match(R({ cpt: "99213", modifiers: ["JZ"] }).errors.modifier, /only on drug codes/);
  assert.match(R({ cpt: "99213", modifiers: ["95", "93"] }).errors.modifier, /not both/);
  assert.deepEqual(R({ cpt: "J1071", modifiers: ["JZ"] }).errors, {});
  assert.deepEqual(R({ cpt: "S0189", modifiers: ["JW"] }).errors, {});

  const inj = [{ cpt_code: "96372", modifier: null }];
  assert.match(R({ cpt: "99211", sameDay: inj }).warnings.join(" "), /99211 and 96372/);
  assert.match(R({ cpt: "96372", sameDay: [{ cpt_code: "99211", modifier: null }] }).warnings.join(" "), /99211 and 96372/);
  assert.match(R({ cpt: "99213", modifiers: [], sameDay: inj }).warnings.join(" "), /modifier 25/);
  assert.deepEqual(R({ cpt: "99213", modifiers: ["25"], sameDay: inj }).warnings, []);
  assert.match(R({ cpt: "96372", sameDay: [{ cpt_code: "99214", modifier: "" }] }).warnings.join(" "), /modifier 25/);
  assert.deepEqual(R({ cpt: "96372", sameDay: [{ cpt_code: "99214", modifier: "25" }] }).warnings, []);
  assert.deepEqual(R({ cpt: "J1071", sameDay: [{ cpt_code: "99214", modifier: "" }] }).warnings, []);
  const tele = { modality: "telehealth" };
  assert.match(R({ cpt: "99213", appt: tele }).warnings.join(" "), /no telehealth modifier/);
  for (const m of ["95", "93", "GT"]) assert.deepEqual(R({ cpt: "99213", modifiers: [m], appt: tele }).warnings, [], m);
  assert.deepEqual(R({ cpt: "98005", appt: tele }).warnings, [], "telehealth visit codes need no modifier");

  assert.deepEqual(billing.suggestModifiers({ cpt: "99213", appt: tele }).modifiers, ["95"]);
  assert.deepEqual(billing.suggestModifiers({ cpt: "96372", appt: tele }).modifiers, []);
  assert.deepEqual(billing.suggestModifiers({ cpt: "99213", appt: { modality: "in_person" } }).modifiers, []);

  // Through the form: a visit on the same day as an injection is saved with a modifier-25 warning.
  const c = await t.login("billing");
  const day = "2026-01-20";
  const base = { date_of_service: day, units: "1", rendering_provider_id: t.ctx.users.provider, dx_other: "E29.1" };
  assert.equal((await c.post(`/ehr/patients/${pid}/charges`, { ...base, cpt_code: "96372" })).status, 302);
  const r = await c.post(`/ehr/patients/${pid}/charges`, { ...base, cpt_code: "99213" });
  assert.equal(r.status, 302);
  const ledger = await c.get(r.location);
  assert.match(ledger.text, /add modifier 25/);
});

test("doses not yet billed: lines (units = mg), voided and dispensed doses, one-click create, re-post creates nothing, diagnosis required", async () => {
  const given = dose(dosePid, { daysAgo: 10, mg: 200 });
  const dispensed = dose(dosePid, { daysAgo: 11, kind: "dispensed", mg: 100 });
  const voided = dose(dosePid, { daysAgo: 12, voided: true });
  const gel = dose(dosePid, { daysAgo: 13, kind: "dispensed", medication: "gel", mg: 50 });
  const pellets = dose(dosePid, { daysAgo: 14, medication: "pellets", mg: 750 });
  const mine = new Set([given, dispensed, voided, gel, pellets]);
  const list = billing.unbilledDoses(t.db, { patientId: dosePid }).filter((d) => mine.has(d.id));
  const byId = Object.fromEntries(list.map((d) => [d.id, d]));
  assert.deepEqual(byId[given].lines, [{ cpt: "96372", units: 1 }, { cpt: "J1071", units: 200 }]);
  assert.deepEqual(byId[dispensed].lines, [{ cpt: "J1071", units: 100 }], "dispensed: drug only, no injection");
  assert.deepEqual(byId[pellets].lines, [{ cpt: "96372", units: 1 }, { cpt: "S0189", units: 1 }]);
  assert.ok(!byId[voided], "voided doses are left out");
  assert.ok(!byId[gel], "nothing to bill for dispensed gel");

  const c = await t.login("billing");
  let page = await c.get(`/ehr/patients/${dosePid}/billing`);
  assert.match(page.text, /Doses not yet billed/);
  assert.match(page.text, /Create unbilled charges/);
  assert.match(page.text, /96372 \+ J1071 × 200/);
  assert.match(page.text, new RegExp(`name="dose_id" value="${given}" checked`));
  const form = await c.get(`/ehr/patients/${dosePid}/charges/new`);
  assert.match(form.text, /not yet billed/);

  const n0 = t.db.prepare("SELECT COUNT(*) n FROM charges WHERE patient_id = ?").get(dosePid).n;
  let r = await c.post(`/ehr/patients/${dosePid}/charges/from-doses`, { dose_id: [String(given), String(dispensed)] });
  assert.equal(r.status, 302);
  const made = t.db.prepare("SELECT * FROM charges WHERE patient_id = ? ORDER BY id").all(dosePid).slice(n0);
  assert.equal(made.length, 3);
  const inj = made.find((x) => x.cpt_code === "96372");
  const drug = made.find((x) => x.cpt_code === "J1071" && x.date_of_service === addDays(today(), -10));
  assert.equal(inj.units, 1);
  assert.equal(inj.fee_cents, fee("96372"));
  assert.equal(drug.units, 200);
  assert.equal(drug.fee_cents, fee("J1071") * 200);
  for (const x of made) {
    assert.equal(x.pos, "11");
    assert.equal(x.status, "unbilled");
    assert.equal(x.rendering_provider_id, t.ctx.users.nurse, "the dose giver renders");
    assert.equal(x.diagnosis_codes, "E29.1");
    assert.ok(t.db.prepare("SELECT 1 FROM audit_log WHERE entity_type = 'charge' AND entity_id = ? AND detail LIKE 'from dose %'").get(x.id));
  }
  assert.ok(t.db.prepare("SELECT 1 FROM audit_log WHERE entity_type = 'charge' AND detail = ?").get(`from dose ${given}`));
  const left = billing.unbilledDoses(t.db, { patientId: dosePid }).map((d) => d.id);
  assert.ok(!left.includes(given) && !left.includes(dispensed));
  assert.ok(left.includes(pellets));

  // Re-posting the same doses creates nothing.
  r = await c.post(`/ehr/patients/${dosePid}/charges/from-doses`, { dose_id: [String(given), String(dispensed)] });
  assert.equal(r.status, 302);
  assert.equal(t.db.prepare("SELECT COUNT(*) n FROM charges WHERE patient_id = ?").get(dosePid).n, n0 + 3);

  // Voiding the drug charge puts the dose back on the list.
  await c.post(`/ehr/charges/${drug.id}/status`, { status: "void", confirm: "yes" });
  assert.ok(billing.unbilledDoses(t.db, { patientId: dosePid }).some((d) => d.id === given));

  // Dashboard tile and card.
  const dash = await c.get("/ehr/billing");
  assert.match(dash.text, /Doses not yet billed/);
  assert.match(dash.text, new RegExp(`/ehr/patients/${dosePid}/billing#doses`));

  // No active diagnosis: 400, nothing created.
  t.db.prepare("UPDATE diagnoses SET status = 'resolved' WHERE patient_id = ?").run(dosePid);
  const n1 = t.db.prepare("SELECT COUNT(*) n FROM charges WHERE patient_id = ?").get(dosePid).n;
  r = await c.post(`/ehr/patients/${dosePid}/charges/from-doses`, { dose_id: String(pellets) });
  assert.equal(r.status, 400);
  assert.match(r.text, /Add a diagnosis/);
  assert.equal(t.db.prepare("SELECT COUNT(*) n FROM charges WHERE patient_id = ?").get(dosePid).n, n1);
  t.db.prepare("UPDATE diagnoses SET status = 'active' WHERE patient_id = ?").run(dosePid);

  // Only billing:write may create them.
  const nurse = await t.login("nurse");
  assert.equal((await nurse.post(`/ehr/patients/${dosePid}/charges/from-doses`, { dose_id: String(pellets) })).status, 403);
  page = await nurse.get(`/ehr/patients/${dosePid}/billing`);
  assert.equal(page.status, 200);
  assert.doesNotMatch(page.text, /Create unbilled charges/);
});

test("ledger balance math with payments, adjustments and void", async () => {
  const c = await t.login("billing");
  const start = balance(pid);
  const visit = fee("99213");
  await c.post(`/ehr/patients/${pid}/charges`, {
    date_of_service: "2026-02-02", cpt_code: "99213", units: "1", rendering_provider_id: t.ctx.users.provider, dx_other: "E29.1",
  });
  const ch = t.db.prepare("SELECT * FROM charges WHERE patient_id = ? ORDER BY id DESC").get(pid);
  assert.equal(balance(pid), start + visit);

  let r = await c.post(`/ehr/patients/${pid}/payments`, { amount: "$25.00", method: "card", reference: "T1", received_on: "2026-02-02" });
  assert.equal(r.status, 302);
  r = await c.post(`/ehr/patients/${pid}/payments`, { amount: "10.50", method: "adjustment", adjustment_type: "Write-off", received_on: "2026-02-03" });
  assert.equal(r.status, 302);
  assert.equal(balance(pid), start + visit - 2500 - 1050);
  assert.ok(t.db.prepare("SELECT 1 FROM audit_log WHERE action = 'create' AND entity_type = 'payment' AND patient_id = ?").get(pid));

  for (const bad of [{ amount: "0" }, { amount: "-5" }, { amount: "abc" }, { amount: "5", method: "bitcoin" }, { amount: "5", received_on: "2026-13-01" }]) {
    const x = await c.post(`/ehr/patients/${pid}/payments`, { method: "cash", received_on: "2026-02-03", ...bad });
    assert.equal(x.status, 400, JSON.stringify(bad));
  }

  const page = await c.get(`/ehr/patients/${pid}/billing`);
  assert.equal(page.status, 200);
  const expected = (balance(pid) / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });
  assert.ok(page.text.includes(expected), `balance ${expected} shown`);
  assert.match(page.text, /Insurance on file/);
  assert.ok(t.db.prepare("SELECT 1 FROM audit_log WHERE action = 'view' AND entity_type = 'charge' AND patient_id = ? AND detail = 'ledger'").get(pid));

  // status workflow
  r = await c.post(`/ehr/charges/${ch.id}/status`, { status: "paid" });
  assert.equal(r.status, 400); // unbilled cannot jump to paid
  r = await c.post(`/ehr/charges/${ch.id}/status`, { status: "billed" });
  assert.equal(r.status, 302);
  r = await c.post(`/ehr/charges/${ch.id}/status`, { status: "void" });
  assert.equal(r.status, 400); // needs confirmation
  r = await c.post(`/ehr/charges/${ch.id}/status`, { status: "void", confirm: "yes" });
  assert.equal(r.status, 302);
  assert.equal(t.db.prepare("SELECT status FROM charges WHERE id = ?").get(ch.id).status, "void");
  assert.equal(balance(pid), start - 2500 - 1050);
  r = await c.post(`/ehr/charges/${ch.id}/status`, { status: "billed" });
  assert.equal(r.status, 400); // void is final
  assert.equal(t.db.prepare("SELECT status FROM charges WHERE id = ?").get(ch.id).status, "void");
  assert.ok(t.db.prepare("SELECT 1 FROM audit_log WHERE action = 'void' AND entity_type = 'charge' AND entity_id = ?").get(ch.id));
});

test("clinicians and front desk can view but not change billing", async () => {
  const ch = t.db.prepare("SELECT * FROM charges WHERE status = 'unbilled' LIMIT 1").get();
  for (const key of ["nurse", "frontdesk"]) {
    const c = await t.login(key);
    assert.equal((await c.get("/ehr/billing")).status, 200);
    assert.equal((await c.get(`/ehr/patients/${pid}/billing`)).status, 200);
    const r = await c.post(`/ehr/patients/${pid}/charges`, { date_of_service: "2026-01-05", cpt_code: "99213", units: "1", rendering_provider_id: t.ctx.users.nurse, dx_other: "E29.1" });
    assert.equal(r.status, 403);
    assert.equal((await c.post(`/ehr/patients/${pid}/payments`, { amount: "5", method: "cash", received_on: "2026-01-05" })).status, 403);
    assert.equal((await c.post(`/ehr/charges/${ch.id}/status`, { status: "billed" })).status, 403);
    assert.equal((await c.get(`/ehr/patients/${pid}/charges/new`)).status, 403);
  }
  assert.equal(t.db.prepare("SELECT status FROM charges WHERE id = ?").get(ch.id).status, "unbilled");
});

test("fee schedule: everyone with billing:read views, only admin edits", async () => {
  const b = await t.login("billing");
  assert.equal((await b.get("/ehr/billing/fee-schedule")).status, 200);
  assert.equal((await b.post("/ehr/billing/fee-schedule", { cpt_code: "99214", fee: "1" })).status, 403);

  const a = await t.login("admin");
  let r = await a.post("/ehr/billing/fee-schedule", { cpt_code: "99214", fee: "175.00", active: "1" });
  assert.equal(r.status, 302);
  assert.equal(fee("99214"), 17500);
  r = await a.post("/ehr/billing/fee-schedule", { cpt_code: "0591t", description: "Demo category III code", fee: "50", active: "1" });
  assert.equal(r.status, 302);
  assert.equal(fee("0591T"), 5000);
  r = await a.post("/ehr/billing/fee-schedule", { cpt_code: "9X83A", description: "Bad", fee: "50" });
  assert.equal(r.status, 400);
  r = await a.post("/ehr/billing/fee-schedule", { cpt_code: "99999", description: "No fee", fee: "" });
  assert.equal(r.status, 400);
});

test("superbill renders printable statement and is audited", async () => {
  const c = await t.login("billing");
  const visit = fee("99213");
  await c.post(`/ehr/patients/${pid}/charges`, {
    date_of_service: "2026-03-10", cpt_code: "99213", units: "1", rendering_provider_id: t.ctx.users.nurse, dx: ["E29.1"],
  });
  await c.post(`/ehr/patients/${pid}/payments`, { amount: "40", method: "check", reference: "CHK-9", received_on: "2026-03-10" });
  const r = await c.get(`/ehr/patients/${pid}/superbill?from=2026-03-01&to=2026-03-31`);
  assert.equal(r.status, 200);
  assert.match(r.text, /data-print/);
  assert.match(r.text, /ChartReady/);
  assert.match(r.text, /not set: Administration → Clinic settings/);
  assert.doesNotMatch(r.text, /AHCCCS|Box 19/);
  t.db.prepare("UPDATE clinic_settings SET name = 'Summit Men''s Health', address1 = '1 Main St', city = 'Mesa', state = 'AZ', zip = '85201', phone = '(480) 555-0100', npi = '1234567893', tax_id = '86-1234567' WHERE id = 1").run();
  const r2 = await c.get(`/ehr/patients/${pid}/superbill?from=2026-03-01&to=2026-03-31`);
  assert.match(r2.text, /Summit Men(&#39;|')s Health/);
  assert.match(r2.text, /1 Main St, Mesa, AZ 85201/);
  assert.match(r2.text, /Group NPI 1234567893 · Tax ID 86-1234567/);
  assert.doesNotMatch(r2.text, /not set: Administration/);
  const money = (cents) => (cents / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });
  assert.match(r.text, /99213/);
  assert.match(r.text, /E29\.1/);
  assert.match(r.text, /Taylor Nurse, RN/);
  assert.match(r.text, /NPI 0000000001/);
  assert.ok(r.text.includes(money(visit)));
  assert.match(r.text, /\$40\.00/);
  assert.ok(r.text.includes(money(visit - 4000)));
  const a = t.db.prepare("SELECT * FROM audit_log WHERE entity_type = 'superbill' AND action = 'view' ORDER BY id DESC").get();
  assert.equal(a.patient_id, pid);
  assert.doesNotMatch(a.detail || "", /E29|99213|Nurse/);
  // clinicians can view a superbill
  const th = await t.login("nurse");
  assert.equal((await th.get(`/ehr/patients/${pid}/superbill`)).status, 200);
});

test("unknown patient or charge returns 404", async () => {
  const c = await t.login("billing");
  assert.equal((await c.get("/ehr/patients/999999/billing")).status, 404);
  assert.equal((await c.post("/ehr/charges/999999/status", { status: "billed" })).status, 404);
  assert.equal((await c.post("/ehr/patients/999999/charges/from-doses", { dose_id: "1" })).status, 404);
});
