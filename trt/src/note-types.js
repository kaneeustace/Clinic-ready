"use strict";
/*
 * Note templates for ChartReady TRT (the 7 note types fixed in the build contract).
 *
 * Each type has one format and a list of fields. Field kinds:
 *   heading                 section title on the form and the read view
 *   textarea / text         free text
 *   number                  numeric value (stored as a string); `alert` names a lab whose trt_settings threshold adds a badge
 *   date                    YYYY-MM-DD
 *   choice                  dropdown (options.choice); `list` is an array or (db) => array; `other` adds a typed "Other"
 *   checks                  checkboxes, stored as an array of labels; `none` is an option that can't be combined with others
 *   check                   one checkbox, stored as "1" or ""
 *   scores                  the 0-10 symptom scores from trt.SYMPTOMS, stored as sx_<key>
 *   session                 optional visit start / end times (never required)
 *   lot                     an open, unexpired trt_lots row; stores lot_id and a label snapshot (lot)
 *   info                    read-only text on the form (not stored)
 *
 * `required: true` makes a field required to sign; `requiredWhen(c)` makes it required only when it applies.
 * A type's `validate(c, ctx)` adds cross-field sign rules. `prefill(db, patient, user)` fills a new note from the chart.
 * Values pulled from the chart are editable copies: the signed note keeps what the clinician saw and confirmed.
 */
const O = require("./options");
const trt = require("./routes/trt");
const { fmtDate } = require("./views");

/* ------------------------------------------------------------------ */
/* Lists                                                              */
/* ------------------------------------------------------------------ */
const DIAGNOSES = [
  { value: "E29.1", label: "E29.1 Testicular hypofunction (primary hypogonadism)" },
  { value: "E23.0", label: "E23.0 Hypopituitarism (secondary / hypogonadotropic hypogonadism)" },
  { value: "R68.82", label: "R68.82 Decreased libido" },
  { value: "N52.9", label: "N52.9 Male erectile dysfunction, unspecified" },
  { value: "E66.9", label: "E66.9 Obesity, unspecified" },
];
const FERTILITY = ["No plans for (more) children", "Wants children in the future, not now", "Trying to conceive now", "Undecided",
  "Not applicable (vasectomy or known infertility)"];
const PRIOR_USE = ["None", "Prior prescribed testosterone", "Currently on prescribed testosterone (transferring care)",
  "Non-prescribed testosterone or anabolic steroids", "hCG / clomiphene / enclomiphene only"];
const NONE_CONTRA = "None identified";
const CONTRAINDICATIONS = ["Prostate cancer (current or history)", "Breast cancer", "PSA over 4 ng/mL or a prostate nodule",
  "Hematocrit over 54%", "Untreated severe obstructive sleep apnea", "Uncontrolled heart failure",
  "Heart attack or stroke in the last 6 months", "Wants fertility now", NONE_CONTRA];
const TESTICULAR_EXAM = ["Normal size and consistency", "Small or soft testes", "Mass or nodule (refer)", "Not examined"];
const PROSTATE_EXAM = ["Not done", "Normal", "Enlarged, smooth", "Nodule or asymmetry (refer to urology)"];
const START_TRT = [{ value: "yes", label: "Yes, start testosterone therapy" }, { value: "no", label: "No" },
  { value: "defer", label: "Not yet: repeat labs or further workup" }];
const FOLLOWUP_LABS = ["6 weeks", "8 weeks", "10 weeks", "12 weeks"];
const ROUTES = ["Intramuscular (IM)", "Subcutaneous (SubQ)", "Topical", "Pellet implant", "Nasal", "Oral"];
const NONE_SE = "None reported";
// Labels match options.TRT_SIDE_EFFECTS so the TRT tab's visit-check form recognises them.
const VISIT_SIDE_EFFECTS = [NONE_SE, "Acne / oily skin", "Mood changes / irritability", "Breast tenderness / gynecomastia",
  "Injection site reaction", "Swelling / edema", "Sleep apnea symptoms / snoring"];
