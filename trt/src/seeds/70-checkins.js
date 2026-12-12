"use strict";
/*
 * Demo lobby check-ins (fictional): two of today's patients checked in on the lobby iPad and answered the
 * symptom questions, which are saved as a trt_visits row (source 'checkin') like a real check-in.
 * One was a one-tap returning-patient check-in. Demo mode only. Runs inside seed()'s transaction.
 */
const { today } = require("../views");

module.exports = function seedCheckins(db, ctx) {
  if (process.env.EHR_DEMO !== "1") return;
  const P = ctx.patients;
  if (P.length < 12) return;
  const { SYMPTOMS } = require("../routes/trt");
  const keys = SYMPTOMS.map((q) => q.key);
  const t = today();
  const apptFor = db.prepare("SELECT * FROM appointments WHERE patient_id = ? AND substr(start_at, 1, 10) = ? ORDER BY start_at LIMIT 1");
  const insVisit = db.prepare(`INSERT INTO trt_visits (patient_id, visit_date, ${keys.join(", ")}, source, entered_by)
    VALUES (?, ?, ${keys.map(() => "?").join(", ")}, 'checkin', NULL)`);
  const insCheckin = db.prepare(`INSERT INTO checkins (appointment_id, patient_id, source, step, started_at, completed_at, contact_applied,
      insurance_changed, consent_name, consent_at, trt_visit_id, quick, created_by)
    VALUES (?, ?, 'lobby', 'done', datetime('now', ?), datetime('now', ?), 1, 0, ?, CASE WHEN ? IS NULL THEN NULL ELSE datetime('now', ?) END, ?, ?, ?)`);
  const scores = { energy: 8, libido: 7, mood: 8, sleep: 7, erectile: 8, focus: 7 };
  const avery = { energy: 7, libido: 6, mood: 7, sleep: 6, erectile: 6, focus: 7 };
  const rows = [
    // [patient index, scores, minutes ago started, quick (one-tap), consent signer]
    [0, scores, 40, 1, null],
    [9, avery, 25, 0, "Avery Thompson"],
  ];
  for (const [pi, sc, ago, quick, consent] of rows) {
    const a = apptFor.get(P[pi], t);
    if (!a) continue;
    const visit = Number(insVisit.run(P[pi], t, ...keys.map((k) => (sc[k] == null ? null : sc[k]))).lastInsertRowid);
    const done = `-${ago - 4} minutes`;
    insCheckin.run(a.id, P[pi], `-${ago} minutes`, done, consent, consent, done, visit, quick, ctx.users.frontdesk);
    db.prepare("UPDATE appointments SET status = 'checked_in' WHERE id = ?").run(a.id);
  }
};
