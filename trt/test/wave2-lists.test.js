"use strict";
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { start } = require("./helpers");
const { today, addDays } = require("../src/views");

let t;
before(async () => { t = await start(); });
after(async () => { await t.stop(); });

const rows = (kind) => t.db.prepare("SELECT id, label, sort, active FROM clinic_lists WHERE kind = ? ORDER BY sort, label").all(kind);
const activeLabels = (kind) => rows(kind).filter((r) => r.active).map((r) => r.label);
const idOf = (kind, label) => t.db.prepare("SELECT id FROM clinic_lists WHERE kind = ? AND label = ?").get(kind, label).id;

test("Clinic lists page renders the room list with defaults; linked from Administration", async () => {
  const admin = await t.login("admin");
  const r = await admin.get("/ehr/admin/lists");
  assert.equal(r.status, 200);
  assert.match(r.text, /Rooms and locations/);
  assert.doesNotMatch(r.text, /Programs and tracks|Therapy groups/);
  assert.match(r.text, /value="Exam room 1"/);
  assert.match(r.text, /value="Injection room"/);
  assert.match(r.text, /Move up/);
  assert.match((await admin.get("/ehr/admin")).text, /href="\/ehr\/admin\/lists"/);
});

test("add, rename, move and remove items, with validation and audit", async () => {
  const admin = await t.login("admin");
  await admin.get("/ehr/admin/lists");
  const D = ["Exam room 1", "Exam room 2", "Injection room", "Lab draw"];
  let r = await admin.post("/ehr/admin/lists", { action: "add", kind: "room", label: "  Office   7 " });
  assert.equal(r.status, 302);
  assert.deepEqual(activeLabels("room"), [...D, "Office 7"]);
  const id7 = idOf("room", "Office 7");
  assert.ok(t.db.prepare("SELECT 1 FROM audit_log WHERE entity_type = 'clinic_lists' AND entity_id = ? AND action = 'update'").get(id7));

  // Duplicates (any case), blank and over-long names are refused; old kinds (program, group) are gone.
  await admin.post("/ehr/admin/lists", { action: "add", kind: "room", label: "office 7" });
  await admin.post("/ehr/admin/lists", { action: "add", kind: "room", label: "" });
  await admin.post("/ehr/admin/lists", { action: "add", kind: "room", label: "x".repeat(81) });
  await admin.post("/ehr/admin/lists", { action: "add", kind: "nope", label: "X" });
  await admin.post("/ehr/admin/lists", { action: "add", kind: "group", label: "Process group" });
  assert.equal(activeLabels("room").length, 5);
  assert.equal(activeLabels("group").length, 0);

  await admin.post("/ehr/admin/lists", { action: "rename", id: id7, label: "Exam room 2" });
  assert.equal(activeLabels("room").filter((l) => l === "Exam room 2").length, 1);
  await admin.post("/ehr/admin/lists", { action: "rename", id: id7, label: "Telehealth suite" });
  assert.ok(activeLabels("room").includes("Telehealth suite"));

  await admin.post("/ehr/admin/lists", { action: "up", id: id7 });
  assert.deepEqual(activeLabels("room"), ["Exam room 1", "Exam room 2", "Injection room", "Telehealth suite", "Lab draw"]);
  await admin.post("/ehr/admin/lists", { action: "down", id: idOf("room", "Exam room 1") });
  assert.deepEqual(activeLabels("room"), ["Exam room 2", "Exam room 1", "Injection room", "Telehealth suite", "Lab draw"]);
  await admin.post("/ehr/admin/lists", { action: "up", id: idOf("room", "Exam room 2") }); // already first: no change
  assert.deepEqual(activeLabels("room"), ["Exam room 2", "Exam room 1", "Injection room", "Telehealth suite", "Lab draw"]);

  await admin.post("/ehr/admin/lists", { action: "remove", id: idOf("room", "Lab draw") });
  assert.deepEqual(activeLabels("room"), ["Exam room 2", "Exam room 1", "Injection room", "Telehealth suite"]);
  assert.equal(t.db.prepare("SELECT active FROM clinic_lists WHERE kind = 'room' AND label = 'Lab draw'").get().active, 0);
  const page = await admin.get("/ehr/admin/lists");
  assert.doesNotMatch(page.text, /value="Lab draw"/);
  // Adding a removed name back brings it back.
  await admin.post("/ehr/admin/lists", { action: "add", kind: "room", label: "Lab draw" });
  assert.deepEqual(activeLabels("room"), ["Exam room 2", "Exam room 1", "Injection room", "Telehealth suite", "Lab draw"]);
});

test("non-admins cannot see or change clinic lists", async () => {
  for (const key of ["frontdesk", "nurse"]) {
    const c = await t.login(key);
    assert.equal((await c.get("/ehr/admin/lists")).status, 403);
    assert.equal((await c.post("/ehr/admin/lists", { action: "add", kind: "room", label: "Hacked" })).status, 403);
  }
  assert.ok(!activeLabels("room").includes("Hacked"));
});

test("appointment Location is a room dropdown with off-site places and Other; old values still show", async () => {
  const admin = await t.login("admin");
  await admin.get("/ehr/admin/lists");
  await admin.post("/ehr/admin/lists", { action: "add", kind: "room", label: "Annex B" });
  const fd = await t.login("frontdesk");
  const f = await fd.get("/ehr/schedule/new");
  assert.equal(f.status, 200);
  assert.match(f.text, /<select id="location" name="location"/);
  assert.match(f.text, /<optgroup label="Rooms">[^]*<option value="Annex B">Annex B<\/option>[^]*<\/optgroup><optgroup label="Off site">/);
  assert.match(f.text, /Telehealth \(patient&#39;s home\)|Telehealth \(patient's home\)/);
  assert.match(f.text, /name="location_other"/);

  const base = {
    patient_id: t.ctx.patients[0], clinician_id: t.ctx.users.nurse, time: "07:00", duration: "50",
    type: "follow_up", modality: "in_person", telehealth_url: "", notes: "", repeat_weeks: "1",
  };
  let r = await fd.post("/ehr/schedule", { ...base, date: addDays(today(), 71), location: "Annex B", location_other: "" });
  assert.equal(r.status, 302, r.text.slice(0, 300));
  const id1 = Number(r.location.match(/appointments\/(\d+)/)[1]);
  assert.equal(t.db.prepare("SELECT location FROM appointments WHERE id = ?").get(id1).location, "Annex B");

  r = await fd.post("/ehr/schedule", { ...base, date: addDays(today(), 72), location: "__other", location_other: "Library study room" });
  assert.equal(r.status, 302, r.text.slice(0, 300));
  const id2 = Number(r.location.match(/appointments\/(\d+)/)[1]);
  assert.equal(t.db.prepare("SELECT location FROM appointments WHERE id = ?").get(id2).location, "Library study room");

  // A free-text value saved earlier shows as Other with the text filled in on the edit form.
  const e = await fd.get(`/ehr/appointments/${id2}/edit`);
  assert.equal(e.status, 200);
  assert.match(e.text, /<option value="__other" selected>/);
  assert.match(e.text, /name="location_other" id="location_other" value="Library study room"/);
  assert.match((await fd.get(`/ehr/appointments/${id2}`)).text, /Library study room/);
});