const DOSE_ACTIONS = [{ value: "continue", label: "Continue current dose" }, { value: "adjust", label: "Adjust dose" },
  { value: "hold", label: "Hold therapy" }, { value: "stop", label: "Stop therapy" }];
const LABS_TO_ORDER = ["Total testosterone", "Free testosterone", "CBC / hematocrit", "PSA", "Estradiol", "CMP", "Lipid panel", "A1c", "None this visit"];
const NEXT_VISIT = ["2 weeks", "4 weeks", "6 weeks", "8 weeks", "3 months", "6 months", "12 months"];
const VISIT_FOCUS = ["Erectile dysfunction", "Weight management", "Hair loss", "Fatigue / general men's health"];
const SITES = ["Left glute", "Right glute", "Left deltoid", "Right deltoid", "Left thigh", "Right thigh", "Abdomen"];
const TOLERANCE = [{ value: "well", label: "Tolerated well, no reaction" }, { value: "discomfort", label: "Mild discomfort only" },
  { value: "reaction", label: "Reaction (describe below)" }];
const LAB_ACTIONS = ["No change", "Dose change", "Hold therapy", "Repeat lab", "Phlebotomy referral (high hematocrit)",
  "Urology referral (PSA rise or high PSA)"];
const NOTIFIED_HOW = ["Phone", "Patient portal", "Text message", "In person", "Letter", "Not yet notified"];
const CONTACT_WHO = ["Patient", "Pharmacy", "Lab", "Other provider", "Family member (with patient consent)", "Insurance / payer"];
const CONTACT_HOW = ["Phone", "Patient portal", "Text message", "In person", "Fax", "Email", "Attempted, no answer", "Voicemail left"];
const DISCHARGE_REASONS = ["Goals met", "Patient choice", "Side effects", "Contraindication developed", "Fertility plans", "Moved away",
  "Transferred care", "Lost to follow-up"];
const DISCHARGE_STATUS = ["Improved", "Stable", "Unchanged", "Worse", "Unknown (lost to follow-up)"];
const STOP_PLANS = ["Stop now, no taper", "Taper dose before stopping", "Switch to fertility-preserving therapy (hCG / SERM)",
  "Already stopped", "Continue until care transfers"];

/* ------------------------------------------------------------------ */
/* Field helpers                                                      */
/* ------------------------------------------------------------------ */
const head = (key, label, hint = "") => ({ kind: "heading", key, label, hint });
const ta = (key, label, opts = {}) => ({ kind: "textarea", key, label, ...opts });
const tx = (key, label, opts = {}) => ({ kind: "text", key, label, ...opts });
const num = (key, label, opts = {}) => ({ kind: "number", key, label, min: 0, max: 100000, ...opts });
const dt = (key, label, opts = {}) => ({ kind: "date", key, label, ...opts });
const ch = (key, label, list, opts = {}) => ({ kind: "choice", key, label, list, ...opts });
const checks = (key, label, options, opts = {}) => ({ kind: "checks", key, label, options, ...opts });
const check = (key, label, opts = {}) => ({ kind: "check", key, label, ...opts });
const SCORES = { kind: "scores", key: "scores", label: "Symptom scores (0 = worst, 10 = best)" };
const SESSION = { kind: "session", key: "session", label: "Visit time" };
const medList = trt.MEDICATIONS.map((m) => ({ value: m.value, label: m.label }));
const VITALS = [num("bp_sys", "BP systolic", { max: 260, int: true, unit: "mmHg" }), num("bp_dia", "BP diastolic", { max: 160, int: true, unit: "mmHg" }),
  num("heart_rate", "Heart rate", { max: 250, int: true, unit: "bpm" }), num("weight_lb", "Weight", { max: 900, unit: "lb" })];
const starting = (c) => c.start_trt === "yes";

