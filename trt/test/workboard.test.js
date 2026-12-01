"use strict";
// Dashboard workboard: visits without a note, drafts waiting on a signature, signed notes. No supervisor co-signature.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { start } = require("./helpers");
const { today, addDays } = require("../src/views");
const { buildWorkboard, typeLabel } = require("../src/workboard");

let t, pid;
before(async () => {
  t = await start();
  pid = t.ctx.patients[5];
});
after(async () => { await t.stop(); });

const user = (key) => t.db.prepare("SELECT * FROM users WHERE id = ?").get(t.ctx.users[key]);
const appt = (clinician, day, type, start = "09:00", end = "09:30") => Number(t.db.prepare(
  `INSERT INTO appointments (patient_id, clinician_id, start_at, end_at, type, modality, status)
   VALUES (?, ?, ?, ?, ?, 'in_person', 'completed')`).run(pid, clinician, `${day}T${start}`, `${day}T${end}`, type).lastInsertRowid);
const note = (author, status, extra = {}) => Number(t.db.prepare(
  `INSERT INTO notes (patient_id, author_id, type, format, content, status, service_date, signed_at, signed_by)
   VALUES (?, ?, ?, ?, '{}', ?, ?, ?, ?)`).run(pid, author, extra.type || "trt_visit", extra.format || "soap", status, extra.service_date || today(),
  status === "signed" ? t.db.prepare("SELECT datetime('now') AS n").get().n : null, status === "signed" ? author : null).lastInsertRowid);

test("draft notes are In progress; signed notes are Done; nothing about co-signatures", async () => {
  const nurse2 = t.ctx.users.nurse2;
  const draft = note(nurse2, "draft");
  const signed = note(nurse2, "signed", { type: "injection", format: "narrative" });
  const wb = buildWorkboard(t.db, user("nurse2"));
  assert.ok(wb.progress.some((i) => i.kind === "sign" && i.href === `/ehr/notes/${draft}`));
  assert.ok(wb.done.some((i) => i.href === `/ehr/notes/${signed}` && i.what === "Signed"));
  assert.ok(!wb.progress.some((i) => ["await", "cosign"].includes(i.kind)));
  assert.equal(wb.cosignH, undefined);

  const casey = await t.login("nurse2");
  const dash = await casey.get("/ehr");
  assert.equal(dash.status, 200);
  assert.match(dash.text, /Workboard/);
  assert.match(dash.text, /Waiting on your signature/);
  assert.match(dash.text, /TRT visit/);
  assert.match(dash.text, /Injection note/);
  assert.match(dash.text, /data-deadline="/);
  assert.doesNotMatch(dash.text, /co-sign|supervisor/i);
});

test("note type labels follow the TRT note types", () => {
  assert.equal(typeLabel("trt_intake"), "TRT intake");
  assert.equal(typeLabel("trt_visit"), "TRT visit");
  assert.equal(typeLabel("lab_review"), "Lab review");
  assert.equal(typeLabel("discharge"), "Stop therapy / discharge");
});

test("visits without a note are To do with a 24-hour countdown; overdue items raise the alert", async () => {
  const casey = await t.login("nurse2");
  const day = today();
  const apptId = appt(t.ctx.users.nurse2, day, "follow_up", "00:00", "00:50");
  const dash = await casey.get("/ehr");
  assert.match(dash.text, new RegExp(`notes/new\\?appointment_id=${apptId}`));
  assert.match(dash.text, /Write note/);
  // An old visit is overdue and shows in the alert
  const old = appt(t.ctx.users.nurse2, addDays(day, -3), "follow_up");
  const d2 = await casey.get("/ehr");
  assert.match(d2.text, /Signatures due/);
  assert.match(d2.text, /Overdue by/);
  assert.match(d2.text, new RegExp(`appointment_id=${old}`));
  assert.match(d2.text, /Sign within 24 h of the visit/);
});

test("injection and lab-draw visits need no note once the dose or lab is recorded that day", () => {
  const nurse = t.ctx.users.nurse;
  const day = addDays(today(), -2);
  const inj = appt(nurse, day, "injection", "10:00", "10:15");
  const lab = appt(nurse, day, "lab_draw", "10:30", "10:40");
  const todo = () => buildWorkboard(t.db, user("nurse")).todo.map((i) => i.href);
  assert.ok(todo().some((h) => h.endsWith(`appointment_id=${inj}`)));
  assert.ok(todo().some((h) => h.endsWith(`appointment_id=${lab}`)));

  // A voided dose doesn't count
  const dose = Number(t.db.prepare(`INSERT INTO trt_doses (patient_id, given_on, kind, medication, dose_mg, given_by, voided_at, void_reason)
    VALUES (?, ?, 'administered', 'cypionate', 100, ?, datetime('now'), 'Entered in error')`).run(pid, day, nurse).lastInsertRowid);
  assert.ok(dose && todo().some((h) => h.endsWith(`appointment_id=${inj}`)));
  t.db.prepare(`INSERT INTO trt_doses (patient_id, given_on, kind, medication, dose_mg, given_by) VALUES (?, ?, 'administered', 'cypionate', 100, ?)`)
    .run(pid, day, nurse);
  assert.ok(!todo().some((h) => h.endsWith(`appointment_id=${inj}`)), "dose recorded: injection visit is documented");
  assert.ok(todo().some((h) => h.endsWith(`appointment_id=${lab}`)), "no lab yet: lab draw still needs a note");

  t.db.prepare("INSERT INTO trt_labs (patient_id, drawn_on, total_t, entered_by) VALUES (?, ?, 550, ?)").run(pid, day, nurse);
  assert.ok(!todo().some((h) => h.endsWith(`appointment_id=${lab}`)), "lab recorded: lab-draw visit is documented");

  // A follow-up visit the same day still needs its note
  const fu = appt(nurse, day, "follow_up", "11:00", "11:20");
  assert.ok(todo().some((h) => h.endsWith(`appointment_id=${fu}`)));
});
