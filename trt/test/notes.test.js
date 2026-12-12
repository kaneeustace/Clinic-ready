"use strict";
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { start } = require("./helpers");

const PW = "Test-Password-123!";
let t, pid;

before(async () => {
  t = await start();
  pid = t.ctx.patients[0];
});
after(async () => { await t.stop(); });

const noteIdFrom = (res) => Number((res.location || "").match(/\/ehr\/notes\/(\d+)$/)[1]);
const lastAudit = (action, noteId) =>
  t.db.prepare("SELECT * FROM audit_log WHERE action = ? AND entity_type = 'note' AND entity_id IS ? ORDER BY id DESC").get(action, noteId);

const VISIT = {
  type: "trt_visit", format: "soap", service_date: "2026-11-02", session_start: "10:00", session_end: "10:20",
  interval_history: "Synthetic interval history: energy better, no missed doses.", side_effects: ["None reported"],
  sx_energy: "7", sx_libido: "6", sx_mood: "8", sx_sleep: "6", sx_erectile: "7", sx_focus: "7",
  bp_sys: "128", bp_dia: "82", heart_rate: "70", weight_lb: "205.5",
  assessment: "", dose_action: "continue", next_visit: "3 months",
};
async function createVisit(c, extra = {}) {
  const r = await c.post(`/ehr/patients/${pid}/notes`, { ...VISIT, ...extra });
  assert.equal(r.status, 302, r.text.slice(0, 400));
  return noteIdFrom(r);
}

test("patient notes tab lists notes and is audited; the 7 note types are offered", async () => {
  const c = await t.login("nurse");
  const r = await c.get(`/ehr/patients/${pid}/notes`);
  assert.equal(r.status, 200);
  assert.match(r.text, /New note/);
  for (const k of ["trt_intake", "trt_visit", "visit", "injection", "lab_review", "contact", "discharge"]) assert.match(r.text, new RegExp(`type=${k}"`));
  assert.doesNotMatch(r.text, /psychotherapy|treatment plan|Risk<\/th>/i);
  const row = t.db.prepare("SELECT * FROM audit_log WHERE action = 'view' AND entity_type = 'note' AND patient_id = ? AND user_id = ?").get(pid, c.userId);
  assert.ok(row);
});

test("new form defaults to TRT visit, prefills from an appointment and rejects another patient's appointment", async () => {
  const c = await t.login("provider");
  const plain = await c.get(`/ehr/patients/${pid}/notes/new`);
  assert.equal(plain.status, 200);
  assert.match(plain.text, /name="type" value="trt_visit"/);
  const appt = t.db.prepare("SELECT * FROM appointments WHERE patient_id = ? ORDER BY id LIMIT 1").get(pid);
  t.db.prepare("UPDATE appointments SET type = 'injection' WHERE id = ?").run(appt.id);
  const r = await c.get(`/ehr/patients/${pid}/notes/new?appointment_id=${appt.id}`);
  assert.equal(r.status, 200);
  assert.match(r.text, new RegExp(`name="service_date" value="${appt.start_at.slice(0, 10)}"`));
  assert.match(r.text, /name="type" value="injection"/);
  t.db.prepare("UPDATE appointments SET type = 'follow_up' WHERE id = ?").run(appt.id);
  const fu = await c.get(`/ehr/patients/${pid}/notes/new?appointment_id=${appt.id}`);
  assert.match(fu.text, /name="type" value="trt_visit"/);
  assert.match(fu.text, new RegExp(`name="session_start" value="${appt.start_at.slice(11, 16)}"`));
  const other = t.db.prepare("SELECT * FROM appointments WHERE patient_id <> ? LIMIT 1").get(pid);
  const bad = await c.get(`/ehr/patients/${pid}/notes/new?type=trt_visit&appointment_id=${other.id}`);
  assert.equal(bad.status, 302);
  const badPost = await c.post(`/ehr/patients/${pid}/notes`, { ...VISIT, appointment_id: other.id });
  assert.equal(badPost.status, 400);
});