/** Staff who can give a dose (for "Given by"). */
const staffList = (db) => (db ? db.prepare("SELECT name, credentials FROM users WHERE active = 1 AND role IN ('admin','clinician') ORDER BY name").all()
  .map((u) => `${u.name}${u.credentials ? `, ${u.credentials}` : ""}`) : []);

/* ------------------------------------------------------------------ */
/* Types                                                              */
/* ------------------------------------------------------------------ */
const TYPES = {
  trt_intake: {
    label: "TRT intake",
    format: "intake",
    fields: [
      head("h_history", "History"),
      ta("chief_complaint", "Chief complaint", { required: true, rows: 2 }),
      SCORES,
      ta("onset", "Onset and duration of symptoms", { required: true, rows: 3 }),
      ch("prior_use", "Prior testosterone or anabolic use", PRIOR_USE, { other: true, required: true }),
      ta("prior_use_details", "Prior use details", { rows: 2, hint: "Products, doses, dates, who prescribed, why it stopped." }),
      ch("fertility_plans", "Fertility plans", FERTILITY, { other: true, required: true }),
      ta("medical_history", "Medical, surgical and family history", { rows: 3 }),
      ta("meds_allergies", "Medications and allergies", { rows: 3, hint: "Copied from the chart. Edit to match what the patient reports." }),
      checks("contraindications", "Contraindication screen", CONTRAINDICATIONS, { none: NONE_CONTRA, required: true,
        hint: `Tick each that applies, or "${NONE_CONTRA}".` }),
      head("h_labs", "Baseline labs", "Latest values from the TRT tab are filled in. Two morning total testosterone measurements are needed to confirm the diagnosis."),
      num("tt_1", "Total testosterone #1", { max: 5000, unit: "ng/dL" }), dt("tt_1_date", "Drawn on (#1)"),
      num("tt_2", "Total testosterone #2", { max: 5000, unit: "ng/dL" }), dt("tt_2_date", "Drawn on (#2)"),
      num("free_t", "Free testosterone", { max: 1000, unit: "pg/mL" }),
      num("lh", "LH", { max: 200, unit: "mIU/mL" }), num("fsh", "FSH", { max: 200, unit: "mIU/mL" }),
      num("hematocrit", "Hematocrit", { max: 80, unit: "%", alert: "hematocrit" }),
      num("psa", "PSA", { max: 200, unit: "ng/mL", alert: "psa" }),
      num("estradiol", "Estradiol", { max: 1000, unit: "pg/mL" }),
      tx("lipids", "Lipids", { hint: "e.g. TC 190, LDL 110, HDL 45, TG 150" }),
      num("a1c", "A1c", { max: 20, unit: "%" }),
      head("h_exam", "Exam"),
      ...VITALS,
      num("bmi", "BMI", { max: 100, unit: "kg/m²" }),
      ch("testicular_exam", "Testicular exam", TESTICULAR_EXAM, { other: true }),
      ch("prostate_exam", "Prostate / DRE", PROSTATE_EXAM, { other: true }),
      ta("exam_notes", "Other exam findings", { rows: 2 }),
      head("h_assessment", "Assessment"),
      ch("diagnosis", "Diagnosis", DIAGNOSES, { other: true, required: true }),
      ta("assessment", "Assessment", { required: true, rows: 3 }),
      head("h_plan", "Plan"),
      ch("start_trt", "Start testosterone therapy?", START_TRT, { required: true }),
      ch("medication", "Medication", medList, { requiredWhen: starting }),
      num("dose_mg", "Dose", { max: 5000, unit: "mg", requiredWhen: starting }),
      ch("frequency", "Frequency", O.TRT_FREQ_DAYS, { requiredWhen: starting }),
      ch("route", "Route", ROUTES, { requiredWhen: starting }),
      ch("followup_labs", "Follow-up labs", FOLLOWUP_LABS, { other: true, required: true, hint: "Usually 6–12 weeks after starting." }),
      ta("plan_notes", "Other plan details", { rows: 2 }),
      check("consent", "Risks, benefits and alternatives discussed (including fertility, erythrocytosis, monitoring and controlled-substance rules); patient consents to therapy",
        { requiredWhen: starting }),
      ta("contra_rationale", "Why therapy is starting despite a contraindication", { rows: 2,
        requiredWhen: (c) => starting(c) && contraFound(c) }),
    ],
    validate(c) {
      const e = {};
      if (starting(c) && c.consent !== "1") e.consent = "Consent discussion must be documented before starting therapy.";
      return e;
    },
    prefill(db, patient) {
      const labs = trt.labsFor(db, patient.id);
      const v = { meds_allergies: medsAllergies(db, patient.id) };
      const tts = labs.filter((l) => l.total_t != null).slice(0, 2);
      if (tts[0]) Object.assign(v, { tt_1: n(tts[0].total_t), tt_1_date: tts[0].drawn_on });
      if (tts[1]) Object.assign(v, { tt_2: n(tts[1].total_t), tt_2_date: tts[1].drawn_on });
      for (const k of ["free_t", "lh", "fsh", "hematocrit", "psa", "estradiol"]) {
        const row = labs.find((l) => l[k] != null);
        if (row) v[k] = n(row[k]);
      }
      return v;
    },
  },

  trt_visit: {
    label: "TRT visit",
    format: "soap",
    fields: [
      SESSION,
      head("h_s", "Subjective"),
      SCORES,
      ta("interval_history", "Interval history", { required: true, rows: 3, hint: "Symptoms since the last visit, adherence, missed doses." }),
      checks("side_effects", "Side effects", VISIT_SIDE_EFFECTS, { none: NONE_SE, required: true }),
      tx("side_effects_notes", "Side effect details"),
      head("h_o", "Objective", "Latest labs from the TRT tab are filled in. Badges use the clinic's TRT alert settings."),
      ...VITALS,
      num("total_t", "Total testosterone", { max: 5000, unit: "ng/dL", alert: "total_t" }),
      num("hematocrit", "Hematocrit", { max: 80, unit: "%", alert: "hematocrit" }),
      num("psa", "PSA", { max: 200, unit: "ng/mL", alert: "psa" }),
      num("estradiol", "Estradiol", { max: 1000, unit: "pg/mL" }),
      tx("lab_dates", "Lab dates"),
      ta("objective", "Exam", { rows: 2 }),
      head("h_a", "Assessment"),
      ch("diagnosis", "Diagnosis", DIAGNOSES, { other: true }),
      ta("assessment", "Assessment", { required: true, rows: 3 }),
      head("h_p", "Plan"),
      ch("dose_action", "Dose decision", DOSE_ACTIONS, { required: true }),
      num("new_dose_mg", "New dose", { max: 5000, unit: "mg", requiredWhen: (c) => c.dose_action === "adjust" }),
      ch("new_frequency", "New frequency", O.TRT_FREQ_DAYS, { requiredWhen: (c) => c.dose_action === "adjust" }),
      ta("dose_reason", "Reason for the dose decision", { rows: 2, requiredWhen: (c) => ["adjust", "hold", "stop"].includes(c.dose_action) }),
      checks("labs_ordered", "Labs to order", LABS_TO_ORDER, { none: "None this visit" }),
      ch("next_visit", "Next visit", NEXT_VISIT, { other: true, required: true }),
      ta("plan", "Other plan details", { rows: 2 }),
    ],
    prefill(db, patient) {
      const labs = trt.labsFor(db, patient.id);
      const v = {};
      const dates = [];
      for (const [k, label] of [["total_t", "Total T"], ["hematocrit", "Hct"], ["psa", "PSA"], ["estradiol", "E2"]]) {
        const row = labs.find((l) => l[k] != null);
        if (row) { v[k] = n(row[k]); dates.push(`${label} ${fmtDate(row.drawn_on)}`); }
      }
      if (dates.length) v.lab_dates = dates.join(" · ");
      return v;
    },
  },

  visit: {
    label: "Visit note",
    format: "soap",
    fields: [
      SESSION,
      ch("focus", "Visit focus", VISIT_FOCUS, { other: true }),
      ta("subjective", "Subjective", { required: true, hint: "Patient's report in their words." }),
      ...VITALS,
      ta("objective", "Objective", { required: true, hint: "Exam, measures, results." }),
      ch("diagnosis", "Diagnosis", DIAGNOSES, { other: true }),
      ta("assessment", "Assessment", { required: true }),
      ta("plan", "Plan", { required: true }),
    ],
  },

  injection: {
    label: "Injection note",
    format: "narrative",
    fields: [
      { kind: "info", key: "dose_link", label: "Record the dose in the TRT tab's dose log as well, so the stock ledger and next-dose date stay correct.",
        link: (p) => `/ehr/patients/${p.id}/trt#doses`, linkText: "Open the dose log" },
      ch("medication", "Medication", medList, { required: true }),
      { kind: "lot", key: "lot_id", label: "Lot" },
      num("dose_mg", "Dose", { max: 5000, unit: "mg", required: true }),
      ch("route", "Route", ROUTES, { required: true }),
      ch("site", "Injection site", SITES, { required: true, other: true }),
      ch("given_by", "Given by", staffList, { required: true, other: true }),
      ch("tolerance", "Patient tolerance", TOLERANCE, { required: true }),
      ta("reaction", "Reaction details", { rows: 2, requiredWhen: (c) => c.tolerance === "reaction" }),
      dt("next_due", "Next dose due"),
      ta("notes", "Notes", { rows: 2 }),
    ],
    validate(c) {
      return Number(c.dose_mg) > 0 || !c.dose_mg ? {} : { dose_mg: "Dose must be more than 0 mg." };
    },
    prefill(db, patient, user) {
      const v = { given_by: user ? `${user.name}${user.credentials ? `, ${user.credentials}` : ""}` : "" };
      const prog = trt.program(db, patient.id);
      if (prog) {
        if (trt.MEDICATIONS.some((m) => m.value === prog.medication)) v.medication = prog.medication;
        if (prog.dose_mg != null) v.dose_mg = n(prog.dose_mg);
        const med = trt.MEDICATIONS.find((m) => m.value === prog.medication);
        if (med && med.route === "im") v.route = "Intramuscular (IM)";
        else if (med && med.route === "subq") v.route = "Subcutaneous (SubQ)";
      }
      return v;
    },
  },

  lab_review: {
    label: "Lab review",
    format: "narrative",
    fields: [
      ta("results_reviewed", "Results reviewed", { required: true, rows: 4, hint: "Filled in from the TRT tab's latest draw. Edit as needed." }),
      ta("interpretation", "Interpretation", { required: true, rows: 3 }),
      checks("actions", "Action", LAB_ACTIONS, { none: "No change", required: true, other: true }),
      ta("action_details", "Action details", { rows: 2 }),
      ch("patient_notified", "Patient notified", NOTIFIED_HOW, { required: true, other: true }),
    ],
    prefill(db, patient) {
      const labs = trt.labsFor(db, patient.id);
      if (!labs.length) return {};
      const l = labs[0];
      const parts = trt.LABS.filter((x) => l[x.key] != null).map((x) => `${x.label} ${n(l[x.key])} ${x.unit}`);
      return { results_reviewed: `Drawn ${fmtDate(l.drawn_on)}${l.timing ? ` (${l.timing})` : ""}: ${parts.join("; ") || "no values entered"}` };
    },
  },

  contact: {
    label: "Contact note",
    format: "narrative",
    fields: [
      ch("contact_who", "Contact with", CONTACT_WHO, { required: true, other: true }),
      ch("contact_how", "Method", CONTACT_HOW, { required: true }),
      ta("summary", "Summary", { required: true, rows: 4 }),
    ],
  },

  discharge: {
    label: "Stop therapy / discharge",
    format: "narrative",
    fields: [
      ch("discharge_reason", "Reason", DISCHARGE_REASONS, { required: true, other: true, noClone: true }),
      ch("discharge_status", "Status at discharge", DISCHARGE_STATUS, { required: true, other: true, noClone: true }),
      ta("treatment_summary", "Summary of therapy", { rows: 3 }),
      ch("stop_plan", "Taper / stop plan", STOP_PLANS, { required: true, other: true }),
      ta("stop_instructions", "Stop instructions given to the patient", { required: true, rows: 3,
        hint: "What to expect as levels fall, symptoms to report, what to do with remaining medication." }),
      ta("final_labs", "Final labs", { rows: 2 }),
      tx("referral", "Referral / follow-up with", { hint: "e.g. primary care, urology, fertility specialist" }),
    ],
    prefill(db, patient) {
      const labs = trt.labsFor(db, patient.id);
      return labs.length ? { final_labs: TYPES.lab_review.prefill(db, patient).results_reviewed } : {};
    },
  },
};
const TYPE_KEYS = Object.keys(TYPES);

