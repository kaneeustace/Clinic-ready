"use strict";
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { start } = require("./helpers");
const { today, addDays } = require("../src/views");
const trt = require("../src/routes/trt");

let t, pid;
before(async () => {
  t = await start();
  pid = t.ctx.patients[2];
});
after(async () => { await t.stop(); });

const onHand = (lotId) => t.db.prepare("SELECT COALESCE(SUM(quantity_ml),0) AS q FROM trt_ledger WHERE lot_id = ?").get(lotId).q;

test("always on: tab and roster open for clinicians without any switch; front desk can't open them", async () => {
  assert.equal(trt.trtEnabled(t.db), true); // compatibility shim
  assert.ok(trt.settings(t.db), "settings row is created lazily");
  const c = await t.login("nurse");
  const chart = await c.get(`/ehr/patients/${pid}`);
  assert.equal(chart.status, 200);
  assert.match(chart.text, new RegExp(`href="/ehr/patients/${pid}/trt"`));
  const tab = await c.get(`/ehr/patients/${pid}/trt`);
  assert.equal(tab.status, 200);
  assert.match(tab.text, /<title>TRT · /);
  assert.doesNotMatch(tab.text, /turned off|Hormone therapy/);
  for (const p of ["/ehr/trt", "/ehr/trt/inventory", "/ehr/trt/settings"]) {
    const r = await c.get(p);
    assert.equal(r.status, 200, p);
    assert.match(r.text, /<h1>TRT<\/h1>/);
  }
  const fd = await t.login("frontdesk");
  assert.equal((await fd.get(`/ehr/patients/${pid}/trt`)).status, 403);
  assert.equal((await fd.get("/ehr/trt")).status, 403);
});

test("start a program (validated), banner pill, labs flags and labs due", async () => {
  const c = await t.login("nurse");
  let r = await c.post(`/ehr/patients/${pid}/trt/program`, { status: "active", medication: "cypionate" });
  assert.equal(r.status, 400);
  assert.match(r.text, /Active therapy needs a start date/);
  assert.match(r.text, /Enter how often/);
  const start = addDays(today(), -120);
  // Baseline before starting
  r = await c.post(`/ehr/patients/${pid}/trt/labs`, { drawn_on: addDays(start, -10), timing: "baseline", total_t: "210", hematocrit: "44", psa: "0.8" });
  assert.equal(r.status, 302);
  r = await c.post(`/ehr/patients/${pid}/trt/program`, { status: "active", medication: "cypionate", route: "im", dose_mg: "100", frequency_days: "7", start_date: start, prescriber_id: String(t.ctx.users.provider) });
  assert.equal(r.status, 302, r.text.slice(0, 300));
  const prog = t.db.prepare("SELECT * FROM trt_programs WHERE patient_id = ?").get(pid);
  assert.equal(prog.dose_mg, 100);
  assert.equal(prog.frequency_days, 7);

  // No follow-up labs 120 days after start (first labs due at 90): overdue
  let tab = await c.get(`/ehr/patients/${pid}/trt`);
  assert.equal(tab.status, 200);
  assert.match(tab.text, /Labs overdue since/);
  assert.match((await c.get(`/ehr/patients/${pid}`)).text, /TRT: 1 alert/);

  // Empty lab entry rejected; future date rejected
  r = await c.post(`/ehr/patients/${pid}/trt/labs`, { drawn_on: today() });
  assert.equal(r.status, 400);
  assert.match(r.text, /at least one result/);
  r = await c.post(`/ehr/patients/${pid}/trt/labs`, { drawn_on: addDays(today(), 2), total_t: "500" });
  assert.equal(r.status, 400);

  // Follow-up: Hct 55 (above 54) and PSA rise of 1.6 within 12 months
  r = await c.post(`/ehr/patients/${pid}/trt/labs`, { drawn_on: today(), timing: "trough", total_t: "650", hematocrit: "55.2", psa: "2.4" });
  assert.equal(r.status, 302);
  const flags = trt.flagsFor(trt.settings(t.db) && t.db.prepare("SELECT * FROM trt_programs WHERE patient_id = ?").get(pid),
    t.db.prepare("SELECT * FROM trt_labs WHERE patient_id = ? ORDER BY drawn_on DESC, id DESC").all(pid), trt.settings(t.db));
  const keys = flags.map((f) => f.key);
  assert.ok(keys.includes("hct"));
  assert.ok(keys.includes("psa_rise"));
  assert.ok(!keys.includes("labs_overdue"));
  assert.ok(!keys.includes("baseline"));
  tab = await c.get(`/ehr/patients/${pid}/trt`);
  assert.match(tab.text, /Hematocrit 55\.2% .* above 54%/);
  assert.match(tab.text, /PSA rose 1\.6 ng\/mL/);
  // Next labs due = today + 180 days
  assert.equal(trt.nextLabsDue(prog, t.db.prepare("SELECT * FROM trt_labs WHERE patient_id = ? ORDER BY drawn_on DESC").all(pid), trt.settings(t.db)), addDays(today(), 180));

  // Raising the threshold (admin) clears the hematocrit alert
  const admin = await t.login("admin");
  r = await c.post("/ehr/trt/settings", { hct_max: "56" });
  assert.equal(r.status, 403);
  const s = trt.settings(t.db);
  const body = { hct_max: "56", psa_max: String(s.psa_max), psa_rise: String(s.psa_rise), t_low: "700", t_high: "600", first_labs_days: "90", labs_every_days: "180" };
  r = await admin.post("/ehr/trt/settings", body);
  assert.equal(r.status, 400);
  assert.match(r.text, /high end of the target must be above/);
  r = await admin.post("/ehr/trt/settings", { ...body, t_low: "400", t_high: "700" });
  assert.equal(r.status, 302);
  assert.equal(trt.settings(t.db).hct_max, 56);
  assert.doesNotMatch((await c.get(`/ehr/patients/${pid}/trt`)).text, /Hematocrit 55\.2% .* above/);
});

