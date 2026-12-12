"use strict";
const { test, before, after, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { start } = require("./helpers");
const ai = require("../src/ai-review");

let t, pid, apptId;
before(async () => {
  t = await start();
  pid = t.ctx.patients[0];
  apptId = t.db.prepare("SELECT id FROM appointments WHERE patient_id = ? ORDER BY id LIMIT 1").get(pid).id;
  t.db.prepare("INSERT INTO diagnoses (patient_id, icd10_code, description, status, is_primary) VALUES (?, 'E29.1', 'Testicular hypofunction', 'active', 1)").run(pid);
});
after(async () => { await t.stop(); });
afterEach(() => ai.setClient(null));

function insertNote(type, content, { noAppt = false, service = "2026-11-02" } = {}) {
  const format = { trt_visit: "soap", visit: "soap", trt_intake: "intake" }[type] || "narrative";
  return Number(t.db.prepare(`INSERT INTO notes (patient_id, appointment_id, author_id, type, format, content, status, service_date)
    VALUES (?, ?, ?, ?, ?, ?, 'draft', ?)`).run(pid, noAppt ? null : apptId, t.ctx.users.provider, type, format, JSON.stringify(content), service).lastInsertRowid);
}
const base = { note_type: "trt_visit", service_date: "2026-11-02", session_minutes: 20, appointment: { modality: "in_person" }, charges: [],
  diagnoses: [{ code: "E29.1" }], labs: [], thresholds: { hct_max: 54, psa_max: 4, psa_rise: 1.4, t_low: 450, t_high: 600 } };
const issues = (ctx) => ai.ruleChecks({ ...base, ...ctx }).map((x) => x.issue).join(" | ");

test("rule: a dose change without a recent testosterone level", () => {
  const content = { assessment: "Trough below target with fatigue; increase dose.", dose_action: "adjust", new_dose_mg: "160" };
  assert.match(issues({ content }), /no total testosterone level is on file/);
  assert.match(issues({ content, labs: [{ drawn_on: "2026-03-01", total_t: 380 }] }), /latest total testosterone is from 2026-03-01/);
  assert.doesNotMatch(issues({ content, labs: [{ drawn_on: "2026-10-15", total_t: 380 }] }), /total testosterone/);
  assert.doesNotMatch(issues({ content: { ...content, dose_action: "continue" } }), /total testosterone/);
});

test("rule: hematocrit over the threshold with no action documented", () => {
  const labs = [{ drawn_on: "2026-10-15", total_t: 520, hematocrit: 55.4 }];
  const content = { assessment: "Doing better overall.", dose_action: "continue", labs_ordered: ["PSA"] };
  assert.match(issues({ labs, content }), /Hematocrit 55.4% is above the clinic's 54% threshold/);
  assert.doesNotMatch(issues({ labs, content: { ...content, dose_action: "hold" } }), /Hematocrit/);
  assert.doesNotMatch(issues({ labs, content: { ...content, plan: "Referred for therapeutic phlebotomy." } }), /Hematocrit/);
  assert.doesNotMatch(issues({ labs, content: { ...content, labs_ordered: ["CBC / hematocrit"] } }), /Hematocrit/);
  assert.doesNotMatch(issues({ labs, content, thresholds: { ...base.thresholds, hct_max: 56 } }), /Hematocrit/);
  assert.doesNotMatch(issues({ note_type: "lab_review", labs, content: { actions: ["Phlebotomy referral (high hematocrit)"] } }), /Hematocrit/);
  assert.match(issues({ note_type: "lab_review", labs, content: { actions: ["No change"] } }), /Hematocrit/);
});

test("rule: a PSA rise (or high PSA) with no plan", () => {
  const labs = [{ drawn_on: "2026-10-15", psa: 2.6 }, { drawn_on: "2026-03-01", psa: 0.9 }];
  const content = { assessment: "Stable on therapy.", dose_action: "continue" };
  assert.match(issues({ labs, content }), /PSA rose 1.7 ng\/mL within 12 months/);
  assert.doesNotMatch(issues({ labs, content: { ...content, plan: "Repeat PSA in 6 weeks; urology if confirmed." } }), /PSA rose/);
  assert.doesNotMatch(issues({ labs, content: { ...content, labs_ordered: ["PSA"] } }), /PSA rose/);
  assert.doesNotMatch(issues({ labs: [{ drawn_on: "2026-10-15", psa: 1.0 }, { drawn_on: "2026-03-01", psa: 0.9 }], content }), /PSA/);
  assert.match(issues({ labs: [{ drawn_on: "2026-10-15", psa: 4.8 }], content }), /PSA 4.8 ng\/mL is above 4/);
  assert.doesNotMatch(issues({ note_type: "lab_review", labs, content: { actions: ["Urology referral (PSA rise or high PSA)"] } }), /PSA rose/);
});

test("rule: E/M code not supported by the note", () => {
  assert.match(issues({ charges: [{ cpt: "99214" }], content: { assessment: "" } }), /E\/M code 99214 is billed, but the note has no assessment/);
  assert.match(issues({ charges: [{ cpt: "99215" }], session_minutes: 15, content: { assessment: "Stable." } }), /99215 needs 40\+ minutes/);
  assert.doesNotMatch(issues({ charges: [{ cpt: "99213" }], session_minutes: 25, content: { assessment: "Stable." } }), /E\/M/);
  assert.match(issues({ charges: [{ cpt: "99204" }], session_minutes: 50, content: { assessment: "Hypogonadism on therapy, reviewed labs and side effects in detail." } }), /New-patient code 99204/);
  assert.doesNotMatch(issues({ charges: [{ cpt: "96372" }], content: {} }), /E\/M/);
});

test("rule: injection note missing lot, dose or site", () => {
  assert.match(issues({ note_type: "injection", content: { medication: "cypionate" } }), /missing the lot, dose, site/);
  assert.match(issues({ note_type: "injection", content: { lot_id: "3", lot: "Lot A", dose_mg: "120" } }), /missing the site/);
  assert.doesNotMatch(issues({ note_type: "injection", content: { lot_id: "3", lot: "Lot A", dose_mg: "120", site: "Left glute" } }), /missing/);
});

test("rule: telehealth visit without a modifier; diagnosis; vague wording; a clean note has no findings", () => {
  assert.match(issues({ appointment: { modality: "telehealth" }, charges: [{ cpt: "99213", modifier: null }], content: { assessment: "Stable." } }), /without a telehealth modifier/);
  assert.doesNotMatch(issues({ appointment: { modality: "telehealth" }, charges: [{ cpt: "99213", modifier: "95" }], content: { assessment: "Stable." } }), /telehealth modifier/);
  assert.match(issues({ diagnoses: [], content: {} }), /no active diagnosis/);
  assert.match(issues({ content: { interval_history: "Doing well, no complaints." } }), /Vague phrasing/);
  const good = ai.ruleChecks({ ...base, charges: [{ cpt: "99213", modifier: null }], labs: [{ drawn_on: "2026-10-15", total_t: 540, hematocrit: 49, psa: 0.9 }],
    content: { interval_history: "Energy 7/10, libido improved, no missed doses.", assessment: "Hypogonadism, trough 540 in target.", dose_action: "continue" } });
  assert.deepEqual(good, []);
});

test("button runs rule checks without AI configured and is audited", async () => {
  const c = await t.login("provider");
  const id = insertNote("injection", { medication: "cypionate", tolerance: "well" });
  const view = await c.get(`/ehr/notes/${id}`);
  assert.match(view.text, /Check insurance compliance/);
  const r = await c.post(`/ehr/notes/${id}/compliance-review`);
  assert.equal(r.status, 200);
  assert.match(r.text, /Insurance compliance check/);
  assert.match(r.text, /Rule-based checks only/);
  assert.match(r.text, /missing the lot, dose, site/);
  const row = t.db.prepare("SELECT detail FROM audit_log WHERE action = 'compliance_review' AND entity_id = ?").get(id);
  assert.match(row.detail, /ai:off/);
  assert.doesNotMatch(row.detail, /cypionate/);
  assert.equal(JSON.parse(t.db.prepare("SELECT content FROM notes WHERE id = ?").get(id).content).medication, "cypionate");
  // Non-billable types have no button and are refused.
  const contact = insertNote("contact", { contact_who: "Lab", contact_how: "Phone", summary: "x" });
  assert.doesNotMatch((await c.get(`/ehr/notes/${contact}`)).text, /Check insurance compliance/);
  assert.equal((await c.post(`/ehr/notes/${contact}/compliance-review`)).status, 403);
});

test("the rule context uses the patient's labs and the clinic thresholds", async () => {
  t.db.prepare("INSERT INTO trt_labs (patient_id, drawn_on, hematocrit, total_t, entered_by) VALUES (?, '2026-10-20', 56.1, 610, ?)").run(pid, t.ctx.users.provider);
  const c = await t.login("provider");
  const id = insertNote("trt_visit", { interval_history: "Energy good.", assessment: "On therapy.", dose_action: "continue", next_visit: "3 months" });
  const r = await c.post(`/ehr/notes/${id}/compliance-review`);
  assert.match(r.text, /Hematocrit 56.1% is above the clinic&#39;s 54% threshold|Hematocrit 56.1% is above the clinic's 54% threshold/);
  t.db.prepare("UPDATE trt_settings SET hct_max = 57 WHERE id = 1").run();
  assert.doesNotMatch((await c.post(`/ehr/notes/${id}/compliance-review`)).text, /Hematocrit 56.1%/);
  t.db.prepare("UPDATE trt_settings SET hct_max = 54 WHERE id = 1").run();
});

test("AI findings are shown and no direct identifiers are sent, even ones typed into the note", async () => {
  let sent;
  ai.setClient({ beta: { messages: { create: async (req) => {
    sent = req;
    return { stop_reason: "end_turn", model: "claude-opus-5-5", content: [{ type: "text", text: JSON.stringify({
      summary: "Dose rationale is thin.",
      findings: [{ severity: "medium", category: "Medical necessity", issue: "The dose decision isn't tied to the trough level.", suggestion: "State the trough value and symptoms behind the decision.", quote: "Continue." }],
    }) }] };
  } } } });
  const patient = t.db.prepare("SELECT * FROM patients WHERE id = ?").get(pid);
  const c = await t.login("provider");
  const id = insertNote("trt_visit", { session_start: "10:00", session_end: "10:25",
    interval_history: `${patient.first_name} ${patient.last_name} (MRN ${patient.mrn}, DOB ${patient.dob}) reports better energy.`,
    assessment: "Hypogonadism on therapy.", dose_action: "continue", next_visit: "3 months" });
  const r = await c.post(`/ehr/notes/${id}/compliance-review`);
  assert.equal(r.status, 200);
  assert.match(r.text, /AI summary:<\/strong> Dose rationale is thin\./);
  assert.match(r.text, /The dose decision isn&#39;t tied to the trough level\./);
  assert.equal(sent.model, "claude-opus-5-5");
  assert.equal(sent.output_config.format.type, "json_schema");
  assert.equal(sent.fallbacks, "default");
  assert.match(sent.system, /testosterone replacement therapy/);
  assert.doesNotMatch(sent.system, /AHCCCS|psychotherapy|treatment plan/i);
  const payload = JSON.stringify(sent);
  for (const ident of [patient.first_name, patient.last_name, patient.mrn, patient.dob]) assert.ok(!payload.includes(ident), `leaked ${ident}`);
  assert.match(payload, /\[patient\] \[patient\] \(MRN \[MRN\], DOB \[DOB\]\) reports better energy/);
  assert.match(sent.messages[0].content, /"session_minutes": 25/);
  // The note itself is unchanged.
  assert.match(t.db.prepare("SELECT content FROM notes WHERE id = ?").get(id).content, new RegExp(patient.mrn));
});

test("AI refusal and API errors degrade to rule checks", async () => {
  const c = await t.login("provider");
  const id = insertNote("injection", { medication: "cypionate" });
  ai.setClient({ beta: { messages: { create: async () => ({ stop_reason: "refusal", content: [] }) } } });
  assert.match((await c.post(`/ehr/notes/${id}/compliance-review`)).text, /declined this request/);
  ai.setClient({ beta: { messages: { create: async () => { const e = new Error("rate"); e.status = 429; throw e; } } } });
  const r = await c.post(`/ehr/notes/${id}/compliance-review`);
  assert.equal(r.status, 200);
  assert.match(r.text, /busy \(rate limited\)/);
  assert.match(r.text, /missing the lot/);
  ai.setClient({ beta: { messages: { create: async () => { const e = new Error("Your credit balance is too low to access the Anthropic API."); e.status = 400; throw e; } } } });
  assert.match((await c.post(`/ehr/notes/${id}/compliance-review`)).text, /has no API credits/);
  const row = t.db.prepare("SELECT detail FROM audit_log WHERE action = 'compliance_review' AND entity_id = ? ORDER BY id DESC").get(id);
  assert.match(row.detail, /ai:error/);
});

test("front desk and billing cannot run compliance checks", async () => {
  const id = insertNote("trt_visit", { assessment: "x" });
  for (const role of ["frontdesk", "billing"]) {
    const r = await (await t.login(role)).post(`/ehr/notes/${id}/compliance-review`);
    assert.equal(r.status, 403, role);
  }
});

test("admin AI status card and connection test (no patient data sent)", async () => {
  let sentBody = null;
  ai.setClient({ beta: { messages: { create: async (b) => { sentBody = b; return { model: "claude-test", content: [{ type: "text", text: "OK" }] }; } } } });
  const admin = await t.login("admin");
  assert.match((await admin.get("/ehr/admin")).text, /AI note review/);
  const r = await admin.post("/ehr/admin/ai-test", {});
  assert.equal(r.status, 200);
  assert.match(r.text, /Working\. claude-test answered/);
  assert.match(JSON.stringify(sentBody.messages), /Connection test/);
  ai.setClient({ beta: { messages: { create: async () => { const e = new Error("Your credit balance is too low"); e.status = 400; throw e; } } } });
  const bad = await admin.post("/ehr/admin/ai-test", {});
  assert.equal(bad.status, 502);
  assert.match(bad.text, /no API credits/);
});