/* ------------------------------------------------------------------ */
/* Helpers                                                            */
/* ------------------------------------------------------------------ */
function n(x) { return x == null ? "" : String(Math.round(Number(x) * 100) / 100); }
function contraFound(c) { return Array.isArray(c.contraindications) && c.contraindications.some((x) => x !== NONE_CONTRA); }

function medsAllergies(db, pid) {
  const meds = db.prepare("SELECT name, dose, frequency FROM medications WHERE patient_id = ? AND active = 1 ORDER BY name COLLATE NOCASE").all(pid);
  const all = db.prepare("SELECT substance, reaction FROM allergies WHERE patient_id = ? AND active = 1 ORDER BY substance").all(pid);
  return [`Medications: ${meds.length ? meds.map((m) => [m.name, m.dose, m.frequency].filter(Boolean).join(" ")).join("; ") : "none on file"}`,
    `Allergies: ${all.length ? all.map((a) => `${a.substance}${a.reaction ? ` (${a.reaction})` : ""}`).join("; ") : "no known allergies on file"}`].join("\n");
}

const formatsFor = (type) => [TYPES[type].format];
const fieldsFor = (type) => (TYPES[type] ? TYPES[type].fields : []);
const listOf = (f, db) => (typeof f.list === "function" ? f.list(db) : f.list);
const isRequired = (f, c) => !!f.required || (typeof f.requiredWhen === "function" && !!f.requiredWhen(c));