test("stock: receive a lot, doses draw it down, expired/over-draw refused, void returns it, waste needs a witness", async () => {
  const c = await t.login("nurse");
  let r = await c.post("/ehr/trt/inventory/lots", { product: "Testosterone cypionate 200 mg/mL", lot_number: "", expiration: "", concentration_mg_ml: "200", quantity_ml: "10", received_on: today() });
  assert.equal(r.status, 400);
  r = await c.post("/ehr/trt/inventory/lots", { product: "Testosterone cypionate 200 mg/mL", lot_number: "AB123", expiration: addDays(today(), 400), concentration_mg_ml: "200", quantity_ml: "10", received_on: today(), supplier: "Example Wholesale" });
  assert.equal(r.status, 302);
  const lot = t.db.prepare("SELECT * FROM trt_lots WHERE lot_number = 'AB123'").get();
  assert.equal(onHand(lot.id), 10);

  // 100 mg at 200 mg/mL = 0.5 mL, worked out automatically
  r = await c.post(`/ehr/patients/${pid}/trt/doses`, { given_on: today(), kind: "administered", medication: "cypionate", lot_id: String(lot.id), dose_mg: "100", site: "Left glute" });
  assert.equal(r.status, 302, r.text.slice(0, 400));
  assert.equal(onHand(lot.id), 9.5);
  const dose = t.db.prepare("SELECT * FROM trt_doses WHERE patient_id = ? ORDER BY id DESC").get(pid);
  assert.equal(dose.volume_ml, 0.5);
  assert.match((await c.get(`/ehr/patients/${pid}`)).text, /TRT: .*|next dose/);

  // Mismatched mL vs mg refused; more than on hand refused
  r = await c.post(`/ehr/patients/${pid}/trt/doses`, { given_on: today(), kind: "administered", medication: "cypionate", lot_id: String(lot.id), dose_mg: "100", volume_ml: "1" });
  assert.equal(r.status, 400);
  assert.match(r.text, /is 200 mg, not 100 mg/);
  r = await c.post(`/ehr/patients/${pid}/trt/doses`, { given_on: today(), kind: "dispensed", medication: "cypionate", lot_id: String(lot.id), dose_mg: "2400", days_supply: "28" });
  assert.equal(r.status, 400);
  assert.match(r.text, /Only 9\.5 mL left/);
  // Dispensed needs days supply
  r = await c.post(`/ehr/patients/${pid}/trt/doses`, { given_on: today(), kind: "dispensed", medication: "cypionate", lot_id: String(lot.id), dose_mg: "400" });
  assert.equal(r.status, 400);
  assert.match(r.text, /days supply/);
  r = await c.post(`/ehr/patients/${pid}/trt/doses`, { given_on: today(), kind: "dispensed", medication: "cypionate", lot_id: String(lot.id), dose_mg: "400", days_supply: "28" });
  assert.equal(r.status, 302);
  assert.equal(onHand(lot.id), 7.5);
  const prog = t.db.prepare("SELECT * FROM trt_programs WHERE patient_id = ?").get(pid);
  const last = t.db.prepare("SELECT * FROM trt_doses WHERE patient_id = ? AND voided_at IS NULL ORDER BY given_on DESC, id DESC").get(pid);
  assert.equal(trt.nextDoseDue(prog, last), addDays(today(), 28));

  // Expired lot can't be used
  t.db.prepare("INSERT INTO trt_lots (product, lot_number, expiration, concentration_mg_ml, received_on) VALUES ('Old stock', 'EXP1', ?, 200, ?)").run(addDays(today(), -1), addDays(today(), -400));
  const old = t.db.prepare("SELECT id FROM trt_lots WHERE lot_number = 'EXP1'").get();
  t.db.prepare("INSERT INTO trt_ledger (lot_id, event, quantity_ml, occurred_on) VALUES (?, 'received', 2, ?)").run(old.id, addDays(today(), -400));
  r = await c.post(`/ehr/patients/${pid}/trt/doses`, { given_on: today(), kind: "administered", medication: "cypionate", lot_id: String(old.id), dose_mg: "100" });
  assert.equal(r.status, 400);
  assert.match(r.text, /expired/);

  // Void needs a reason and returns stock
  r = await c.post(`/ehr/patients/${pid}/trt/doses/${dose.id}/void`, { void_reason: "" });
  assert.equal(r.status, 400);
  r = await c.post(`/ehr/patients/${pid}/trt/doses/${dose.id}/void`, { void_reason: "Wrong client" });
  assert.equal(r.status, 302);
  assert.equal(onHand(lot.id), 8);
  assert.ok(t.db.prepare("SELECT voided_at FROM trt_doses WHERE id = ?").get(dose.id).voided_at);

  // Waste: witness must be someone else
  r = await c.post("/ehr/trt/inventory/waste", { lot_id: String(old.id), quantity_ml: "2", witness_id: String(t.ctx.users.nurse), reason: "Expired" });
  assert.equal(r.status, 400);
  assert.match(r.text, /witness must be someone else/);
  r = await c.post("/ehr/trt/inventory/waste", { lot_id: String(old.id), quantity_ml: "2", witness_id: String(t.ctx.users.provider), reason: "Expired" });
  assert.equal(r.status, 302);
  assert.equal(onHand(old.id), 0);
  // Close only when empty
  r = await c.post(`/ehr/trt/inventory/lots/${lot.id}/close`);
  assert.equal(r.status, 302);
  assert.equal(t.db.prepare("SELECT closed_at FROM trt_lots WHERE id = ?").get(lot.id).closed_at, null);
  r = await c.post(`/ehr/trt/inventory/lots/${old.id}/close`);
  assert.ok(t.db.prepare("SELECT closed_at FROM trt_lots WHERE id = ?").get(old.id).closed_at);

  // Count corrections are admin-only
  r = await c.post("/ehr/trt/inventory/adjust", { lot_id: String(lot.id), quantity_ml: "-0.5", reason: "Count" });
  assert.equal(r.status, 403);
  const admin = await t.login("admin");
  r = await admin.post("/ehr/trt/inventory/adjust", { lot_id: String(lot.id), quantity_ml: "-20", reason: "Count" });
  assert.equal(r.status, 400);
  r = await admin.post("/ehr/trt/inventory/adjust", { lot_id: String(lot.id), quantity_ml: "-0.5", reason: "Physical count" });
  assert.equal(r.status, 302);
  assert.equal(onHand(lot.id), 7.5);

  const inv = await c.get("/ehr/trt/inventory");
  assert.equal(inv.status, 200);
  assert.match(inv.text, /AB123/);
  assert.match(inv.text, /Dose voided \(returned\)/);
  const csv = await c.get("/ehr/trt/inventory.csv");
  assert.equal(csv.status, 200);
  assert.match(csv.headers.get("content-type"), /text\/csv/);
  assert.match(csv.text, /^date,event,product,lot,quantity_ml/);
  assert.match(csv.text, /wasted/);
  assert.ok(t.db.prepare("SELECT 1 FROM audit_log WHERE entity_type = 'trt_inventory' AND action = 'export'").get());
});