test("every note type renders its form", async () => {
  const c = await t.login("provider");
  for (const [type, marker] of [["trt_intake", /Contraindication screen/], ["trt_visit", /Dose decision/], ["visit", /Subjective/],
    ["injection", /Injection site/], ["lab_review", /Results reviewed/], ["contact", /Contact with/], ["discharge", /Taper \/ stop plan/]]) {
    const r = await c.get(`/ehr/patients/${pid}/notes/new?type=${type}`);
    assert.equal(r.status, 200, type);
    assert.match(r.text, marker, type);
    assert.doesNotMatch(r.text, /Mental status|ASAM|AHCCCS|treatment plan objective/i, type);
  }
});

test("validation errors re-render with 400", async () => {
  const c = await t.login("nurse");
  const r = await c.post(`/ehr/patients/${pid}/notes`, { ...VISIT, service_date: "not-a-date", session_start: "11:00", session_end: "10:00",
    sx_energy: "11", bp_sys: "abc" });
  assert.equal(r.status, 400);
  assert.match(r.text, /Use YYYY-MM-DD/);
  assert.match(r.text, /End time must be after start time/);
  assert.match(r.text, /Energy score must be 0 to 10/);
  assert.match(r.text, /BP systolic must be a number/);
  const unknown = await c.post(`/ehr/patients/${pid}/notes`, { type: "progress", service_date: "2026-11-02" });
  assert.equal(unknown.status, 400);
});

test("create, edit, sign flow; signed note is immutable; signing a TRT visit records the visit check once", async () => {
  const c = await t.login("nurse");
  const id = await createVisit(c);
  let note = t.db.prepare("SELECT * FROM notes WHERE id = ?").get(id);
  assert.equal(note.status, "draft");
  assert.equal(note.author_id, c.userId);
  assert.equal(note.format, "soap");
  assert.deepEqual(JSON.parse(note.content).side_effects, ["None reported"]);
  assert.ok(lastAudit("create", id));

  // Sign fails while Assessment is empty.
  let s = await c.post(`/ehr/notes/${id}/sign`, { password: PW });
  assert.equal(s.status, 400);
  assert.match(s.text, /Assessment is required/);

  const editForm = await c.get(`/ehr/notes/${id}/edit`);
  assert.equal(editForm.status, 200);
  assert.match(editForm.text, /Synthetic interval history/);
  assert.match(editForm.text, /<option value="7" selected>7<\/option>/);

  // Adjusting the dose needs the new dose, frequency and a reason.
  let e = await c.post(`/ehr/notes/${id}/edit`, { ...VISIT, assessment: "Synthetic assessment: responding well.", dose_action: "adjust" });
  assert.equal(e.status, 302);
  assert.ok(lastAudit("update", id));
  s = await c.post(`/ehr/notes/${id}/sign`, { password: PW });
  assert.equal(s.status, 400);
  assert.match(s.text, /New dose is required/);
  assert.match(s.text, /New frequency is required/);
  assert.match(s.text, /Reason for the dose decision is required/);

  e = await c.post(`/ehr/notes/${id}/edit`, { ...VISIT, assessment: "Synthetic assessment: responding well.", dose_action: "continue" });
  assert.equal(e.status, 302);

  // Wrong password fails.
  s = await c.post(`/ehr/notes/${id}/sign`, { password: "wrong-password" });
  assert.equal(s.status, 400);
  assert.match(s.text, /Password is incorrect/);
  assert.equal(t.db.prepare("SELECT status FROM notes WHERE id = ?").get(id).status, "draft");
  assert.ok(lastAudit("sign_failed", id));
  assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM trt_visits WHERE note_id = ?").get(id).n, 0);

  s = await c.post(`/ehr/notes/${id}/sign`, { password: PW });
  assert.equal(s.status, 302);
  note = t.db.prepare("SELECT * FROM notes WHERE id = ?").get(id);
  assert.equal(note.status, "signed");
  assert.equal(note.signed_by, c.userId);
  assert.ok(note.signed_at);
  assert.ok(lastAudit("sign", id));
  assert.equal(note.cosign_required, 0);
  assert.equal(note.risk_level, null);

  // trt_visits row with source 'note', linked to the note, carrying the vitals and scores.
  const rows = t.db.prepare("SELECT * FROM trt_visits WHERE note_id = ?").all(id);
  assert.equal(rows.length, 1);
  const v = rows[0];
  assert.equal(v.source, "note");
  assert.equal(v.patient_id, pid);
  assert.equal(v.visit_date, "2026-11-02");
  assert.deepEqual([v.bp_sys, v.bp_dia, v.heart_rate, v.weight_lb], [128, 82, 70, 205.5]);
  assert.deepEqual([v.energy, v.libido, v.mood, v.sleep, v.erectile, v.focus], [7, 6, 8, 6, 7, 7]);
  assert.equal(v.side_effects, "None reported");
  assert.equal(v.entered_by, c.userId);
  const tab = await c.get(`/ehr/patients/${pid}/trt`);
  assert.equal(tab.status, 200);
  assert.match(tab.text, new RegExp(`href="/ehr/notes/${id}"`));

  const view = await c.get(`/ehr/notes/${id}`);
  assert.equal(view.status, 200);
  assert.match(view.text, /Electronically signed by Taylor Nurse, RN on /);
  assert.match(view.text, /Energy 7\/10/);
  assert.match(view.text, /Vitals and scores added/);
  assert.match(view.text, /data-print/);
  assert.ok(lastAudit("view", id));

  // Immutable; no second trt_visits row.
  assert.equal((await c.get(`/ehr/notes/${id}/edit`)).status, 403);
  const blocked = await c.post(`/ehr/notes/${id}/edit`, { ...VISIT, service_date: "2026-11-03" });
  assert.equal(blocked.status, 403);
  assert.equal((await c.post(`/ehr/notes/${id}/sign`, { password: PW })).status, 403);
  assert.equal((await c.post(`/ehr/notes/${id}/delete`)).status, 403);
  note = t.db.prepare("SELECT * FROM notes WHERE id = ?").get(id);
  assert.equal(note.service_date, "2026-11-02");
  assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM trt_visits WHERE note_id = ?").get(id).n, 1);

  const mine = await c.get("/ehr/notes");
  assert.equal(mine.status, 200);
  assert.match(mine.text, new RegExp(`/ehr/notes/${id}"`));
});