/** Alert badge for a lab value against the clinic's TRT settings: { tone, text } or null. */
function labAlert(key, raw, s) {
  const v = Number(raw);
  if (raw === "" || raw == null || !Number.isFinite(v) || !s) return null;
  if (key === "hematocrit" && v > s.hct_max) return { tone: "bad", text: `Above ${s.hct_max}%` };
  if (key === "psa" && v > s.psa_max) return { tone: "bad", text: `Above ${s.psa_max} ng/mL` };
  if (key === "total_t" && v < s.t_low) return { tone: "warn", text: `Below ${s.t_low}–${s.t_high} target` };
  if (key === "total_t" && v > s.t_high) return { tone: "warn", text: `Above ${s.t_low}–${s.t_high} target` };
  return null;
}

/** Display text for one field's stored value ("" when blank). */
function displayValue(f, c) {
  const v = c[f.key];
  switch (f.kind) {
    case "textarea": case "text": case "date": return f.kind === "date" ? (v ? fmtDate(v) : "") : String(v ?? "").trim();
    case "number": return v === "" || v == null ? "" : `${v}${f.unit ? ` ${f.unit}` : ""}`;
    case "choice": return v ? String(O.labelFor(listOf(f) || [], v)) : "";
    case "checks": return [...(Array.isArray(v) ? v : v ? [String(v)] : []), ...(c[`${f.key}_other`] ? [c[`${f.key}_other`]] : [])].join(", ");
    case "check": return v === "1" ? "Yes" : "";
    case "lot": return String(c.lot || "");
    case "scores": return trt.SYMPTOMS.filter((s) => c[`sx_${s.key}`] !== undefined && c[`sx_${s.key}`] !== "")
      .map((s) => `${s.label} ${c[`sx_${s.key}`]}/10`).join(", ");
    case "session": return c.session_start || c.session_end ? `${c.session_start || "?"} to ${c.session_end || "?"}` : "";
    default: return "";
  }
}