test("overview lists clients with alerts; visit check validates", async () => {
  const c = await t.login("nurse");
  const ov = await c.get("/ehr/trt");
  assert.equal(ov.status, 200);
  assert.match(ov.text, /On therapy/);
  assert.match(ov.text, new RegExp(`/ehr/patients/${pid}/trt`));
  let r = await c.post(`/ehr/patients/${pid}/trt/visits`, { visit_date: today(), bp_sys: "150" });
  assert.equal(r.status, 400);
  assert.match(r.text, /both blood pressure numbers/);
  r = await c.post(`/ehr/patients/${pid}/trt/visits`, { visit_date: today(), energy: "11" });
  assert.equal(r.status, 400);
  r = await c.post(`/ehr/patients/${pid}/trt/visits`, { visit_date: today(), bp_sys: "150", bp_dia: "92", heart_rate: "70", weight_lb: "201.5", energy: "6", libido: "5", mood: "7", sleep: "6", side_effects: "Mild acne" });
  assert.equal(r.status, 302);
  const tab = await c.get(`/ehr/patients/${pid}/trt`);
  assert.match(tab.text, /150\/92/);
  assert.match(tab.text, /Mild acne/);
  // Stopping requires a reason
  r = await c.post(`/ehr/patients/${pid}/trt/program`, { status: "stopped", medication: "cypionate" });
  assert.equal(r.status, 400);
  assert.match(r.text, /Say why therapy stopped/);
});