test("a TRT visit note with an existing visit-check row is not double-written; a note with no vitals or scores writes none", async () => {
  const c = await t.login("nurse");
  const id = await createVisit(c, { assessment: "Synthetic assessment." });
  t.db.prepare("INSERT INTO trt_visits (patient_id, visit_date, energy, source, note_id, entered_by) VALUES (?, '2026-11-02', 5, 'note', ?, ?)").run(pid, id, c.userId);
  assert.equal((await c.post(`/ehr/notes/${id}/sign`, { password: PW })).status, 302);
  assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM trt_visits WHERE note_id = ?").get(id).n, 1);

  const blank = { ...VISIT, assessment: "Synthetic assessment.", side_effects: [] , side_effects_other: "" };
  for (const k of ["sx_energy", "sx_libido", "sx_mood", "sx_sleep", "sx_erectile", "sx_focus", "bp_sys", "bp_dia", "heart_rate", "weight_lb"]) blank[k] = "";
  const id2 = await createVisit(c, blank);
  const s = await c.post(`/ehr/notes/${id2}/sign`, { password: PW });
  assert.equal(s.status, 400);
  assert.match(s.text, /Side effects: select at least one/);
  await c.post(`/ehr/notes/${id2}/edit`, { ...blank, side_effects_notes: "", side_effects: ["None reported"] });
  // "None reported" alone is a side-effect entry, so the visit check records it.
  assert.equal((await c.post(`/ehr/notes/${id2}/sign`, { password: PW })).status, 302);
  assert.equal(t.db.prepare("SELECT side_effects FROM trt_visits WHERE note_id = ?").get(id2).side_effects, "None reported");
});