/** Content keys a type's template writes (including the companion keys of scores, session, lot and Other boxes). */
function knownKeys(type) {
  const keys = new Set(["late_entry", "late_entry_reason", "late_entry_hours", "late_entry_at"]);
  for (const f of fieldsFor(type)) {
    keys.add(f.key);
    if (f.kind === "checks") keys.add(`${f.key}_other`);
    if (f.kind === "session") { keys.add("session_start"); keys.add("session_end"); }
    if (f.kind === "lot") keys.add("lot");
    if (f.kind === "scores") for (const s of trt.SYMPTOMS) keys.add(`sx_${s.key}`);
  }
  return keys;
}

/** Text saved under keys the current template no longer has (older template versions), so nothing recorded is hidden. */
function extraEntries(type, c) {
  const known = knownKeys(type);
  return Object.entries(c || {}).filter(([k, v]) => !known.has(k) && typeof v === "string" && v.trim())
    .map(([k, v]) => ({ key: k, label: k.charAt(0).toUpperCase() + k.slice(1).replace(/_/g, " "), value: v.trim() }));
}

/** A note's content as [{ label, value }] for record copies, the portal and FHIR. Blank fields are left out. */
function noteSections(note) {
  let c = {};
  try { c = JSON.parse(note.content || "{}") || {}; } catch { c = {}; }
  const t = TYPES[note.type];
  if (!t) return Object.entries(c).filter(([, v]) => v !== "" && v != null).map(([k, v]) => ({ label: k.replace(/_/g, " "), value: String(v) }));
  const out = [];
  for (const f of t.fields) {
    if (["heading", "info"].includes(f.kind)) continue;
    const value = displayValue(f, c);
    if (value) out.push({ label: f.label, value });
  }
  for (const e of extraEntries(note.type, c)) out.push({ label: e.label, value: e.value });
  return out;
}

