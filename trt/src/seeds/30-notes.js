"use strict";
/*
 * Synthetic clinical notes (fictional text only), using the field keys of src/note-types.js.
 *  - Completed appointments get a note of the matching type: injection -> injection note, follow-up -> TRT visit,
 *    consult -> TRT intake, lab draw -> lab review. The newest one is left as a draft.
 *  - In demo mode a few hand-written notes tell the story of the panel: the hematocrit hold, the PSA referral,
 *    stopping for fertility, an ED/weight visit and a draft intake for today's consult.
 * Runs inside seed()'s transaction, so no tx() here.
 */
const { today, addDays } = require("../views");

const s = (n) => (n == null ? "" : String(n));
const scores = (e, l, m, sl, ed, f) => ({ sx_energy: s(e), sx_libido: s(l), sx_mood: s(m), sx_sleep: s(sl), sx_erectile: s(ed), sx_focus: s(f) });

module.exports = function seedNotes(db, ctx) {
  const P = ctx.patients;
  const U = ctx.users;
  const demo = process.env.EHR_DEMO === "1";
  const idx = (pid) => P.indexOf(pid);
  const staff = Object.fromEntries(db.prepare("SELECT id, name, credentials FROM users").all()
    .map((u) => [u.id, `${u.name}${u.credentials ? `, ${u.credentials}` : ""}`]));
  const ins = db.prepare(
    `INSERT INTO notes (patient_id, appointment_id, author_id, type, format, content, status, service_date, signed_at, signed_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const FORMAT = { trt_intake: "intake", trt_visit: "soap", visit: "soap", injection: "narrative", lab_review: "narrative", contact: "narrative", discharge: "narrative" };
  const add = (pid, apptId, author, type, content, date, { draft = false, at = "17:10" } = {}) =>
    ins.run(pid, apptId, author, type, FORMAT[type], JSON.stringify(content), draft ? "draft" : "signed", date,
      draft ? null : `${date} ${at}:00`, draft ? null : author);

  // Per-patient details for the generated notes (index into ctx.patients).
  const ENANTHATE = new Set([2]);
  const DOSE = { 0: 140, 1: 60, 2: 120, 3: 160, 5: 100, 6: 120, 7: 100, 9: 100, 10: 160, 11: 120 };
  const SITES = ["Left glute", "Right glute", "Left deltoid", "Right deltoid"];

  const injection = (a, i) => {
    const pi = idx(a.patient_id);
    return {
      medication: ENANTHATE.has(pi) ? "enanthate" : "cypionate",
      lot_id: "", lot: ENANTHATE.has(pi) ? "ENA-24M77" : "CYP-25F042",
      dose_mg: s(DOSE[pi] || 100), route: "Intramuscular (IM)", site: SITES[i % SITES.length],
      given_by: staff[a.clinician_id] || "", tolerance: "well",
      next_due: addDays(a.start_at.slice(0, 10), 7),
      notes: i % 3 === 0 ? "No missed doses. Reviewed site rotation." : "",
    };
  };
  const trtVisit = (a, i) => ({
    session_start: a.start_at.slice(11, 16), session_end: a.end_at.slice(11, 16),
    ...scores(7, 6, 7, 6, 7, 7),
    interval_history: i % 2 ? "Energy and libido better since the last visit. No missed doses. Sleeping 6 to 7 hours."
      : "Feels steady on the current dose. Some afternoon fatigue on busy weeks. Using CPAP most nights.",
    side_effects: i % 3 === 0 ? ["Acne / oily skin"] : ["None reported"],
    side_effects_notes: i % 3 === 0 ? "Mild acne on shoulders, using benzoyl peroxide wash." : "",
    bp_sys: "128", bp_dia: "82", heart_rate: "68", weight_lb: "204",
    total_t: "532", hematocrit: "47.8", psa: "1.0", estradiol: "28",
    objective: "Well appearing. No edema. Injection sites clean.",
    diagnosis: "E29.1",
    assessment: "Hypogonadism, symptoms improved on testosterone. Trough level in the 450–600 target, hematocrit and PSA acceptable.",
    dose_action: "continue", labs_ordered: ["Total testosterone", "CBC / hematocrit", "PSA"], next_visit: "3 months",
    plan: "Labs one week before the next visit.",
  });
  const intake = () => ({
    chief_complaint: "Fatigue and low libido for about a year.",
    ...scores(3, 3, 5, 5, 4, 4),
    onset: "Gradual over 12 to 18 months. Needs a nap most afternoons, less interest in sex, slower recovery from workouts.",
    prior_use: "None", prior_use_details: "",
    fertility_plans: "No plans for (more) children",
    medical_history: "Mild hypertension, controlled. No prostate or breast cancer history. Father had a heart attack at 68.",
    meds_allergies: "See chart.",
    contraindications: ["None identified"],
    tt_1: "248", tt_1_date: "", tt_2: "262", tt_2_date: "", free_t: "47", lh: "4.2", fsh: "5.0", hematocrit: "45.0", psa: "0.7", estradiol: "17",
    bp_sys: "132", bp_dia: "84", heart_rate: "74", weight_lb: "212", bmi: "29.6",
    testicular_exam: "Normal size and consistency", prostate_exam: "Normal",
    diagnosis: "E29.1",
    assessment: "Symptomatic hypogonadism confirmed on two morning total testosterone levels. No contraindications.",
    start_trt: "yes", medication: "cypionate", dose_mg: "100", frequency: "7", route: "Intramuscular (IM)",
    followup_labs: "12 weeks", plan_notes: "Weekly injections in clinic. Trough labs before the 12th dose.",
    consent: "1",
  });
  const labReview = () => ({
    results_reviewed: "Trough total testosterone 541 ng/dL; hematocrit 48.1%; PSA 0.8 ng/mL; estradiol 30 pg/mL.",
    interpretation: "In the 450–600 target. Hematocrit and PSA within limits.",
    actions: ["No change"], action_details: "", patient_notified: "Patient portal",
  });

  const appts = db.prepare(
    `SELECT a.* FROM appointments a WHERE a.status = 'completed' AND a.start_at < ? ORDER BY a.start_at LIMIT ?`).all(`${today()}T00:00`, demo ? 60 : 5);
  const held = demo ? new Set([3, 6, 7].map((i) => P[i])) : new Set(); // their own notes are hand-written below
  appts.filter((a) => !held.has(a.patient_id)).forEach((a, i, list) => {
    const draft = i === list.length - 1;
    const date = a.start_at.slice(0, 10);
    const type = { injection: "injection", follow_up: "trt_visit", consult: "trt_intake", new_patient: "trt_intake", lab_draw: "lab_review", pellet: "visit" }[a.type] || "trt_visit";
    const content = type === "injection" ? injection(a, i) : type === "trt_intake" ? intake() : type === "lab_review" ? labReview() : trtVisit(a, i);
    add(a.patient_id, a.id, a.clinician_id, type, content, date, { draft });
  });

  if (!demo || P.length < 12) return;
  const t = today();
  const d = (n) => addDays(t, n);

  // Riley Nguyen (3): hematocrit 55.2%, dose held.
  add(P[3], null, U.provider, "lab_review", {
    results_reviewed: `Drawn ${d(-12)} (trough): total testosterone 701 ng/dL; hematocrit 55.2%; hemoglobin 18.4 g/dL; PSA 1.1 ng/mL; estradiol 41 pg/mL.`,
    interpretation: "Hematocrit above 54% (up from 52.8% in the spring). Trough above target. Uses CPAP but reports poor fit for the last month.",
    actions: ["Hold therapy", "Phlebotomy referral (high hematocrit)", "Repeat lab"],
    action_details: "Hold testosterone. Therapeutic phlebotomy referral. CPAP mask refit. Recheck CBC in 4 weeks; restart at 120 mg weekly if hematocrit under 52%.",
    patient_notified: "Phone",
  }, d(-11), { at: "11:40" });

  // Harper Johansson (6): PSA rise, referred to urology.
  add(P[6], null, U.provider, "lab_review", {
    results_reviewed: `Drawn ${d(-15)} (trough): total testosterone 571 ng/dL; hematocrit 48.0%; PSA 3.7 ng/mL (1.6 a year ago).`,
    interpretation: "PSA rose 2.1 ng/mL in 12 months, above the 1.4 threshold. Repeat PSA one week later was 3.6.",
    actions: ["Hold therapy", "Urology referral (PSA rise or high PSA)"],
    action_details: "Hold testosterone pending urology evaluation. Referral faxed with the last three PSA results.",
    patient_notified: "Phone",
  }, d(-7), { at: "15:20" });
  add(P[6], null, U.nurse, "contact", {
    contact_who: "Other provider", contact_how: "Phone",
    summary: "Called the urology office to confirm the referral arrived. Appointment booked for the 28th. Patient told by phone and knows not to restart testosterone until after that visit.",
  }, d(-5), { at: "10:05" });

  // Elliot Martinez (7): stopped for fertility.
  add(P[7], null, U.provider, "discharge", {
    discharge_reason: "Fertility plans", discharge_status: "Stable",
    treatment_summary: "On testosterone cypionate 100 mg weekly for about 16 months with good symptom response. Trough levels 520–590 ng/dL, hematocrit under 48%.",
    stop_plan: "Switch to fertility-preserving therapy (hCG / SERM)",
    stop_instructions: "Last injection given today. Expect energy and libido to dip over 4 to 8 weeks. Call if mood changes are hard to manage. Clomiphene through the fertility clinic.",
    final_labs: `Drawn ${d(-60)}: total testosterone 590 ng/dL; hematocrit 47.4%; PSA 0.5 ng/mL.`,
    referral: "Fertility specialist",
  }, d(-35), { at: "16:30" });

  // Marcus Bell (10): visit for erectile symptoms and weight.
  add(P[10], null, U.provider, "visit", {
    session_start: "14:30", session_end: "15:00",
    focus: "Weight management",
    subjective: "Wants help with weight; down 6 lb since starting a walking routine. Snoring better on CPAP. Occasional ankle swelling at the end of the day.",
    bp_sys: "138", bp_dia: "88", heart_rate: "74", weight_lb: "251",
    objective: "BMI 35.0. Trace ankle edema. Trough testosterone 702 ng/dL, estradiol 58 pg/mL, hematocrit 50.1%.",
    diagnosis: "E66.9",
    assessment: "Obesity with sleep apnea on CPAP. Trough above target with high estradiol; likely contributing to edema.",
    plan: "Lower testosterone to 140 mg weekly with the next dispense. Diet referral. Recheck trough, estradiol and CBC in 8 weeks.",
  }, d(-20), { at: "15:25" });

  // Devon Brooks (4): today's consult, intake in progress.
  const consult = db.prepare("SELECT id FROM appointments WHERE patient_id = ? AND type = 'consult' AND substr(start_at, 1, 10) = ?").get(P[4], t);
  add(P[4], consult ? consult.id : null, U.provider, "trt_intake", {
    chief_complaint: "Low energy and low sex drive for a year; primary care found a borderline testosterone.",
    ...scores(4, 3, 6, 5, 6, 5),
    onset: "Slow onset over about a year after a job change. Sleeps 6 hours. Gained 15 lb.",
    prior_use: "None", fertility_plans: "Wants children in the future, not now",
    medical_history: "No chronic conditions. No family history of prostate cancer.",
    contraindications: ["None identified"],
    tt_1: "268", tt_1_date: d(-6), free_t: "48", lh: "3.1", fsh: "4.0", hematocrit: "44.0", psa: "0.5", estradiol: "19",
    diagnosis: "R68.82",
    assessment: "",
    start_trt: "defer",
    followup_labs: "6 weeks",
    plan_notes: "Repeat morning total testosterone this week. Discussed fertility: testosterone lowers sperm counts; options include enclomiphene if he wants to preserve fertility.",
  }, t, { draft: true });
};
