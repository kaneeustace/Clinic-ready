"use strict";
// Synthetic clinical notes: signed notes for a few completed appointments plus one draft.
// Runs inside seed()'s transaction, so no tx() here. (WP-F replaces this with the full TRT demo.)
module.exports = function seedNotes(db, ctx) {
  const appts = db.prepare(
    `SELECT a.*, u.role FROM appointments a JOIN users u ON u.id = a.clinician_id
     WHERE a.status = 'completed' ORDER BY a.start_at LIMIT 5`).all();
  if (!appts.length) return;
  const ins = db.prepare(
    `INSERT INTO notes (patient_id, appointment_id, author_id, type, format, content, status, service_date, signed_at, signed_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const trtVisit = (a) => ({
    session_start: a.start_at.slice(11, 16), session_end: a.end_at.slice(11, 16),
    interval_history: "Energy and libido improved since starting therapy. No missed doses. (Synthetic demo text.)",
    side_effects: "Mild acne on shoulders.",
    objective: "BP 128/82, HR 68, weight 204 lb.",
    labs_reviewed: "Trough total T and hematocrit reviewed.",
    assessment: "Hypogonadism, responding to testosterone cypionate.",
    plan_medications: "Continue current dose.", plan_labs: "CBC, total T and PSA in 3 months.", plan_followup: "Return in 12 weeks.",
  });
  const injection = () => ({
    narrative: "Testosterone cypionate given IM, right ventrogluteal. Tolerated well, no reaction. (Synthetic demo text.)",
  });
  appts.forEach((a, i) => {
    const isVisit = a.type === "follow_up";
    const draft = i === appts.length - 1;
    const signedAt = draft ? null : `${a.start_at.slice(0, 10)} ${String(Number(a.end_at.slice(11, 13)) + 5).padStart(2, "0")}:15:00`;
    ins.run(a.patient_id, a.id, a.clinician_id, isVisit ? "trt_visit" : "injection", isVisit ? "soap" : "narrative",
      JSON.stringify(isVisit ? trtVisit(a) : injection()), draft ? "draft" : "signed",
      a.start_at.slice(0, 10), signedAt, draft ? null : a.clinician_id);
  });
  void ctx;
};