test("visit check: erection and focus scores, row source (staff / check-in / note), trend charts, visit note shortcut", async () => {
  const p = t.ctx.patients[6];
  for (const tb of ["trt_visits", "trt_labs", "trt_doses", "trt_programs"]) t.db.prepare(`DELETE FROM ${tb} WHERE patient_id = ?`).run(p);
  const c = await t.login("nurse");
  let tab = await c.get(`/ehr/patients/${p}/trt`);
  assert.match(tab.text, /name="erectile"/);
  assert.match(tab.text, /name="focus"/);
  assert.match(tab.text, new RegExp(`href="/ehr/patients/${p}/notes/new\\?type=trt_visit">Write visit note`));
  assert.doesNotMatch(tab.text, /id="trends"/, "no trends card without data");
  let r = await c.post(`/ehr/patients/${p}/trt/visits`, { visit_date: today(), erectile: "11" });
  assert.equal(r.status, 400);
  assert.match(r.text, /Erections must be between 0 and 10/);
  r = await c.post(`/ehr/patients/${p}/trt/visits`, { visit_date: addDays(today(), -30), energy: "3", erectile: "2", focus: "4" });
  assert.equal(r.status, 302);
  r = await c.post(`/ehr/patients/${p}/trt/visits`, { visit_date: today(), energy: "7", erectile: "6", focus: "8" });
  assert.equal(r.status, 302);
  const row = t.db.prepare("SELECT * FROM trt_visits WHERE patient_id = ? ORDER BY id DESC").get(p);
  assert.equal(row.erectile, 6);
  assert.equal(row.focus, 8);
  assert.equal(row.source, "staff");
  // A check-in row and a note row
  t.db.prepare("INSERT INTO trt_visits (patient_id, visit_date, energy, source) VALUES (?, ?, 5, 'checkin')").run(p, addDays(today(), -10));
  const note = t.db.prepare("SELECT id FROM notes LIMIT 1").get();
  if (note) t.db.prepare("INSERT INTO trt_visits (patient_id, visit_date, mood, source, note_id) VALUES (?, ?, 6, 'note', ?)").run(p, addDays(today(), -5), note.id);
  // Labs for the lab trends
  await c.post(`/ehr/patients/${p}/trt/labs`, { drawn_on: addDays(today(), -60), total_t: "300", hematocrit: "48", psa: "1.0" });
  await c.post(`/ehr/patients/${p}/trt/labs`, { drawn_on: addDays(today(), -1), total_t: "650", hematocrit: "55", psa: "1.2" });
  tab = await c.get(`/ehr/patients/${p}/trt`);
  assert.equal(tab.status, 200);
  assert.match(tab.text, /<th>Source<\/th>/);
  assert.match(tab.text, /Check-in/);
  if (note) assert.match(tab.text, new RegExp(`<a href="/ehr/notes/${note.id}">Visit note</a>`));
  assert.match(tab.text, /<th class="num">Erections<\/th>/);
  assert.match(tab.text, /id="trends"/);
  assert.match(tab.text, /<svg viewBox="0 0 320 130"[^>]*role="img"/);
  assert.match(tab.text, /<title id="tr-hct-t">Hematocrit: 2 results [^<]*latest 55 %; alert above \d+<\/title>/);
  assert.match(tab.text, /<title id="tr-erectile-t">Erections: 2 results/);
  assert.match(tab.text, /<polyline points="/);
  assert.doesNotMatch(tab.text, /<script(?![^>]*src=)/, "no inline scripts");
  // Front desk can't write notes: no shortcut for a read-only role
  const bill = await t.login("billing");
  const bt = await bill.get(`/ehr/patients/${p}/trt`);
  if (bt.status === 200) assert.doesNotMatch(bt.text, /Write visit note/);
});

test("lowStock and dashboardData: doses due or late, labs due within 14 days or overdue, bad flags, stock; gated by role", async () => {
  const td = today();
  const p = t.ctx.patients[7];
  for (const tb of ["trt_visits", "trt_labs", "trt_doses", "trt_programs"]) t.db.prepare(`DELETE FROM ${tb} WHERE patient_id = ?`).run(p);
  // Started 100 days ago, weekly; last dose 9 days ago (late); no follow-up labs (overdue at day 90); baseline PSA 4.5 (bad).
  t.db.prepare(`INSERT INTO trt_programs (patient_id, status, medication, dose_mg, route, frequency_days, start_date) VALUES (?, 'active', 'cypionate', 100, 'im', 7, ?)`).run(p, addDays(td, -100));
  t.db.prepare("INSERT INTO trt_labs (patient_id, drawn_on, timing, total_t, psa) VALUES (?, ?, 'baseline', 220, 4.5)").run(p, addDays(td, -110));
  t.db.prepare("INSERT INTO trt_doses (patient_id, given_on, kind, medication, dose_mg) VALUES (?, ?, 'administered', 'cypionate', 100)").run(p, addDays(td, -9));
  // A lot with 1.5 mL left and one expiring in 10 days
  const lot = (n, exp, ml) => {
    const id = Number(t.db.prepare("INSERT INTO trt_lots (product, lot_number, expiration, concentration_mg_ml, received_on) VALUES ('Testosterone cypionate 200 mg/mL', ?, ?, 200, ?)").run(n, exp, td).lastInsertRowid);
    t.db.prepare("INSERT INTO trt_ledger (lot_id, event, quantity_ml, occurred_on) VALUES (?, 'received', ?, ?)").run(id, ml, td);
    return id;
  };
  const low = lot("LOW1", addDays(td, 300), 1.5), soon = lot("SOON1", addDays(td, 10), 10), fine = lot("FINE1", addDays(td, 300), 10);
  const ls = trt.lowStock(t.db, td);
  const byId = Object.fromEntries(ls.map((l) => [l.id, l]));
  assert.ok(byId[low] && byId[low].low && !byId[low].expiring);
  assert.ok(byId[soon] && byId[soon].expiring && !byId[soon].low && !byId[soon].expired);
  assert.ok(!byId[fine]);
  assert.equal(byId[low].on_hand, 1.5);

  const d = trt.dashboardData(t.db, null, td);
  assert.equal(d.clinical, true);
  const dose = d.dosesDue.find((x) => x.patient_id === p);
  assert.ok(dose, "dose due listed");
  assert.equal(dose.next, addDays(td, -2));
  assert.equal(dose.late, true);
  assert.match(dose.regimen, /cypionate.*100 mg every 7 days/);
  assert.equal(dose.last.given_on, addDays(td, -9));
  const labs = d.labsDue.find((x) => x.patient_id === p);
  assert.ok(labs && labs.overdue && labs.due === addDays(td, -10));
  const rv = d.review.find((x) => x.patient_id === p);
  assert.deepEqual(rv.flags.map((f) => f.key).sort(), ["labs_overdue", "psa"]);
  assert.equal(d.counts.dosesDue, d.dosesDue.length);
  assert.equal(d.counts.stock, d.stock.length);
  assert.ok(d.counts.labAlerts >= 1 && d.counts.labsOverdue >= 1 && d.counts.onTherapy >= 1);
  // The overview banner uses the same stock rule
  const c = await t.login("nurse");
  assert.match((await c.get("/ehr/trt")).text, new RegExp(`${ls.length} lots are low or expiring`));

  // Front desk: stock only, no patient lists
  const fdUser = t.db.prepare("SELECT * FROM users WHERE id = ?").get(t.ctx.users.frontdesk);
  const f = trt.dashboardData(t.db, fdUser, td);
  assert.equal(f.clinical, false);
  assert.deepEqual([f.dosesDue.length, f.labsDue.length, f.review.length], [0, 0, 0]);
  assert.equal(f.stock.length, ls.length);
  const nurseUser = t.db.prepare("SELECT * FROM users WHERE id = ?").get(t.ctx.users.nurse);
  assert.ok(trt.dashboardData(t.db, nurseUser, td).dosesDue.some((x) => x.patient_id === p));
  assert.deepEqual(trt.SYMPTOMS.map((x) => x.key), ["energy", "libido", "mood", "sleep", "erectile", "focus"]);
  assert.equal(trt.program(t.db, p).medication, "cypionate");
  assert.equal(trt.labsFor(t.db, p).length, 1);
  assert.equal(trt.lastDose(t.db, p).given_on, addDays(td, -9));
});