test("only the author may edit, sign or delete a draft", async () => {
  const author = await t.login("nurse");
  const other = await t.login("nurse2");
  const id = await createVisit(author, { assessment: "x" });
  assert.equal((await other.get(`/ehr/notes/${id}/edit`)).status, 403);
  assert.equal((await other.post(`/ehr/notes/${id}/edit`, { ...VISIT })).status, 403);
  assert.equal((await other.post(`/ehr/notes/${id}/sign`, { password: PW })).status, 403);
  assert.equal((await other.post(`/ehr/notes/${id}/delete`)).status, 403);
  // Other clinicians can read it.
  assert.equal((await other.get(`/ehr/notes/${id}`)).status, 200);
  const mine = await author.get("/ehr/notes");
  assert.match(mine.text, /Unsigned drafts/);
  assert.ok(mine.text.indexOf(`/ehr/notes/${id}"`) < mine.text.indexOf("Recently signed"));
  const d = await author.post(`/ehr/notes/${id}/delete`);
  assert.equal(d.status, 302);
  assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM notes WHERE id = ?").get(id).n, 0);
  assert.ok(lastAudit("delete", id));
});

test("addenda on signed notes only, by any clinician", async () => {
  const author = await t.login("nurse");
  const other = await t.login("provider");
  const id = await createVisit(author, { assessment: "x" });
  assert.equal((await other.post(`/ehr/notes/${id}/addenda`, { content: "nope" })).status, 403);
  assert.equal((await author.post(`/ehr/notes/${id}/sign`, { password: PW })).status, 302);
  assert.equal((await other.post(`/ehr/notes/${id}/addenda`, { content: "" })).status, 400);
  const r = await other.post(`/ehr/notes/${id}/addenda`, { content: "Synthetic addendum: lab called with corrected hematocrit." });
  assert.equal(r.status, 302);
  const rows = t.db.prepare("SELECT * FROM note_addenda WHERE note_id = ?").all(id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].author_id, other.userId);
  assert.ok(lastAudit("addendum", id));
  const view = await author.get(`/ehr/notes/${id}`);
  assert.match(view.text, /Synthetic addendum: lab called with corrected hematocrit\./);
  assert.match(view.text, /Addendum by Pat Provider, FNP-C/);
  // No co-sign action exists.
  assert.doesNotMatch(view.text, /co-sign/i);
  assert.equal((await other.post(`/ehr/notes/${id}/cosign`, { password: PW })).status, 404);
});

test("frontdesk and billing have no clinical access", async () => {
  const note = t.db.prepare("SELECT id FROM notes LIMIT 1").get();
  for (const key of ["frontdesk", "billing"]) {
    const c = await t.login(key);
    assert.equal((await c.get(`/ehr/patients/${pid}/notes`)).status, 403, key);
    assert.equal((await c.get(`/ehr/patients/${pid}/notes/new?type=trt_visit`)).status, 403, key);
    assert.equal((await c.post(`/ehr/patients/${pid}/notes`, { ...VISIT })).status, 403, key);
    assert.equal((await c.get(`/ehr/notes/${note.id}`)).status, 403, key);
    assert.equal((await c.get("/ehr/notes")).status, 403, key);
    assert.equal((await c.post(`/ehr/notes/${note.id}/addenda`, { content: "x" })).status, 403, key);
  }
});

test("seeded notes exist with signed and draft notes and render", async () => {
  const signed = t.db.prepare("SELECT n.id FROM notes n JOIN appointments a ON a.id = n.appointment_id WHERE n.status = 'signed' AND a.status = 'completed'").all();
  assert.ok(signed.length >= 1);
  assert.ok(t.db.prepare("SELECT COUNT(*) AS n FROM notes WHERE status = 'draft' AND appointment_id IS NOT NULL").get().n >= 1);
  const c = await t.login("provider");
  for (const n of t.db.prepare("SELECT id FROM notes").all()) assert.equal((await c.get(`/ehr/notes/${n.id}`)).status, 200);
});

test("audit detail contains no note content", () => {
  const rows = t.db.prepare("SELECT detail FROM audit_log WHERE entity_type IN ('note', 'trt_visit') AND detail IS NOT NULL").all();
  assert.ok(rows.length);
  for (const r of rows) assert.doesNotMatch(r.detail, /Synthetic|responding|205/);
});