/** trt_visits row values from a signed TRT visit note, or null when it records no vitals, scores or side effects. */
function visitRow(c) {
  const int = (x) => (x === "" || x == null || !Number.isFinite(Number(x)) ? null : Math.round(Number(x)));
  const row = { bp_sys: int(c.bp_sys), bp_dia: int(c.bp_dia), heart_rate: int(c.heart_rate),
    weight_lb: c.weight_lb === "" || c.weight_lb == null || !Number.isFinite(Number(c.weight_lb)) ? null : Number(c.weight_lb) };
  for (const s of trt.SYMPTOMS) row[s.key] = int(c[`sx_${s.key}`]);
  const picks = Array.isArray(c.side_effects) ? c.side_effects : [];
  const se = [picks.join("; "), String(c.side_effects_notes || "").trim()].filter(Boolean).join(" — ").slice(0, 1000);
  row.side_effects = se || null;
  return Object.values(row).some((x) => x != null) ? row : null;
}

module.exports = {
  TYPES, TYPE_KEYS, formatsFor, fieldsFor, listOf, isRequired, labAlert, displayValue, noteSections, visitRow, knownKeys, extraEntries,
  DIAGNOSES, CONTRAINDICATIONS, NONE_CONTRA, VISIT_SIDE_EFFECTS, DOSE_ACTIONS, SITES, TOLERANCE, LAB_ACTIONS, CONTACT_WHO, CONTACT_HOW,
  DISCHARGE_REASONS, DISCHARGE_STATUS, STOP_PLANS, ROUTES,
};
