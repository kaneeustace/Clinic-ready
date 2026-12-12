"use strict";
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { start } = require("./helpers");

const PW = "Test-Password-123!";
let t, pid;

const ymd = (offset) => new Date(Date.now() + offset * 86400e3).toISOString().slice(0, 10);

function insNote(patientId, type, content, { status = "signed", author = "nurse", serviceDate = ymd(-10), format = "narrative" } = {}) {
  return Number(t.db.prepare(
    `INSERT INTO notes (patient_id, author_id, type, format, content, status, service_date, signed_at, signed_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(patientId, t.ctx.users[author], type, format, JSON.stringify(content), status, serviceDate,
    status === "signed" ? new Date().toISOString().slice(0, 19).replace("T", " ") : null,
    status === "signed" ? t.ctx.users[author] : null).lastInsertRowid);
}

before(async () => {
  t = await start();
  const mk = (mrn) => Number(t.db.prepare(
    "INSERT INTO patients (mrn, first_name, last_name, dob) VALUES (?, 'Rec', 'Tester', '1980-01-01')").run(mrn).lastInsertRowid);
  pid = mk("REC-0001");
  insNote(pid, "trt_visit", { subjective: "SIGNED-VISIT-DATA", assessment: "Improving on therapy", plan: "Continue current dose" });
  const signedId = insNote(pid, "injection", { medication: "testosterone_cypionate", dose_mg: "100", site: "Left glute", lot_label: "LOT-REC-1" });
  t.db.prepare("INSERT INTO note_addenda (note_id, author_id, content) VALUES (?, ?, 'ADDENDUM-TEXT')").run(signedId, t.ctx.users.nurse);
  insNote(pid, "trt_visit", { subjective: "DRAFT-SECRET-DATA" }, { status: "draft" });
  t.db.prepare("INSERT INTO diagnoses (patient_id, icd10_code, description) VALUES (?, 'E29.1', 'Testicular hypofunction')").run(pid);
  t.db.prepare("INSERT INTO medications (patient_id, name, dose, route, frequency, active) VALUES (?, 'Testosterone cypionate', '100 mg', 'IM', 'Weekly', 1)").run(pid);
});
after(async () => { await t.stop(); });

const exportBody = (extra = {}) => ({ password: PW, format: "html", sections: ["demographics", "diagnoses", "medications", "appointments", "notes", "billing"], ...extra });

test("record copy excludes drafts; includes signed notes, addenda, diagnoses and medications", async () => {
  const c = await t.login("nurse");
  const page = await c.get(`/ehr/patients/${pid}/records`);
  assert.equal(page.status, 200);
  assert.match(page.text, /Generate record copy/);
  assert.doesNotMatch(page.text, /psychotherapy|Part 2|client/i);
  const r = await c.post(`/ehr/patients/${pid}/records/export`, exportBody());
  assert.equal(r.status, 200, r.text.slice(0, 400));
  assert.match(r.text, /Designated record set copy/);
  assert.match(r.text, /data-print/);
  assert.match(r.text, /SIGNED-VISIT-DATA/);
  assert.match(r.text, /LOT-REC-1/);
  assert.match(r.text, /ADDENDUM-TEXT/);
  assert.match(r.text, /E29\.1/);
  assert.match(r.text, /Testosterone cypionate/);
  assert.match(r.text, /draft or unsigned documentation/i);
  assert.doesNotMatch(r.text, /DRAFT-SECRET-DATA/);
  assert.doesNotMatch(r.text, /psychotherapy|42 CFR Part 2/i);
  const a = t.db.prepare("SELECT * FROM audit_log WHERE action = 'export' AND entity_type = 'record_copy' AND patient_id = ? ORDER BY id DESC").get(pid);
  assert.ok(a);
  assert.match(a.detail, /sections=demographics,diagnoses/);
  assert.doesNotMatch(a.detail, /SIGNED-VISIT|Tester/);
  // internal print is not a disclosure
  assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM disclosures WHERE patient_id = ?").get(pid).n, 0);
});

test("section selection is honored", async () => {
  const c = await t.login("nurse");
  const r = await c.post(`/ehr/patients/${pid}/records/export`, exportBody({ sections: ["diagnoses"] }));
  assert.equal(r.status, 200);
  assert.match(r.text, /E29\.1/);
  assert.doesNotMatch(r.text, /SIGNED-VISIT-DATA|ADDENDUM-TEXT/);
  const none = await c.post(`/ehr/patients/${pid}/records/export`, exportBody({ sections: ["plans"] }));
  assert.equal(none.status, 400);
  assert.match(none.text, /Choose at least one section/);
});

test("password is required to generate a copy", async () => {
  const c = await t.login("nurse");
  const none = await c.post(`/ehr/patients/${pid}/records/export`, exportBody({ password: "" }));
  assert.equal(none.status, 400);
  assert.match(none.text, /Password is incorrect/);
  assert.doesNotMatch(none.text, /SIGNED-VISIT-DATA/);
  const bad = await c.post(`/ehr/patients/${pid}/records/export`, exportBody({ password: "wrong-password-xx", format: "json" }));
  assert.equal(bad.status, 400);
  assert.doesNotMatch(bad.headers.get("content-disposition") || "", /attachment/);
  assert.ok(t.db.prepare("SELECT 1 FROM audit_log WHERE action = 'reauth_failed' AND entity_type = 'record_copy' AND patient_id = ?").get(pid));
});

test("JSON download has attachment headers and excludes drafts", async () => {
  const c = await t.login("admin");
  const r = await c.post(`/ehr/patients/${pid}/records/export`, exportBody({ format: "json" }));
  assert.equal(r.status, 200);
  assert.match(r.headers.get("content-type"), /application\/json/);
  assert.match(r.headers.get("content-disposition"), /^attachment; filename="record-copy-REC-0001-\d{4}-\d{2}-\d{2}\.json"$/);
  const j = JSON.parse(r.text);
  assert.equal(j.title, "Designated record set copy");
  assert.match(j.exclusions, /draft/i);
  assert.equal(j.part2, undefined);
  assert.equal(j.treatment_plans, undefined);
  assert.equal(j.assessments, undefined);
  assert.equal(j.notes.length, 2);
  assert.deepEqual(j.notes.map((n) => n.type).sort(), ["injection", "trt_visit"]);
  const inj = j.notes.find((n) => n.type === "injection");
  assert.equal(inj.addenda.length, 1);
  assert.equal(inj.addenda[0].content, "ADDENDUM-TEXT");
  assert.ok(inj.sections.some((s) => /LOT-REC-1/.test(String(s.value))));
  assert.doesNotMatch(r.text, /DRAFT-SECRET-DATA/);
  assert.equal(j.diagnoses[0].icd10_code, "E29.1");
});

test("released-to-patient export is logged as a patient_request disclosure", async () => {
  const c = await t.login("nurse");
  const r = await c.post(`/ehr/patients/${pid}/records/export`, exportBody({ released: "1", released_method: "in_person" }));
  assert.equal(r.status, 200);
  const d = t.db.prepare("SELECT * FROM disclosures WHERE patient_id = ? ORDER BY id DESC").get(pid);
  assert.equal(d.basis, "patient_request");
  assert.equal(d.recipient, "Patient");
  assert.equal(d.method, "in_person");
  assert.equal(d.includes_part2, 0);
  assert.ok(t.db.prepare("SELECT 1 FROM audit_log WHERE action = 'create' AND entity_type = 'disclosure' AND entity_id = ?").get(d.id));
});

const disc = (extra = {}) => ({ disclosed_on: ymd(-1), recipient: "County Health Dept", purpose: "Reporting", description: "Diagnosis and dates of service",
  basis: "public_health", method: "fax", ...extra });

test("authorization basis needs a signed authorization on file with an unexpired date", async () => {
  const c = await t.login("nurse");
  const page = await c.get(`/ehr/patients/${pid}/disclosures`);
  assert.equal(page.status, 200);
  assert.match(page.text, /name="authorization_on_file"/);
  assert.match(page.text, /name="authorization_expires"/);

  const none = await c.post(`/ehr/patients/${pid}/disclosures`, disc({ basis: "authorization" }));
  assert.equal(none.status, 400);
  assert.match(none.text, /needs a signed patient authorization on file/);

  const noDate = await c.post(`/ehr/patients/${pid}/disclosures`, disc({ basis: "authorization", authorization_on_file: "1" }));
  assert.equal(noDate.status, 400);
  assert.match(noDate.text, /expiration date/);

  const expired = await c.post(`/ehr/patients/${pid}/disclosures`, disc({ basis: "authorization", authorization_on_file: "1", authorization_expires: ymd(-3) }));
  assert.equal(expired.status, 400);
  assert.match(expired.text, /expired/);

  assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM disclosures WHERE recipient = 'County Health Dept'").get().n, 0);

  const exp = ymd(180);
  const ok = await c.post(`/ehr/patients/${pid}/disclosures`, disc({ basis: "authorization", authorization_on_file: "1", authorization_expires: exp, recipient: "AUTH-RECIPIENT" }));
  assert.equal(ok.status, 302);
  const d = t.db.prepare("SELECT * FROM disclosures WHERE recipient = 'AUTH-RECIPIENT'").get();
  assert.match(d.description, new RegExp(`Signed patient authorization on file; expires ${exp}`));
  assert.equal(d.includes_part2, 0);
  assert.equal(d.authorization_note_id, null);
  assert.equal(d.entered_by, c.userId);
  assert.ok(t.db.prepare("SELECT 1 FROM audit_log WHERE action = 'create' AND entity_type = 'disclosure' AND entity_id = ?").get(d.id));
  const a = t.db.prepare("SELECT detail FROM audit_log WHERE action = 'create' AND entity_type = 'disclosure' AND entity_id = ?").get(d.id);
  assert.doesNotMatch(a.detail || "", /Diagnosis and dates of service|Tester/);
});

test("authorizationProblem helper", () => {
  const { authorizationProblem } = require("../src/routes/records");
  assert.match(authorizationProblem({ on_file: 0, expires_on: ymd(10) }, ymd(0)), /on file/);
  assert.match(authorizationProblem({ on_file: 1, expires_on: "" }, ymd(0)), /expiration/);
  assert.match(authorizationProblem({ on_file: 1, expires_on: ymd(-1) }, ymd(0)), /expired/);
  assert.equal(authorizationProblem({ on_file: 1, expires_on: ymd(0) }, ymd(0)), null);
});

test("disclosure field validation", async () => {
  const c = await t.login("nurse");
  const r = await c.post(`/ehr/patients/${pid}/disclosures`, disc({ disclosed_on: ymd(5), recipient: "", basis: "bogus" }));
  assert.equal(r.status, 400);
  assert.match(r.text, /can&#39;t be in the future|can't be in the future/);
  assert.match(r.text, /Enter the recipient/);
  assert.match(r.text, /valid basis/);
});

test("accounting excludes TPO / patient request / authorization; full log lists them", async () => {
  const c = await t.login("admin");
  for (const basis of ["treatment", "payment", "operations"]) {
    const r = await c.post(`/ehr/patients/${pid}/disclosures`, disc({ basis, recipient: `TPO-${basis.toUpperCase()}` }));
    assert.equal(r.status, 302);
  }
  const law = await c.post(`/ehr/patients/${pid}/disclosures`, disc({ basis: "judicial", recipient: "COURT-RECIPIENT" }));
  assert.equal(law.status, 302);
  const ph = await c.post(`/ehr/patients/${pid}/disclosures`, disc({ recipient: "PUBLIC-HEALTH-RECIPIENT" }));
  assert.equal(ph.status, 302);
  // older than 6 years: not shown
  t.db.prepare("INSERT INTO disclosures (patient_id, disclosed_on, recipient, purpose, description, basis) VALUES (?, ?, 'ANCIENT-RECIPIENT', 'x', 'x', 'required_by_law')")
    .run(pid, `${new Date().getFullYear() - 7}-01-01`);

  const r = await c.get(`/ehr/patients/${pid}/disclosures/accounting`);
  assert.equal(r.status, 200);
  assert.match(r.text, /data-print/);
  assert.doesNotMatch(r.text, /42 CFR part 2/i);
  const [accounting, full] = r.text.split('id="full-release-log"');
  assert.match(accounting, /COURT-RECIPIENT/);
  assert.match(accounting, /PUBLIC-HEALTH-RECIPIENT/);
  for (const x of ["TPO-TREATMENT", "TPO-PAYMENT", "TPO-OPERATIONS", "AUTH-RECIPIENT", "ANCIENT-RECIPIENT"]) assert.doesNotMatch(accounting, new RegExp(x));
  assert.doesNotMatch(accounting, /Patient request \/ right of access/);
  for (const x of ["TPO-TREATMENT", "TPO-PAYMENT", "TPO-OPERATIONS", "AUTH-RECIPIENT"]) assert.match(full, new RegExp(x));
  assert.doesNotMatch(full, /COURT-RECIPIENT|ANCIENT-RECIPIENT/);
  assert.ok(t.db.prepare("SELECT 1 FROM audit_log WHERE action = 'view' AND entity_type = 'disclosure' AND patient_id = ? AND detail LIKE 'accounting%'").get(pid));

  const list = await c.get(`/ehr/patients/${pid}/disclosures`);
  assert.equal(list.status, 200);
  assert.match(list.text, /TPO-TREATMENT/);
  assert.match(list.text, /Record a disclosure/);
  assert.ok(t.db.prepare("SELECT 1 FROM audit_log WHERE action = 'view' AND entity_type = 'disclosure' AND patient_id = ? AND detail = 'disclosure log'").get(pid));
});

test("permissions: frontdesk blocked; billing read-only; clinicians and admin can record", async () => {
  const fd = await t.login("frontdesk");
  assert.equal((await fd.get(`/ehr/patients/${pid}/records`)).status, 403);
  assert.equal((await fd.post(`/ehr/patients/${pid}/records/export`, exportBody())).status, 403);
  assert.equal((await fd.get(`/ehr/patients/${pid}/disclosures`)).status, 403);
  assert.equal((await fd.post(`/ehr/patients/${pid}/disclosures`, disc())).status, 403);

  const b = await t.login("billing");
  assert.equal((await b.get(`/ehr/patients/${pid}/records`)).status, 403);
  assert.equal((await b.post(`/ehr/patients/${pid}/records/export`, exportBody())).status, 403);
  const bl = await b.get(`/ehr/patients/${pid}/disclosures`);
  assert.equal(bl.status, 200);
  assert.doesNotMatch(bl.text, /Record a disclosure/);
  assert.equal((await b.get(`/ehr/patients/${pid}/disclosures/accounting`)).status, 200);
  const before = t.db.prepare("SELECT COUNT(*) AS n FROM disclosures").get().n;
  assert.equal((await b.post(`/ehr/patients/${pid}/disclosures`, disc())).status, 403);
  assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM disclosures").get().n, before);
  assert.ok(t.db.prepare("SELECT 1 FROM audit_log WHERE action = 'forbidden' AND user_id = ?").get(b.userId));

  const pr = await t.login("provider");
  assert.equal((await pr.post(`/ehr/patients/${pid}/disclosures`, disc({ recipient: "PRESCRIBER-REC" }))).status, 302);
  assert.equal((await t.client().get(`/ehr/patients/${pid}/records`)).status, 302); // not logged in
});

test("overview shows Records & disclosures card to clinical users only", async () => {
  const c = await t.login("nurse");
  const r = await c.get(`/ehr/patients/${pid}`);
  assert.match(r.text, /Records &amp; disclosures/);
  assert.match(r.text, new RegExp(`/ehr/patients/${pid}/disclosures/accounting`));
  const n = t.db.prepare("SELECT COUNT(*) AS n FROM disclosures WHERE patient_id = ?").get(pid).n;
  assert.match(r.text, new RegExp(`${n} recorded`));
  const fd = await t.login("frontdesk");
  assert.doesNotMatch((await fd.get(`/ehr/patients/${pid}`)).text, /Records &amp; disclosures/);
});
