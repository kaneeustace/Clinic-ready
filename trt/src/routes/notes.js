"use strict";
/*
 * Clinical documentation: progress (DAP/SOAP), intake, psychiatry, psychotherapy (private),
 * contact and discharge notes. Drafts are editable by their author only; signing requires
 * re-entering the password and makes the note immutable (addenda are append-only).
 */
const express = require("express");
const { requirePerm, verifyPassword } = require("../auth");
const { can } = require("../permissions");
const { audit } = require("../audit");
const { tx } = require("../db");
const { reviewNote } = require("../ai-review");
const supervision = require("../supervision");
const { countdown } = require("../countdown");
// Step 0 stub: AHCCCS removed (WP-B deletes the callers).
const isAhcccs = () => false;
const O = require("../options");
const { getList } = require("../lists");
const {
  html, raw, page, chartPage, notFound, csrfField, select, badge, getPatient, patientName,
  today, nowLocal, fmtDate, fmtTime, fmtTimestamp, humanize, TZ,
} = require("../views");

const router = express.Router();

/* ------------------------------------------------------------------ */
/* Templates                                                          */
/* ------------------------------------------------------------------ */
const RISK_LEVELS = ["none", "low", "moderate", "high"];
const INTERVENTIONS = ["CBT", "DBT skills", "Motivational interviewing", "Psychoeducation", "EMDR", "Supportive",
  "Mindfulness", "Family systems", "Safety planning"];
const MSE = [
  ["appearance", "Appearance"], ["behavior", "Behavior"], ["speech", "Speech"], ["mood", "Mood"], ["affect", "Affect"],
  ["thought_process", "Thought process"], ["thought_content", "Thought content"], ["perception", "Perception"],
  ["cognition", "Cognition"], ["insight", "Insight"], ["judgment", "Judgment"],
];
const MAX_TEXT = 20000;
/** A group of checkboxes stored as an array of chosen option labels (+ optional "other" text). */
const checks = (key, label, options, { other = false, hint = "", required = false } = {}) => ({ kind: "checks", key, label, options, other, hint, required });

// Supportive housing (HUD terminology; verify against your Continuum of Care's requirements)
const HOUSING_STATUS = [
  { value: "", label: "Select…" },
  { value: "unsheltered", label: "Literally homeless: unsheltered (street, vehicle, place not meant for habitation)" },
  { value: "emergency_shelter", label: "Literally homeless: emergency shelter or safe haven" },
  { value: "transitional", label: "Transitional housing" },
  { value: "institution", label: "Institution (hospital, jail, treatment facility), 90 days or less" },
  { value: "fleeing_dv", label: "Fleeing or attempting to flee domestic violence" },
  { value: "imminent_risk", label: "Imminent risk of losing housing (within 14 days)" },
  { value: "doubled_up", label: "Staying with family or friends (doubled up / couch surfing)" },
  { value: "unstable_rental", label: "Renting, at risk (behind on rent, eviction notice)" },
  { value: "stable", label: "Stably housed" },
];
const CHRONIC = [
  { value: "", label: "Select…" },
  { value: "yes_continuous", label: "Yes: homeless continuously for 12+ months" },
  { value: "yes_episodes", label: "Yes: 4+ episodes in the last 3 years totaling 12+ months" },
  { value: "no", label: "No / does not meet the time requirement" },
  { value: "unknown", label: "Unknown, needs verification" },
];
const HOUSING_INCOME = ["Employment", "SSI", "SSDI", "TANF", "Unemployment", "VA benefits", "Child support", "Pension / retirement", "No income"];
const HOUSING_BENEFITS = ["Medicaid", "Medicare", "SNAP", "WIC", "Housing Choice Voucher (Section 8)", "VA health care"];
const HOUSING_DOCS = ["Photo ID", "Social Security card", "Birth certificate", "Income verification", "Disability verification (licensed professional)",
  "Homelessness verification (third party / HMIS)", "Release of information for the Continuum of Care"];
const HOUSING_BARRIERS = ["Prior eviction(s)", "Criminal history", "Poor or no credit / rental history", "Unpaid utility debt", "No income",
  "Active substance use", "Untreated mental health symptoms", "Physical disability / accessibility needs", "Pets / service animal",
  "Large household", "Sex offender registry", "Undocumented status"];
const TENANCY_SUPPORTS = ["Budgeting and paying rent", "Landlord relationships and lease compliance", "Housekeeping and unit upkeep",
  "Medication management", "Connecting to health care", "Substance use treatment", "Mental health treatment", "Benefits enrollment",
  "Employment / education", "Transportation", "Community integration", "Crisis and eviction prevention"];
const HOUSING_REFERRALS = ["Coordinated Entry (CoC) assessment", "Permanent supportive housing (PSH)", "Rapid re-housing", "Housing Choice Voucher waitlist",
  "Emergency shelter", "Transitional housing", "Recovery housing", "Landlord / tenant legal aid", "Rental or utility assistance", "SOAR (SSI/SSDI application help)"];


const ta = (key, label, required = false, hint = "") => ({ kind: "textarea", key, label, required, hint });
const tx1 = (key, label, required = false, hint = "") => ({ kind: "text", key, label, required, hint });
const SESSION = { kind: "session", key: "session" };
const INTERV = { kind: "interventions", key: "interventions" };
const RISK = { kind: "risk", key: "risk" };
const MSE_F = { kind: "mse", key: "mse" };
/** Optional MSE on progress notes: never required to sign, hidden on the read view when blank. */
const MSE_OPT = { ...MSE_F, optional: true };
const sel = (key, label, options, required = false, hint = "") => ({ kind: "select", key, label, options, required, hint });
const dt = (key, label, required = false, hint = "") => ({ kind: "date", key, label, required, hint });
/**
 * A 0-4 risk rating plus narrative (used for ASAM dimensions). `labels` maps ASAM edition -> label;
 * `driver` adds a "dimensional driver of level of care" checkbox.
 */
const rated = (key, labels, { driver = false, hint = "" } = {}) =>
  ({ kind: "rated", key, labels, label: labels["3"], required: true, driver, hint });
const ASAM_RATINGS = [
  { value: "", label: "Select…" }, { value: "0", label: "0: No risk / stable" }, { value: "1", label: "1: Mild" },
  { value: "2", label: "2: Moderate" }, { value: "3", label: "3: Significant" }, { value: "4", label: "4: Severe / imminent" },
];
const ASAM_EDITIONS = [{ value: "4", label: "4th edition (2023)" }, { value: "3", label: "3rd edition (2013)" }];
/** Notes saved before the edition field existed were written against the 3rd edition. */
const asamEdition = (c) => (c && c.asam_edition === "4" ? "4" : "3");
/**
 * Level-of-care options. `editions` limits where a level is selectable. Names are generic; verify them
 * against the licensed ASAM Criteria text. "2.5_php" keeps the 3rd-edition partial hospitalization level
 * distinct from the 4th-edition 2.5 (high-intensity outpatient).
 */
const ASAM_LEVEL_OPTIONS = [
  { value: "0.5", label: "0.5 Early intervention", editions: ["3", "4"] },
  { value: "1.0", label: "1.0 Long-term remission monitoring", editions: ["4"] },
  { value: "1", label: "1 Outpatient services (3rd edition)", editions: ["3"] },
  { value: "1.5", label: "1.5 Outpatient therapy", editions: ["4"] },
  { value: "1.7", label: "1.7 Medically managed outpatient", editions: ["4"] },
  { value: "2.1", label: "2.1 Intensive outpatient (IOP)", editions: ["3", "4"] },
  { value: "2.5", label: "2.5 High-intensity outpatient", editions: ["4"] },
  { value: "2.5_php", label: "2.5 Partial hospitalization (3rd edition)", editions: ["3"] },
  { value: "2.7", label: "2.7 Medically managed intensive outpatient", editions: ["4"] },
  { value: "3.1", label: "3.1 Clinically managed low-intensity residential", editions: ["3", "4"] },
  { value: "3.3", label: "3.3 Clinically managed population-specific high-intensity residential (3rd edition)", editions: ["3"] },
  { value: "3.5", label: "3.5 Clinically managed high-intensity residential", editions: ["3", "4"] },
  { value: "3.7", label: "3.7 Medically managed residential", editions: ["3", "4"] },
  { value: "4", label: "4 Medically managed intensive inpatient", editions: ["3", "4"] },
];
const ASAM_LEVEL_HINT = "Level names are generic; verify them against your licensed copy of The ASAM Criteria.";
/** Edition-aware level-of-care select. */
const level = (key, label, required = false, hint = "") => ({ kind: "asam_level", key, label, required, hint });
/** Fields from earlier template versions: never on the form, shown on the read view when a note has them. */
const legacy = (key, label, options = null) => ({ kind: "legacy", key, label, options });
/** 3rd-edition-era single "recommended level" (notes written before indicated/adjusted levels). */
const LEGACY_ASAM_LEVELS = [
  { value: "0.5", label: "0.5 Early intervention" },
  { value: "1", label: "1 Outpatient services" },
  { value: "2.1", label: "2.1 Intensive outpatient (IOP)" },
  { value: "2.5", label: "2.5 Partial hospitalization (PHP)" },
  { value: "3.1", label: "3.1 Clinically managed low-intensity residential" },
  { value: "3.3", label: "3.3 Clinically managed population-specific high-intensity residential" },
  { value: "3.5", label: "3.5 Clinically managed high-intensity residential" },
  { value: "3.7", label: "3.7 Medically monitored intensive inpatient" },
  { value: "4", label: "4 Medically managed intensive inpatient" },
];
const ROI_DIRECTIONS = [
  { value: "", label: "Select…" }, { value: "release_to", label: "Release information TO this recipient" },
  { value: "obtain_from", label: "Obtain information FROM this source" }, { value: "exchange", label: "Exchange information both ways" },
];
const YES_NO = [{ value: "", label: "Select…" }, { value: "yes", label: "Yes" }, { value: "no", label: "No" }];
const CONSENT_METHODS = [
  { value: "", label: "Select…" }, { value: "signed_paper", label: "Signed paper form (scanned / on file)" },
  { value: "signed_electronic", label: "Signed electronically" }, { value: "guardian", label: "Signed by parent / legal guardian" },
];

/* ------------------------------------------------------------------ */
/* AHCCCS (Arizona Medicaid) encounter and assessment fields          */
/* (docs/ahcccs-spec.md §A/§B). Shown for every client as good        */
/* practice; `ahcccs: true` makes a field required to sign only for   */
/* AHCCCS members (payers.isAhcccs), optionally only `when(content)`. */
/* ------------------------------------------------------------------ */
const ah = (f, extra = {}) => ({ ...f, ahcccs: true, enc: true, ...extra });
const heading = (key, label, hint = "") => ({ kind: "heading", key, label, hint });
const SERVICE_TYPES = [
  { value: "", label: "Select…" }, { value: "individual", label: "Individual" },
  { value: "family_present", label: "Family (member present)" }, { value: "family_absent", label: "Family (member absent)" },
  { value: "group", label: "Group" },
];
const DX_STATUS = [{ value: "", label: "Select…" }, { value: "new", label: "New" }, { value: "continuing", label: "Continuing from current assessment" }];
const POS_OPTIONS = [
  { value: "", label: "Select…" }, { value: "11", label: "11 Office" }, { value: "12", label: "12 Home" },
  { value: "03", label: "03 School" }, { value: "99", label: "99 Other (describe)" },
];
const TELE_MODALITIES = [
  { value: "", label: "Select…" }, { value: "in_person", label: "None (in person)" },
  { value: "audio_video", label: "Telehealth: audio-video (GT)" }, { value: "audio_only", label: "Telehealth: audio-only (FQ)" },
];
const INTERPRETER = [
  { value: "", label: "Select…" }, { value: "not_needed", label: "Not needed" },
  { value: "offered_declined", label: "Offered and declined" }, { value: "provided", label: "Provided" },
];
const SMI_SA = [
  { value: "", label: "Select…" }, { value: "not_smi", label: "Not applicable (not SMI-designated)" },
  { value: "no", label: "SMI: no special-assistance need" }, { value: "yes", label: "SMI: needs special assistance" },
];
const LOC_TOOLS = [
  { value: "", label: "Select…" }, { value: "calocus", label: "CALOCUS (ages 6–17)" },
  { value: "asam", label: "ASAM (adult with substance use disorder; see the ASAM note)" }, { value: "none", label: "Not applicable" },
];
const isTele = (c) => c.telehealth_modality === "audio_video" || c.telehealth_modality === "audio_only";

/** Visit start/stop times: shown, never required to sign. */
const SESSION_OPT = { kind: "session", key: "session", ahcccs: true };
// Note types (contract, docs/build-contract.md). WP-B builds the full TRT templates (note-types.js).
const TYPES = {
  trt_visit: {
    label: "TRT visit",
    formats: {
      soap: [SESSION_OPT, ta("interval_history", "Interval history", true, "Symptoms since the last visit, adherence, missed doses."),
        ta("side_effects", "Side effects"),
        ta("objective", "Objective", false, "Vitals, injection given today, exam."),
        ta("labs_reviewed", "Labs reviewed"),
        ta("assessment", "Assessment", true),
        ta("plan_medications", "Plan: dose decision", true), ta("plan_labs", "Plan: labs ordered"),
        ta("plan_followup", "Plan: follow-up", true)],
    },
  },
  trt_intake: {
    label: "TRT intake",
    formats: {
      intake: [ta("chief_complaint", "Chief complaint", true), ta("hpi", "Symptoms and history of present illness", true),
        ta("prior_testosterone", "Prior testosterone or anabolic use"), ta("fertility_plans", "Fertility plans"),
        ta("medical_history", "Medical, surgical and family history"), ta("substance_use", "Alcohol and tobacco"),
        ta("exam", "Exam"), ta("diagnostic_impression", "Diagnostic impression", true),
        ta("plan", "Plan", true)],
    },
  },
  visit: {
    label: "Visit note",
    formats: {
      soap: [SESSION_OPT, ta("subjective", "Subjective", true, "Patient's report in their words."),
        ta("objective", "Objective", true, "Vitals, exam, measures."),
        ta("assessment", "Assessment", true), ta("plan", "Plan", true)],
    },
  },
  injection: {
    label: "Injection note",
    formats: { narrative: [ta("narrative", "Narrative", true, "Medication, dose, lot, site, patient tolerance.")] },
  },
  lab_review: {
    label: "Lab review",
    formats: { narrative: [ta("narrative", "Narrative", true, "Labs reviewed, interpretation, plan."), tx1("patient_notified", "Patient notified")] },
  },
  contact: {
    label: "Contact note",
    formats: {
      // Two dropdowns (contact_who / contact_how); the combined text is stored in contact_with for records and printing.
      narrative: [{ ...tx1("contact_with", "Contact with / method", true, "Who the contact was with, and how."), ui: "contact" },
        ta("narrative", "Narrative", true)],
    },
  },
  discharge: {
    label: "Stop therapy / discharge",
    formats: {
      narrative: [{ ...ta("discharge_reason", "Reason for discharge", true), ui: "choice", list: O.DISCHARGE_REASONS, other: true, noClone: true },
        ta("treatment_summary", "Summary of treatment", true),
        { ...ta("discharge_status", "Status at discharge", true), ui: "choice", list: O.DISCHARGE_STATUS, other: true, noClone: true }, ta("recommendations", "Recommendations / follow-up", true)],
    },
  },
};
const TYPE_KEYS = Object.keys(TYPES);

function formatsFor(type) { return Object.keys(TYPES[type].formats); }
function fieldsFor(type, format) {
  const t = TYPES[type];
  return t.formats[format] || t.formats[formatsFor(type)[0]];
}
/** Option list for a `ui: "choice"` field: static `list`, or the clinic list named by `listFrom` (needs db). */
function choiceList(f, db) {
  if (!f.listFrom) return f.list;
  return db ? getList(db, f.listFrom) : [];
}
/** Select options plus a "(saved earlier)" entry for a stored value that is no longer an option. */
function withSaved(options, cur) {
  const v = cur == null ? "" : String(cur);
  return v && !options.some((o) => o.value === v) ? [...options, { value: v, label: `${v} (saved earlier)` }] : options;
}
const typeLabel = (n) => (TYPES[n.type] ? TYPES[n.type].label : humanize(n.type)) +
  "";

/* ------------------------------------------------------------------ */
/* Helpers                                                            */
/* ------------------------------------------------------------------ */
const str = (v) => (Array.isArray(v) ? String(v[0] ?? "") : String(v ?? "")).trim().slice(0, MAX_TEXT);
const arr = (v) => (Array.isArray(v) ? v : v === undefined || v === null || v === "" ? [] : [v]).map(String);
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(new Date(s + "T12:00:00Z"));
const isTime = (s) => /^([01]\d|2[0-3]):[0-5]\d$/.test(s);
const parseContent = (n) => { try { return JSON.parse(n.content || "{}") || {}; } catch { return {}; } };
const userLine = (u) => (u ? `${u.name}${u.credentials ? `, ${u.credentials}` : ""}` : "Unknown");
const DX_CODE = /^[A-Z][0-9][0-9A-Z](\.[0-9A-Z]{1,4})?$/;
/** Documented session minutes from content.session_start / session_end, or null. */
function sessionMinutes(c) {
  if (!isTime(c.session_start || "") || !isTime(c.session_end || "")) return null;
  const [h1, m1] = c.session_start.split(":").map(Number);
  const [h2, m2] = c.session_end.split(":").map(Number);
  return h2 * 60 + m2 - (h1 * 60 + m1);
}

/* ------------------------------------------------------------------ */
/* AHCCCS helpers: member context, late entry, cloned notes, co-sign  */
/* ------------------------------------------------------------------ */
const LATE_HOURS = 48;
const COSIGN_HOURS = 72;
const COSIGN_PREFIX = "Co-signed by licensed BHP";
/** Independently or associate-licensed BHP/BHMP credentials (verify against your staff roster). */
const LICENSED_RE = /\b(LCSW|LPC|LMFT|LISAC|LMSW|LAC|LAMFT|LASAC|PSYD|PHD|MD|DO|NP|PMHNP|DNP|PA-C|APRN)\b/i;
/** Unlicensed staff whose assessments need a licensed BHP's review and signature within 72 hours (AMPM 320-O). */
const needsCosign = (credentials) => !LICENSED_RE.test(String(credentials || ""));
const isLicensed = (credentials) => LICENSED_RE.test(String(credentials || ""));

function ageOn(dob, ymd) {
  if (!dob || !ymd) return null;
  const [y1, m1, d1] = String(dob).slice(0, 10).split("-").map(Number);
  const [y2, m2, d2] = String(ymd).slice(0, 10).split("-").map(Number);
  if (!y1 || !y2) return null;
  return y2 - y1 - (m2 < m1 || (m2 === m1 && d2 < d1) ? 1 : 0);
}

/** AHCCCS flag, age on the date of service and SUD diagnosis presence, for sign-time rules. */
function memberContext(db, patient, serviceDate) {
  const ahcccs = isAhcccs(db, patient.id);
  const dx = db.prepare("SELECT icd10_code FROM diagnoses WHERE patient_id = ? AND status = 'active'").all(patient.id);
  return { ahcccs, age: ageOn(patient.dob, serviceDate || today()), hasSud: dx.some((d) => /^F1[0-689]/i.test(d.icd10_code)) };
}

/** Is signing now more than 48 hours after the service ended (service date + end time, else end of day)? */
function lateInfo(note) {
  if (!note.service_date || !isDate(note.service_date)) return { late: false, hours: 0 };
  const c = parseContent(note);
  const end = `${note.service_date}T${isTime(c.session_end || "") ? c.session_end : "23:59"}`;
  const hours = (Date.parse(`${nowLocal()}:00Z`) - Date.parse(`${end}:00Z`)) / 3.6e6;
  return { late: hours > LATE_HOURS, hours: Math.floor(hours) };
}

/* Cloned-note detection (AMPM 940 2.h; denial edit MD435): normalized token Jaccard of the narrative. */
const CLONE_TYPES = ["trt_visit", "visit", "trt_intake", "discharge"];
const CLONE_THRESHOLD = 0.9;
function narrativeTokens(note) {
  const c = parseContent(note);
  const text = fieldsFor(note.type, note.format).filter((f) => f.kind === "textarea" && !f.noClone).map((f) => c[f.key] || "")
    .concat(c.risk_narrative || "").join(" ").toLowerCase()
    .replace(/\b\d{1,4}[/.-]\d{1,2}[/.-]\d{1,4}\b/g, " ")          // dates
    .replace(/\b\d{1,2}:\d{2}(\s*[ap]\.?m\.?)?/g, " ")               // times
    .replace(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{1,2}(,?\s*\d{4})?/g, " ");
  return new Set(text.match(/[a-z0-9']+/g) || []);
}
function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}
/** The most similar other signed note of the same type, same patient, same author (>= 90%), or null. */
function findClone(db, note) {
  if (!CLONE_TYPES.includes(note.type)) return null;
  const mine = narrativeTokens(note);
  if (!mine.size) return null;
  let best = null;
  const others = db.prepare(`SELECT id, type, format, content, service_date FROM notes
    WHERE patient_id = ? AND author_id = ? AND type = ? AND id <> ? AND status = 'signed'`).all(note.patient_id, note.author_id, note.type, note.id);
  for (const o of others) {
    const sim = jaccard(mine, narrativeTokens(o));
    if (sim >= CLONE_THRESHOLD && (!best || sim > best.similarity)) best = { note_id: o.id, service_date: o.service_date, similarity: sim };
  }
  return best;
}
const cloneMessage = (m) => `This note's narrative is ${m.similarity >= 0.999 ? "identical" : `${Math.round(m.similarity * 100)}% similar`} to your note of ${fmtDate(m.service_date)} for this client. ` +
  "AHCCCS prohibits cloned documentation (AMPM 940; denial edit MD435). Describe what happened in this session.";

/** Co-signature (licensed BHP review of an unlicensed clinician's assessment) for a signed intake note. */
function cosignStatus(db, note) {
  if (note.cosign_required) {
    const by = note.cosigned_by ? db.prepare("SELECT name, credentials FROM users WHERE id = ?").get(note.cosigned_by) : null;
    const dueMs = supervision.utcToMs(note.cosign_due_at);
    const at = note.cosigned_at ? supervision.utcToMs(note.cosigned_at) : Date.now();
    return { required: true, cosigned: !!note.cosigned_at, by: by ? userLine(by) : null, cosigned_at: note.cosigned_at,
      due_at: note.cosign_due_at, overdue: dueMs != null && at > dueMs, general: true };
  }
  if (note.type !== "trt_intake" || note.status !== "signed" || !needsCosign(note.signer_credentials)) return { required: false };
  const row = db.prepare(`SELECT a.created_at, u.name, u.credentials FROM note_addenda a JOIN users u ON u.id = a.author_id
    WHERE a.note_id = ? AND a.content LIKE ? ORDER BY a.id LIMIT 1`).get(note.id, `${COSIGN_PREFIX}%`);
  const dueMs = Date.parse(String(note.signed_at).replace(" ", "T") + "Z") + COSIGN_HOURS * 3.6e6;
  const at = row ? Date.parse(String(row.created_at).replace(" ", "T") + "Z") : Date.now();
  return { required: true, cosigned: !!row, by: row ? userLine(row) : null, cosigned_at: row ? row.created_at : null,
    due_at: new Date(dueMs).toISOString().slice(0, 19).replace("T", " "), overdue: at > dueMs };
}

/** Latest score per screening instrument, for prefilling "Screener results". */
function screenerSummary() {
  return [];
}

/** "Nov 9, 2026 at 3:04 PM EST" in clinic time for a UTC SQLite timestamp. */
function signedStamp(utc) {
  const d = new Date(String(utc || "").replace(" ", "T") + "Z");
  if (isNaN(d)) return String(utc || "");
  const date = d.toLocaleDateString("en-US", { timeZone: TZ, month: "short", day: "numeric", year: "numeric" });
  const time = d.toLocaleTimeString("en-US", { timeZone: TZ, hour: "numeric", minute: "2-digit", timeZoneName: "short" });
  return `${date} at ${time}`;
}

function deny(req, res, message) {
  audit(req, "forbidden", null, null, null, `${req.method} ${req.originalUrl}`);
  res.status(403).send(page(req, { title: "Not permitted", active: "notes",
    body: html`<div class="card"><h1>Not permitted</h1><p>${message}</p><p><a href="/ehr/notes">Back to my notes</a></p></div>` }));
}

/** Psychotherapy notes are visible to their author only (admins included in the restriction). */
function canView(user, note) {
  if (!can(user, "clinical:read")) return false;
  return note.type !== "psychotherapy" || note.author_id === user.id;
}

function loadNote(req, res) {
  const id = Number(req.params.noteId);
  if (!Number.isInteger(id) || id <= 0) { notFound(req, res, "Note"); return null; }
  const note = req.db.prepare(
    `SELECT n.*, u.name AS author_name, u.credentials AS author_credentials,
            s.name AS signer_name, s.credentials AS signer_credentials
     FROM notes n JOIN users u ON u.id = n.author_id LEFT JOIN users s ON s.id = n.signed_by WHERE n.id = ?`).get(id);
  if (!note) { notFound(req, res, "Note"); return null; }
  if (!canView(req.user, note)) {
    deny(req, res, note.type === "psychotherapy"
      ? "Psychotherapy notes are private to the clinician who wrote them."
      : "Your role doesn't have access to clinical notes.");
    return null;
  }
  const patient = getPatient(req, note.patient_id);
  if (!patient) { notFound(req, res, "Patient"); return null; }
  return { note, patient };
}

function loadPatient(req, res) {
  const patient = getPatient(req, req.params.id);
  if (!patient) { notFound(req, res, "Patient"); return null; }
  return patient;
}

function loadAppointment(req, patientId, raw) {
  const id = Number(raw);
  if (!raw || !Number.isInteger(id) || id <= 0) return { appt: null, error: raw ? "Invalid appointment." : null };
  const appt = req.db.prepare("SELECT * FROM appointments WHERE id = ? AND patient_id = ?").get(id, patientId);
  return appt ? { appt, error: null } : { appt: null, error: "That appointment doesn't belong to this patient." };
}

/* ------------------------------------------------------------------ */
/* Golden thread: treatment plan objectives addressed by a note       */
/* ------------------------------------------------------------------ */
const PLAN_LINKED_TYPES = [];
const OBJ_PROGRESS = [
  { value: "progressing", label: "Progressing" }, { value: "no_change", label: "No change" },
  { value: "regressed", label: "Regressed" }, { value: "met", label: "Met" },
];
const MAX_OBJ_COMMENT = 500;
const NO_PLAN_MSG = "No active treatment plan. Payers expect a plan before ongoing therapy.";
/** Ongoing-therapy notes can't be written until the patient has an active (signed) treatment plan. */
const PLAN_REQUIRED_TYPES = [];
const PLAN_REQUIRED_MSG = "A signed, active treatment plan is required before progress or group notes can be written for this patient.";
const planRequiredFor = (db, type, patientId) => PLAN_REQUIRED_TYPES.includes(type) && !activePlan(db, patientId).hasPlan;

function planRequiredPage(req, res, patient, type) {
  audit(req, "blocked", "note", null, patient.id, `${type} note: no active treatment plan`);
  return res.status(409).send(chartPage(req, patient, "notes", html`
    <section class="card card--alert" role="alert">
      <h2>Treatment plan required</h2>
      <p>${PLAN_REQUIRED_MSG}</p>
      <p class="muted">Document the intake assessment, then create the treatment plan with the client and sign it.
        Intake, crisis safety plan, contact, ASAM, psychiatry and release-of-information notes can still be written.</p>
      <div class="row">
        ${can(req.user, "clinical:write") ? html`<a class="btn btn--primary" href="/ehr/patients/${patient.id}/treatment-plan">Go to treatment plan</a>
        <a class="btn" href="/ehr/patients/${patient.id}/notes/new?type=intake">Write intake assessment</a>` : ""}
        <a class="btn btn--ghost" href="/ehr/patients/${patient.id}/notes">Back to notes</a>
      </div>
    </section>`, { title: "Treatment plan required" }));
}
const OBJ_SIGN_MSG = "Select at least one treatment plan objective addressed in this session.";

/** Step 0 stubs: treatment plans removed (WP-B deletes the callers). */
function activePlan() {
  return { hasPlan: false, objectives: [] };
}
function noteObjectives() {
  return [];
}
function objectiveValues() {
  return {};
}

/**
 * Read "objective addressed" selections (obj_<id>_addressed / _progress / _comment) and validate them
 * against the patient's active plan. Returns { selected: { [id]: {progress, comment} }, error }.
 */
function readObjectives() {
  return { selected: {}, error: null };
}

function saveObjectives() {}

/** Read submitted form fields into { content, risk_level, service_date } plus validation errors (draft-level). */
function readForm(body, type, format, prev = {}, db = null) {
  const content = {};
  const errors = {};
  let risk_level = null;
  for (const f of fieldsFor(type, format)) {
    if (f.kind === "text" && f.ui === "dx") {
      const v = str(body[f.key]).toUpperCase().slice(0, 10);
      if (v && !DX_CODE.test(v)) errors[f.key] = "Choose a diagnosis code (e.g. F41.1).";
      else content[f.key] = v;
    } else if (f.kind === "text" && f.ui === "number") {
      const v = str(body[f.key]);
      if (v && !/^\d{1,3}$/.test(v)) errors[f.key] = `${f.label} must be a whole number.`;
      else content[f.key] = v;
    } else if (f.kind === "text" && f.ui === "contact") {
      const who = O.readChoice(body, "contact_who", { other: true, max: 200 }) || "";
      const how = O.readChoice(body, "contact_how", { list: O.CONTACT_HOW });
      if (how === undefined) errors.contact_how = "Choose a contact method from the list.";
      content.contact_who = who;
      content.contact_how = how || "";
      // Fall back to a typed contact_with (older clients / API posts) when neither dropdown was used.
      content[f.key] = who || how ? [who, how].filter(Boolean).join(" · ") : str(body[f.key]);
    } else if (f.ui === "choice") {
      const v = O.readChoice(body, f.key, { list: choiceList(f, db), other: f.other, max: f.kind === "textarea" ? MAX_TEXT : 500 });
      // A value saved before the field became a dropdown is kept when re-submitted unchanged.
      if (v === undefined && str(body[f.key]) === String(prev[f.key] ?? "")) content[f.key] = prev[f.key];
      else if (v === undefined) errors[f.key] = `Choose a valid option for ${f.label}.`;
      else content[f.key] = v || "";
    } else if (f.kind === "textarea" || f.kind === "text") content[f.key] = str(body[f.key]);
    else if (f.kind === "edition") {
      const v = str(body[f.key]);
      if (v && !ASAM_EDITIONS.some((o) => o.value === v)) errors[f.key] = "Choose an ASAM Criteria edition.";
      else content[f.key] = v || "4";
    } else if (f.kind === "asam_level") {
      const v = str(body[f.key]);
      const ed = asamEdition(content);
      const opt = ASAM_LEVEL_OPTIONS.find((o) => o.value === v);
      if (v && !opt) errors[f.key] = `Choose a valid option for ${f.label}.`;
      else if (opt && !opt.editions.includes(ed)) errors[f.key] = `${opt.label} isn't a level in the ${ed === "4" ? "4th" : "3rd"} edition.`;
      else content[f.key] = v;
    } else if (f.kind === "legacy") {
      // Not on the form; carry forward whatever an older draft already had.
      if (prev[f.key] !== undefined && prev[f.key] !== "") content[f.key] = prev[f.key];
    }
    else if (f.kind === "select") {
      const v = str(body[f.key]);
      if (v && !f.options.some((o) => o.value === v) && v !== String(prev[f.key] ?? "")) errors[f.key] = `Choose a valid option for ${f.label}.`;
      else content[f.key] = v;
    } else if (f.kind === "date") {
      const v = str(body[f.key]);
      if (v && !isDate(v)) errors[f.key] = "Use YYYY-MM-DD.";
      else content[f.key] = v;
    } else if (f.kind === "rated") {
      const r = str(body[`${f.key}_rating`]);
      if (r && !/^[0-4]$/.test(r)) errors[`${f.key}_rating`] = "Choose a rating from 0 to 4.";
      else content[`${f.key}_rating`] = r;
      content[f.key] = str(body[f.key]);
      if (f.driver) content[`${f.key}_driver`] = str(body[`${f.key}_driver`]) ? "1" : "";
    } else if (f.kind === "session") {
      content.session_start = str(body.session_start);
      content.session_end = str(body.session_end);
      if (content.session_start && !isTime(content.session_start)) errors.session_start = "Use HH:MM.";
      if (content.session_end && !isTime(content.session_end)) errors.session_end = "Use HH:MM.";
      if (!errors.session_start && !errors.session_end && content.session_start && content.session_end &&
          content.session_end <= content.session_start) errors.session_end = "End time must be after start time.";
    } else if (f.kind === "checks") {
      const chosen = arr(body[f.key]);
      content[f.key] = f.options.filter((o) => chosen.includes(o));
      if (f.other) content[`${f.key}_other`] = str(body[`${f.key}_other`]).slice(0, 500);
    } else if (f.kind === "interventions") {
      const chosen = arr(body.interventions);
      content.interventions = INTERVENTIONS.filter((i) => chosen.includes(i));
      content.interventions_other = str(body.interventions_other).slice(0, 500);
    } else if (f.kind === "mse") {
      // Dropdown per item; "Other" text (or an older free-text value) is stored as-is, so keys stay plain strings.
      for (const [k] of MSE) content[`mse_${k}`] = O.readChoice(body, `mse_${k}`, { other: true, max: 2000 }) || "";
    } else if (f.kind === "risk") {
      const r = str(body.risk_level);
      if (r && !RISK_LEVELS.includes(r)) errors.risk_level = "Choose a risk level.";
      else risk_level = r || null;
      content.risk_narrative = str(body.risk_narrative);
    }
  }
  const service_date = str(body.service_date);
  if (!service_date) errors.service_date = "Service date is required.";
  else if (!isDate(service_date)) errors.service_date = "Use YYYY-MM-DD.";
  return { content, risk_level, service_date, errors };
}

/**
 * Requirements for signing. Returns { key: message }. `ctx.ahcccs` turns on AHCCCS-only requirements
 * (fields marked `ahcccs`); `ctx.age` / `ctx.hasSud` drive the intake level-of-care tool rule.
 */
function signErrors(note, { planObjectiveCount = 0, addressedCount = 0, ahcccs = false, age = null, hasSud = false } = {}) {
  const c = parseContent(note);
  const errors = {};
  const empty = (v) => !v || (Array.isArray(v) ? v.length === 0 : !String(v).trim());
  const ed = asamEdition(c);
  const needed = (f) => f.required || (f.ahcccs && ahcccs && (!f.when || f.when(c)));
  const AH = ahcccs ? " (AHCCCS, AMPM 940)" : "";
  for (const f of fieldsFor(note.type, note.format)) {
    if (["textarea", "text", "select", "date", "asam_level"].includes(f.kind) && needed(f) && empty(c[f.key])) {
      errors[f.key] = `${f.label} is required${f.required ? "" : AH}.`;
    }
    if (f.ui === "contact" && !empty(c[f.key])) {
      // New-style notes need both dropdowns; a typed "Other" contact (or an older combined text) stands on its own.
      if (empty(c.contact_who) && !empty(c.contact_how)) errors.contact_who = "Contact with: choose who the contact was with.";
      else if (!empty(c.contact_who) && empty(c.contact_how) && O.inList(O.CONTACT_WHO, c.contact_who)) errors.contact_how = "Contact method is required.";
    }
    if (f.kind === "mse" && f.ahcccs && ahcccs && !MSE.some(([k]) => !empty(c[`mse_${k}`]))) {
      errors.mse = `Mental status exam: document at least appearance and mood${AH}.`;
    }
    if (f.kind === "rated") {
      const label = f.labels[ed];
      if (empty(c[`${f.key}_rating`])) errors[`${f.key}_rating`] = `${label}: rating is required.`;
      if (empty(c[f.key])) errors[f.key] = `${label}: narrative is required.`;
    }
    if (f.kind === "session" && (!f.ahcccs || ahcccs)) {
      if (empty(c.session_start)) errors.session_start = "Session start time is required.";
      if (empty(c.session_end)) errors.session_end = "Session end time is required.";
    }
    if (f.kind === "checks" && needed(f) && empty(c[f.key]) && empty(c[`${f.key}_other`])) {
      errors[f.key] = `${f.label}: select at least one.`;
    }
    if (f.kind === "interventions" && empty(c.interventions) && empty(c.interventions_other)) {
      errors.interventions = "Select at least one intervention used.";
    }
    if (f.kind === "risk") {
      if (!note.risk_level) errors.risk_level = "Risk level is required.";
      else if (["moderate", "high"].includes(note.risk_level) && empty(c.risk_narrative)) {
        errors.risk_narrative = "A risk narrative is required when risk is moderate or high.";
      }
    }
  }
  if (note.type === "asam" && !empty(c.adjusted_level) && !empty(c.indicated_level) &&
      c.adjusted_level !== c.indicated_level && empty(c.level_difference_reason)) {
    errors.level_difference_reason = "Explain why the adjusted level of care differs from the indicated level.";
  }
  if (ahcccs && c.telehealth_modality === "audio_only") {
    const m = sessionMinutes(c);
    if (m !== null && m <= 10) errors.audio_only_minutes = "Audio-only telehealth must run over 10 minutes to be billable (AHCCCS Telehealth Code Set).";
  }
  if (ahcccs && note.type === "intake") {
    if (age !== null && age >= 6 && age <= 17 && c.loc_tool && c.loc_tool !== "calocus") {
      errors.loc_tool = "Members aged 6–17 need a CALOCUS level-of-care assessment (AMPM 320-O).";
    }
    if (age !== null && age >= 18 && hasSud && c.loc_tool && c.loc_tool !== "asam") {
      errors.loc_tool = "Adults with a substance use disorder need an ASAM level-of-care assessment (AMPM 320-O).";
    }
  }
  // Golden thread: with an active plan that has objectives, a session note must say which it addressed.
  if (PLAN_LINKED_TYPES.includes(note.type) && planObjectiveCount > 0 && addressedCount < 1) errors.objectives = OBJ_SIGN_MSG;
  if (!note.service_date) errors.service_date = "Service date is required.";
  return errors;
}

/* ------------------------------------------------------------------ */
/* Rendering                                                          */
/* ------------------------------------------------------------------ */
function errorSummary(errors) {
  const list = Object.values(errors || {});
  if (!list.length) return "";
  return html`<div class="alert alert--error" role="alert"><strong>Please fix the following:</strong>
    <ul class="list">${list.map((e) => html`<li>${e}</li>`)}</ul></div>`;
}
const errText = (errors, k) => (errors && errors[k] ? html`<span class="error-text">${errors[k]}</span>` : "");
let reqCtx = { ahcccs: false };
const req_ = (f) => (f.required ? html` <span class="hint">(required to sign)</span>`
  : f.ahcccs ? html` <span class="hint ahcccs-req">${reqCtx.ahcccs ? `(required to sign${f.when ? " when applicable" : ""})` : ""}</span>` : "");

function roiNotice(includesSud) {
  return html`<div class="alert alert--info" role="note"><strong>Client rights for this consent.</strong>
    The client may revoke this consent at any time, in writing, except where action has already been taken on it.
    Treatment, payment and eligibility are not conditioned on signing. Release only the minimum information needed.
    ${includesSud ? html`<br><strong>42 CFR Part 2:</strong> Records of substance use disorder treatment are protected by federal
    confidentiality rules. Any disclosure must be accompanied by the required notice prohibiting further redisclosure,
    and this consent must meet Part 2 content requirements. Confirm your form with your compliance officer.` : ""}</div>`;
}

function psychotherapyNotice() {
  return html`<div class="alert alert--info" role="note"><strong>Psychotherapy notes are private.</strong>
    Under HIPAA, psychotherapy notes (process notes) are kept separate from the medical record. Only you, the author,
    can view this note; it is not shown to other clinicians or administrators and is not released with the record.
    Document diagnosis, risk, interventions and progress in a progress note instead.</div>`;
}

/**
 * Dimension label for both editions; CSS shows the one matching the edition select (the server-side
 * `hidden` attribute picks the initial one so it reads correctly without :has() support).
 */
function edLabel(f, v) {
  const ed = asamEdition(v);
  return html`<span class="asam-ed4" ${ed === "4" ? "" : raw("hidden")}>${f.labels["4"]}</span><span class="asam-ed3" ${ed === "3" ? "" : raw("hidden")}>${f.labels["3"]}</span>`;
}

/** "Treatment plan objectives addressed" fieldset for progress / group / psychiatry notes. */
function objectivesFieldset(patient, plan, selected, errors) {
  if (!plan.hasPlan) {
    return html`<div class="alert alert--info span-all" role="note">${NO_PLAN_MSG}
      <a href="/ehr/patients/${patient.id}/treatment-plan">Open the treatment plan</a></div>`;
  }
  let lastProblem = null;
  let lastGoal = null;
  return html`<fieldset class="span-all objectives-addressed"><legend>Treatment plan objectives addressed</legend>
    ${errText(errors, "objectives")}
    ${plan.objectives.length ? html`<p class="hint">Tick each objective worked on this session and rate progress. This records an observation only; objective status changes at plan review.</p>
      <ul class="list-plain obj-list">${plan.objectives.map((o) => {
        const sel = selected[o.id];
        const head = o.problem_title !== lastProblem || o.goal_text !== lastGoal
          ? html`<p class="obj-path"><strong>${o.problem_title}</strong> › ${o.goal_text}</p>` : "";
        lastProblem = o.problem_title; lastGoal = o.goal_text;
        return html`<li class="obj-item">${head}
          <label class="check"><input type="checkbox" name="obj_${o.id}_addressed" value="1" ${sel ? raw("checked") : ""}>
            <span>${o.text} <span class="muted">· ${o.target_date ? html`target ${fmtDate(o.target_date)} · ` : ""}status: ${humanize(o.status)}</span></span></label>
          <div class="obj-fields">
            <label>Progress ${select(`obj_${o.id}_progress`, [{ value: "", label: "Select…" }, ...OBJ_PROGRESS], sel ? sel.progress : "")}</label>
            <label>Comment <input type="text" name="obj_${o.id}_comment" value="${sel ? sel.comment : ""}" maxlength="${MAX_OBJ_COMMENT}"></label>
          </div></li>`;
      })}</ul>`
      : html`<p class="muted">The active treatment plan has no measurable objectives yet.
        <a href="/ehr/patients/${patient.id}/treatment-plan">Add objectives to the plan</a></p>`}
  </fieldset>`;
}

function fieldInputs(type, format, v, errors, ctx = {}) {
  reqCtx = { ahcccs: !!ctx.ahcccs };
  const blankVal = (k) => v[k] === undefined || v[k] === null || String(v[k]).trim() === "";
  return fieldsFor(type, format).map((f) => {
    // AHCCCS-only fields appear only for clients with an AHCCCS ID (kept if a value was already recorded).
    if (!ctx.ahcccs && f.ahcccs && f.kind !== "session" && f.kind !== "mse" && blankVal(f.key)) return "";
    if (f.kind === "heading" && !ctx.ahcccs) return "";
    if (f.kind === "heading") {
      return html`<div class="span-all form-subhead"><h3>${f.label}${ctx.ahcccs ? html` <span class="badge badge--info">AHCCCS member</span>` : ""}</h3>
        <p class="hint">${ctx.ahcccs ? "This client is an AHCCCS member: these fields are required to sign." : f.hint}</p></div>`;
    }
    if (f.kind === "text" && f.ui === "dx") {
      const dx = ctx.diagnoses || [];
      const cur = v[f.key] || "";
      const opts = [{ value: "", label: "Select…" }, ...dx.map((d) => ({ value: d.icd10_code, label: `${d.icd10_code} ${d.description}` }))];
      if (cur && !opts.some((o) => o.value === cur)) opts.push({ value: cur, label: `${cur} (not an active diagnosis)` });
      return html`<label>${f.label}${req_(f)}
        ${dx.length || cur ? select(f.key, opts, cur) : html`<input type="text" name="${f.key}" value="${cur}" maxlength="10" placeholder="e.g. F41.1">
          <span class="hint">No active diagnoses on the chart yet.</span>`}${errText(errors, f.key)}</label>`;
    }
    if (f.kind === "text" && f.ui === "number") {
      return html`<label>${f.label}${req_(f)}<input type="number" min="0" max="999" name="${f.key}" value="${v[f.key] || ""}">${errText(errors, f.key)}</label>`;
    }
    if (f.kind === "text" && f.ui === "contact") {
      // Older notes have only the combined text: show it as the "Other" contact so nothing is lost.
      const who = v.contact_who || v.contact_how ? v.contact_who : v[f.key];
      return html`<fieldset class="span-all"><legend>${f.label}${req_(f)}</legend><div class="form-grid">
        <label>Contact with${O.choice({ name: "contact_who", list: O.CONTACT_WHO, other: true, value: who || "", placeholder: "Select…" })}${errText(errors, "contact_who")}</label>
        <label>Method${O.choice({ name: "contact_how", list: O.CONTACT_HOW, value: v.contact_how || "", placeholder: "Select…" })}${errText(errors, "contact_how")}</label>
      </div>${errText(errors, f.key)}</fieldset>`;
    }
    if (f.ui === "choice") {
      return html`<label class="span-all">${f.label}${req_(f)}${f.hint ? html` <span class="hint">${f.hint}</span>` : ""}
        ${O.choice({ name: f.key, list: choiceList(f, ctx.db), other: f.other, value: v[f.key] || "", placeholder: "Select…" })}${errText(errors, f.key)}</label>`;
    }
    if (f.kind === "textarea") {
      return html`<label class="span-all">${f.label}${req_(f)}${f.hint ? html` <span class="hint">${f.hint}</span>` : ""}
        <textarea name="${f.key}" rows="5">${v[f.key] || ""}</textarea>${errText(errors, f.key)}</label>`;
    }
    if (f.kind === "text") {
      return html`<label class="span-all">${f.label}${req_(f)}${f.hint ? html` <span class="hint">${f.hint}</span>` : ""}
        <input type="text" name="${f.key}" value="${v[f.key] || ""}" maxlength="500">${errText(errors, f.key)}</label>`;
    }
    if (f.kind === "select") {
      return html`<label class="span-all">${f.label}${req_(f)}${f.hint ? html` <span class="hint">${f.hint}</span>` : ""}
        ${select(f.key, withSaved(f.options, v[f.key]), v[f.key])}${errText(errors, f.key)}</label>`;
    }
    if (f.kind === "date") {
      return html`<label>${f.label}${req_(f)}${f.hint ? html` <span class="hint">${f.hint}</span>` : ""}
        <input type="date" name="${f.key}" value="${v[f.key] || ""}">${errText(errors, f.key)}</label>`;
    }
    if (f.kind === "edition") {
      return html`<label class="span-all">${f.label}
        <span class="hint">Dimension names and level options follow the edition. Saved notes keep the edition they were written in.</span>
        ${select(f.key, ASAM_EDITIONS, asamEdition(v))}${errText(errors, f.key)}</label>`;
    }
    if (f.kind === "asam_level") {
      const ed = asamEdition(v);
      return html`<label class="span-all">${f.label}${req_(f)}${f.hint ? html` <span class="hint">${f.hint}</span>` : ""}
        <select name="${f.key}" id="${f.key}"><option value="">Select…</option>${ASAM_LEVEL_OPTIONS.map((o) => {
          const cls = o.editions.length === 2 ? "" : `asam-ed${o.editions[0]}`;
          return html`<option value="${o.value}" class="${cls}" ${o.value === v[f.key] ? raw("selected") : ""} ${o.editions.includes(ed) ? "" : raw("hidden")}>${o.label}</option>`;
        })}</select>
        ${f.key === "indicated_level" ? html`<span class="hint">${ASAM_LEVEL_HINT}</span>` : ""}${errText(errors, f.key)}</label>`;
    }
    if (f.kind === "legacy") {
      const val = v[f.key];
      if (val === undefined || val === null || String(val).trim() === "") return "";
      const o = f.options ? f.options.find((x) => x.value === val) : null;
      return html`<p class="span-all hint">Recorded before the template update. ${f.label}: <strong>${o ? o.label : val}</strong></p>`;
    }
    if (f.kind === "rated") {
      return html`<fieldset class="span-all"><legend>${edLabel(f, v)}</legend><div class="form-grid">
        <label>Risk rating <span class="hint">(required to sign)</span>${select(`${f.key}_rating`, ASAM_RATINGS, v[`${f.key}_rating`])}${errText(errors, `${f.key}_rating`)}</label>
        ${f.driver ? html`<label class="check"><input type="checkbox" name="${f.key}_driver" value="1" ${v[`${f.key}_driver`] ? raw("checked") : ""}> Dimensional driver of level of care</label>` : ""}
        <label class="span-all">Findings <span class="hint">(required to sign)</span><textarea name="${f.key}" rows="3">${v[f.key] || ""}</textarea>${errText(errors, f.key)}</label>
      </div></fieldset>`;
    }
    if (f.kind === "session" && f.ahcccs) {
      const h = ctx.ahcccs ? html`<span class="hint">(required to sign; actual times)</span>` : "";
      return html`
        <label>Start time ${h}<input type="time" name="session_start" value="${v.session_start || ""}">${errText(errors, "session_start")}</label>
        <label>Stop time ${h}<input type="time" name="session_end" value="${v.session_end || ""}">${errText(errors, "session_end")}</label>`;
    }
    if (f.kind === "session") {
      return html`
        <label>Session start <span class="hint">(required to sign)</span><input type="time" name="session_start" value="${v.session_start || ""}">${errText(errors, "session_start")}</label>
        <label>Session end <span class="hint">(required to sign)</span><input type="time" name="session_end" value="${v.session_end || ""}">${errText(errors, "session_end")}</label>`;
    }
    if (f.kind === "checks") {
      const chosen = v[f.key] || [];
      return html`<fieldset class="span-all"><legend>${f.label}${f.required ? html` <span class="hint">(required to sign)</span>` : ""}</legend>
        ${f.hint ? html`<p class="hint">${f.hint}</p>` : ""}
        <div class="row">${f.options.map((o) => html`
          <label class="check"><input type="checkbox" name="${f.key}" value="${o}" ${chosen.includes(o) ? html`checked` : ""}> ${o}</label>`)}</div>
        ${f.other ? html`<label>Other <input type="text" name="${f.key}_other" value="${v[`${f.key}_other`] || ""}" maxlength="500"></label>` : ""}
        ${errText(errors, f.key)}</fieldset>`;
    }
    if (f.kind === "interventions") {
      const sel = v.interventions || [];
      return html`<fieldset class="span-all"><legend>Interventions used</legend>
        <div class="row">${INTERVENTIONS.map((i) => html`
          <label class="check"><input type="checkbox" name="interventions" value="${i}" ${sel.includes(i) ? html`checked` : ""}> ${i}</label>`)}</div>
        <label>Other <input type="text" name="interventions_other" value="${v.interventions_other || ""}" maxlength="500"></label>
        ${errText(errors, "interventions")}</fieldset>`;
    }
    if (f.kind === "mse") {
      return html`<fieldset class="span-all"><legend>Mental status exam${f.ahcccs ? req_(f) : ""}</legend><div class="form-grid">
        ${MSE.map(([k, label]) => html`<label>${label}${O.choice({ name: `mse_${k}`, list: O.MSE_OPTIONS[k], other: true, placeholder: "Not assessed", value: v[`mse_${k}`] || "" })}</label>`)}
      </div>${errText(errors, "mse")}</fieldset>`;
    }
    if (f.kind === "risk") {
      return html`<fieldset class="span-all"><legend>Risk assessment</legend><div class="form-grid">
        <label>Risk level <span class="hint">(required to sign)</span>
          ${select("risk_level", [{ value: "", label: "Select…" }, ...RISK_LEVELS], v.risk_level)}${errText(errors, "risk_level")}</label>
        <label class="span-all">Risk narrative <span class="hint">Required when risk is moderate or high: ideation, plan, intent, means, protective factors, safety plan.</span>
          <textarea name="risk_narrative" rows="4">${v.risk_narrative || ""}</textarea>${errText(errors, "risk_narrative")}</label>
      </div></fieldset>`;
    }
    return "";
  });
}

function formCtx(req, patient) {
  return { ahcccs: isAhcccs(req.db, patient.id), db: req.db,
    diagnoses: req.db.prepare("SELECT icd10_code, description FROM diagnoses WHERE patient_id = ? AND status = 'active' ORDER BY is_primary DESC, id").all(patient.id) };
}

function noteForm(req, res, { patient, type, format, values, errors = {}, action, appointmentId, title, status = 200, noteId, objectives = {} }) {
  const formats = formatsFor(type);
  const formatSwitch = !noteId && formats.length > 1 ? html`
    <p class="row"><span class="muted">Format:</span>${formats.map((f) => f === format
      ? html`<span class="pill">${f.toUpperCase()}</span>`
      : html`<a class="btn btn--sm btn--ghost" href="/ehr/patients/${patient.id}/notes/new?type=${type}&format=${f}${appointmentId ? `&appointment_id=${appointmentId}` : ""}">Switch to ${f.toUpperCase()}</a>`)}
      <span class="hint">Switching formats clears unsaved text.</span></p>` : "";
  const body = html`
    <div class="page-head"><h2>${title}</h2>
      ${noteId ? html`<a class="btn btn--sm" href="/ehr/notes/${noteId}">Cancel</a>` : html`<a class="btn btn--sm" href="/ehr/patients/${patient.id}/notes">Cancel</a>`}</div>
    ${type === "psychotherapy" ? psychotherapyNotice() : ""}
    ${type === "roi" ? roiNotice(values.includes_sud === "yes") : ""}
    ${errorSummary(errors)}
    ${formatSwitch}
    <form method="post" action="${action}" class="card" data-dirty-check>
      ${csrfField(req)}
      <input type="hidden" name="type" value="${type}">
      <input type="hidden" name="format" value="${format}">
      ${appointmentId ? html`<input type="hidden" name="appointment_id" value="${appointmentId}">` : ""}
      <div class="form-grid">
        <label>Service date<input type="date" name="service_date" value="${values.service_date || ""}" required>${errText(errors, "service_date")}</label>
        ${fieldInputs(type, format, values, errors, formCtx(req, patient))}
        ${PLAN_LINKED_TYPES.includes(type) ? objectivesFieldset(patient, activePlan(req.db, patient.id), objectives, errors) : ""}
      </div>
      <div class="form-actions">
        <button class="btn btn--primary" type="submit">Save draft</button>
        <span class="hint">Drafts can be edited until you sign. Signing happens on the note's review page.</span>
      </div>
    </form>`;
  res.status(status).send(chartPage(req, patient, "notes", body, { title: `${TYPES[type].label} · ${patientName(patient)}` }));
}

function section(label, text) {
  const empty = text === undefined || text === null || String(text).trim() === "";
  return html`<div class="note-section"><h3>${label}</h3>${empty ? html`<p class="muted">Not documented</p>` : html`<p>${text}</p>`}</div>`;
}

function noteBody(note) {
  const c = parseContent(note);
  const blank = (v) => v === undefined || v === null || String(v).trim() === "";
  const fields = fieldsFor(note.type, note.format);
  const encFilled = fields.some((f) => f.enc && !blank(c[f.key]));
  return fields.map((f) => {
    if (f.key === "level_difference_reason" && !String(c[f.key] || "").trim()) return "";
    // Encounter / AHCCCS fields are optional for most clients: hide them when empty.
    if (f.kind === "heading") return encFilled ? html`<h3 class="note-subhead">${f.label.replace(/ \(.*\)$/, "")}</h3>` : "";
    if (f.enc && blank(c[f.key])) return "";
    if (f.kind === "session" && f.ahcccs && blank(c.session_start) && blank(c.session_end)) return "";
    if (f.kind === "textarea" || f.kind === "text") return section(f.label, c[f.key]);
    if (f.kind === "select") {
      const o = f.options.find((x) => x.value === c[f.key] && x.value !== "");
      return section(f.label, o ? o.label : c[f.key]);
    }
    if (f.kind === "date") return section(f.label, c[f.key] ? fmtDate(c[f.key]) : "");
    if (f.kind === "edition") {
      return section(f.label, c.asam_edition ? (ASAM_EDITIONS.find((o) => o.value === c.asam_edition) || {}).label
        : "3rd edition (recorded before edition selection)");
    }
    if (f.kind === "asam_level") {
      const o = ASAM_LEVEL_OPTIONS.find((x) => x.value === c[f.key]);
      // Hide empty new-format level fields on notes written with the old single "recommended level".
      if (!o && c.recommended_level && !c.indicated_level) return "";
      if (f.key === "adjusted_level" && !o) return section(f.label, c.indicated_level ? "Same as indicated level" : "");
      return section(f.label, o ? o.label : "");
    }
    if (f.kind === "legacy") {
      const val = c[f.key];
      if (val === undefined || val === null || String(val).trim() === "") return "";
      const o = f.options ? f.options.find((x) => x.value === val) : null;
      return section(f.label, o ? o.label : val);
    }
    if (f.kind === "rated") {
      const o = ASAM_RATINGS.find((x) => x.value === c[`${f.key}_rating`] && x.value !== "");
      return html`<div class="note-section"><h3>${f.labels[asamEdition(c)]}${c[`${f.key}_driver`] ? html` <span class="pill">Dimensional driver</span>` : ""}</h3>
        <p>Rating: ${o ? html`<strong>${o.label}</strong>` : html`<span class="muted">Not rated</span>`}</p>
        ${c[f.key] ? html`<p>${c[f.key]}</p>` : ""}</div>`;
    }
    if (f.kind === "session") {
      return section("Session time", c.session_start || c.session_end
        ? `${fmtTime(`0000-00-00T${c.session_start || ""}`) || "?"} to ${fmtTime(`0000-00-00T${c.session_end || ""}`) || "?"}` : "");
    }
    if (f.kind === "checks") {
      const list = [...(c[f.key] || []), ...(c[`${f.key}_other`] ? [c[`${f.key}_other`]] : [])];
      return section(f.label, list.join(", "));
    }
    if (f.kind === "interventions") {
      const list = [...(c.interventions || []), ...(c.interventions_other ? [c.interventions_other] : [])];
      return section("Interventions used", list.join(", "));
    }
    if (f.kind === "mse") {
      const rows = MSE.filter(([k]) => c[`mse_${k}`]);
      if (f.optional && !rows.length) return "";
      return html`<div class="note-section"><h3>Mental status exam</h3>${rows.length
        ? html`<dl class="facts">${rows.map(([k, label]) => html`<dt>${label}</dt><dd>${c[`mse_${k}`]}</dd>`)}</dl>`
        : html`<p class="muted">Not documented</p>`}</div>`;
    }
    if (f.kind === "risk") {
      return html`<div class="note-section"><h3>Risk assessment</h3>
        <p>Risk level: ${note.risk_level ? badge(note.risk_level) : html`<span class="muted">Not documented</span>`}</p>
        ${c.risk_narrative ? html`<p>${c.risk_narrative}</p>` : ""}</div>`;
    }
    return "";
  });
}

function signatureLine(note) {
  if (note.status !== "signed") return html`<p class="signature">Draft. Not signed.</p>`;
  return html`<p class="signature">Electronically signed by ${userLine({ name: note.signer_name, credentials: note.signer_credentials })} on ${signedStamp(note.signed_at)}</p>`;
}

function cosignLine(cs) {
  if (cs.general) {
    if (cs.cosigned) return html`<p class="signature cosign">Co-signed by supervisor ${cs.by} on ${signedStamp(cs.cosigned_at)}${cs.overdue ? html` <span class="badge badge--warn">after the ${supervision.COSIGN_HOURS()}-hour deadline</span>` : ""}</p>`;
    return html`<p class="signature cosign cosign--pending"><span class="badge badge--${cs.overdue ? "bad" : "warn"}">Awaiting supervisor co-signature</span>
      ${countdown(cs.due_at)} <span class="muted">(due ${signedStamp(cs.due_at)})</span></p>`;
  }
  if (cs.cosigned) {
    return html`<p class="signature cosign">${COSIGN_PREFIX}: ${cs.by} on ${signedStamp(cs.cosigned_at)}${cs.overdue ? html` <span class="badge badge--warn">after ${COSIGN_HOURS} hours</span>` : ""}</p>`;
  }
  return html`<p class="signature cosign cosign--pending"><span class="badge badge--${cs.overdue ? "bad" : "warn"}">${cs.overdue ? "Co-signature overdue" : "Co-signature required"}</span>
    The signer isn't a licensed BHP. A licensed BHP must review and co-sign this assessment within ${COSIGN_HOURS} hours (by ${signedStamp(cs.due_at)}; AMPM 320-O).</p>`;
}
function cosignForm(req, note, errs) {
  if (!can(req.user, "clinical:write") || req.user.id === note.signed_by) return "";
  const author = req.db.prepare("SELECT * FROM users WHERE id = ?").get(note.author_id);
  if (note.cosign_required ? !supervision.mayCosign(req.user, author) : !isLicensed(req.user.credentials)) return "";
  const general = !!note.cosign_required;
  return html`<section class="card no-print" aria-labelledby="cosign-h"><h2 id="cosign-h">${general ? "Co-sign as supervisor" : "Co-sign as licensed BHP"}</h2>
    ${errs.cosign ? html`<div class="alert alert--error" role="alert">${errs.cosign}</div>` : ""}
    <form method="post" action="/ehr/notes/${note.id}/cosign" class="stack">${csrfField(req)}
      <label>Review comment <span class="hint">Optional.</span><textarea name="comment" rows="2" maxlength="2000"></textarea></label>
      <label>Password <input type="password" name="password" autocomplete="current-password" required></label>
      <div><button class="btn btn--primary" type="submit">${general ? "Co-sign note" : "Co-sign assessment"}</button></div>
    </form></section>`;
}

/** Results panel for the insurance compliance check. */
function reviewPanel(review) {
  if (!review) return "";
  const SEV = { high: "bad", medium: "warn", low: "info" };
  const all = [...review.rules, ...(review.ai.ok ? review.ai.findings : [])];
  const order = { high: 0, medium: 1, low: 2 };
  all.sort((a, b) => order[a.severity] - order[b.severity]);
  const counts = ["high", "medium", "low"].map((sv) => [sv, all.filter((f) => f.severity === sv).length]);
  return html`
    <section class="card no-print" id="compliance" aria-labelledby="cr-h" tabindex="-1">
      <div class="card__head"><h2 id="cr-h">Insurance compliance check</h2>
        <span class="row">${counts.map(([sv, n]) => html`<span class="badge badge--${SEV[sv]}">${n} ${sv}</span>`)}</span></div>
      ${review.ai.ok ? html`<p><strong>AI summary:</strong> ${review.ai.summary}</p>`
        : review.ai.skipped ? html`<p class="alert alert--info">Rule-based checks only. AI review is off; an administrator can enable it once a BAA with Anthropic is in place.</p>`
        : html`<p class="alert alert--warn">${review.ai.error}</p>`}
      ${all.length ? html`<ul class="list-plain">${all.map((f) => html`
        <li>
          <p class="row" style="margin-bottom:.25rem"><span class="badge badge--${SEV[f.severity] || "muted"}">${f.severity}</span>
            <strong>${f.category}</strong> <span class="pill">${f.source === "ai" ? "AI" : "Rule"}</span></p>
          <p style="margin-bottom:.25rem">${f.issue}</p>
          ${f.quote ? html`<p class="muted small">“${f.quote}”</p>` : ""}
          <p class="small"><strong>Fix:</strong> ${f.suggestion}</p>
        </li>`)}</ul>` : html`<p class="alert alert--success">No documentation problems found.</p>`}
      <p class="hint">Advisory only. Payer rules vary; the clinician remains responsible for the documentation. Nothing in the note was changed.</p>
    </section>`;
}

function renderNote(req, res, { note, patient }, { signErrs = {}, addendumError = "", addendumText = "", status = 200, review = null, lateReason = "" } = {}) {
  const content = parseContent(note);
  const ahcccs = isAhcccs(req.db, patient.id);
  const late = note.status === "draft" ? lateInfo(note) : { late: false };
  const cosign = cosignStatus(req.db, note);
  const addenda = req.db.prepare(
    `SELECT a.*, u.name, u.credentials FROM note_addenda a JOIN users u ON u.id = a.author_id
     WHERE a.note_id = ? ORDER BY a.created_at, a.id`).all(note.id);
  const appt = note.appointment_id ? req.db.prepare("SELECT start_at, type FROM appointments WHERE id = ?").get(note.appointment_id) : null;
  const isAuthor = note.author_id === req.user.id;
  const isDraft = note.status === "draft";
  const canWrite = can(req.user, "clinical:write");
  const linked = PLAN_LINKED_TYPES.includes(note.type);
  const addressed = linked ? noteObjectives(req.db, note.id) : [];
  const noPlanWarning = linked && isDraft && !activePlan(req.db, patient.id).hasPlan
    ? html`<div class="alert alert--info no-print" role="note">${NO_PLAN_MSG}
        <a href="/ehr/patients/${patient.id}/treatment-plan">Open the treatment plan</a></div>` : "";
  const objectivesSection = linked ? html`<div class="note-section"><h3>Treatment plan objectives addressed</h3>
    ${addressed.length ? html`<ul class="list-plain obj-list">${addressed.map((o) => html`<li class="obj-item">
        <p class="obj-path"><strong>${o.problem_title}</strong> › ${o.goal_text}</p>
        <p>${o.text}${o.progress ? html` · <strong>${(OBJ_PROGRESS.find((x) => x.value === o.progress) || {}).label}</strong>` : ""}</p>
        ${o.comment ? html`<p class="muted">${o.comment}</p>` : ""}</li>`)}</ul>`
      : html`<p class="muted">None recorded</p>`}</div>` : "";

  const actions = html`
    <div class="row no-print">
      <button class="btn btn--sm" type="button" data-print>Print</button>
      ${canWrite && COMPLIANCE_TYPES.includes(note.type) ? html`
        <form class="inline-form" method="post" action="/ehr/notes/${note.id}/compliance-review">${csrfField(req)}
          <button class="btn btn--sm btn--primary" type="submit">Check insurance compliance</button></form>` : ""}
      ${canWrite ? html`<a class="btn btn--sm btn--ghost" href="/ehr/scan">Scan a PDF note</a>` : ""}
      ${isAuthor && isDraft ? html`
        <a class="btn btn--sm" href="/ehr/notes/${note.id}/edit">Edit draft</a>
        <form class="inline-form" method="post" action="/ehr/notes/${note.id}/delete" data-confirm="Delete this draft? This cannot be undone.">
          ${csrfField(req)}<button class="btn btn--sm btn--danger" type="submit">Delete draft</button></form>` : ""}
      <a class="btn btn--sm btn--ghost" href="/ehr/patients/${patient.id}/notes">All notes</a>
    </div>`;

  const signForm = isAuthor && isDraft ? html`
    <section class="card no-print" aria-labelledby="sign-h">
      <h2 id="sign-h">Sign note</h2>
      ${errorSummary(signErrs)}
      <form method="post" action="/ehr/notes/${note.id}/sign" class="stack" data-confirm="Sign this note? Signed notes cannot be changed; corrections require an addendum.">
        ${csrfField(req)}
        <p class="muted">By entering your password you attest that this note is accurate and complete. Once signed it cannot be edited.</p>
        ${late.late ? html`<div class="alert alert--warn late-entry-prompt" role="note"><strong>Late entry.</strong>
          The service ended about ${late.hours} hours ago, more than ${LATE_HOURS} hours before signing. This note will be marked as a late entry with today's date and time (AMPM 940).
          <label>Late entry reason ${ahcccs ? html`<span class="hint">(required to sign)</span>` : html`<span class="hint">(recommended)</span>`}
            <textarea name="late_entry_reason" rows="2" maxlength="2000">${lateReason}</textarea>${errText(signErrs, "late_entry_reason")}</label></div>` : ""}
        <label>Password <input type="password" name="password" autocomplete="current-password" required></label>
        <div><button class="btn btn--primary" type="submit">Sign note</button></div>
      </form>
    </section>` : "";

  const addendaSection = html`
    ${addenda.length || !isDraft ? html`<section class="card" aria-labelledby="add-h"><h2 id="add-h">Addenda</h2>
      ${addenda.length ? html`<ul class="list-plain">${addenda.map((a) => html`
        <li><p class="prewrap">${a.content}</p>
          <p class="signature">Addendum by ${userLine(a)} on ${fmtTimestamp(a.created_at)}</p></li>`)}</ul>`
        : html`<p class="muted">No addenda.</p>`}
      ${!isDraft && canWrite ? html`
        <form method="post" action="/ehr/notes/${note.id}/addenda" class="stack no-print">
          ${csrfField(req)}
          <label>Add an addendum <span class="hint">Addenda are permanent and are added below the signed note.</span>
            <textarea name="content" rows="4" required>${addendumText}</textarea>${addendumError ? html`<span class="error-text">${addendumError}</span>` : ""}</label>
          <div><button class="btn" type="submit">Add addendum</button></div>
        </form>` : ""}
    </section>` : ""}`;

  const body = html`
    <div class="page-head"><h2>${typeLabel(note)} ${badge(note.status)}</h2>${actions}</div>
    ${reviewPanel(review)}
    ${note.type === "psychotherapy" ? psychotherapyNotice() : ""}
    ${note.type === "roi" ? roiNotice(parseContent(note).includes_sud === "yes") : ""}
    ${noPlanWarning}
    <article class="card">
      <dl class="facts">
        <dt>Patient</dt><dd>${patientName(patient)} (MRN ${patient.mrn})</dd>
        <dt>Service date</dt><dd>${fmtDate(note.service_date)}</dd>
        ${appt ? html`<dt>Appointment</dt><dd>${fmtDate(appt.start_at)} ${fmtTime(appt.start_at)} · ${humanize(appt.type)}</dd>` : ""}
        <dt>Author</dt><dd>${userLine({ name: note.author_name, credentials: note.author_credentials })}</dd>
        ${ahcccs ? html`<dt>Payer rules</dt><dd><span class="badge badge--info">AHCCCS member</span></dd>` : ""}
        ${content.late_entry ? html`<dt>Late entry</dt><dd class="late-entry"><span class="badge badge--warn">Late entry</span>
          Entered ${signedStamp(content.late_entry_at)}. Reason: ${content.late_entry_reason || html`<span class="muted">not given</span>`}</dd>` : ""}
      </dl>
      <hr>
      ${noteBody(note)}
      ${objectivesSection}
      ${signatureLine(note)}
      ${cosign.required ? cosignLine(cosign) : ""}
    </article>
    ${cosign.required && !cosign.cosigned && (ahcccs || cosign.general) ? cosignForm(req, note, signErrs) : ""}
    ${signForm}
    ${addendaSection}`;
  res.status(status).send(chartPage(req, patient, "notes", body, { title: `${typeLabel(note)} · ${patientName(patient)}` }));
}

/* ------------------------------------------------------------------ */
/* Patient notes list                                                 */
/* ------------------------------------------------------------------ */
router.get("/patients/:id/notes", requirePerm("clinical:read"), (req, res) => {
  const patient = loadPatient(req, res);
  if (!patient) return;
  const notes = req.db.prepare(
    `SELECT n.id, n.type, n.format, n.status, n.service_date, n.created_at, n.risk_level, n.author_id, u.name AS author_name, u.credentials AS author_credentials,
            (SELECT COUNT(*) FROM note_addenda a WHERE a.note_id = n.id) AS addenda
     FROM notes n JOIN users u ON u.id = n.author_id
     WHERE n.patient_id = ? AND (n.type <> 'psychotherapy' OR n.author_id = ?)
     ORDER BY COALESCE(n.service_date, substr(n.created_at,1,10)) DESC, n.id DESC`).all(patient.id, req.user.id);
  audit(req, "view", "note", null, patient.id, "notes list");
  const writer = can(req.user, "clinical:write");
  const body = html`
    <div class="page-head"><h2>Notes</h2></div>
    ${writer ? html`<section class="card no-print" aria-labelledby="new-h">
      <h3 id="new-h">New note</h3>
      ${!activePlan(req.db, patient.id).hasPlan ? html`<p class="alert alert--warn">${PLAN_REQUIRED_MSG} <a href="/ehr/patients/${patient.id}/treatment-plan">Go to treatment plan</a></p>` : ""}
      <div class="row">${TYPE_KEYS.filter((k) => !planRequiredFor(req.db, k, patient.id)).map((k) => html`<a class="btn btn--sm" href="/ehr/patients/${patient.id}/notes/new?type=${k}">${TYPES[k].label}</a>`)}</div>
    </section>` : ""}
    <section class="card">
      ${notes.length ? html`<div class="table-wrap"><table class="table">
        <thead><tr><th>Date</th><th>Type</th><th>Author</th><th>Status</th><th>Risk</th></tr></thead>
        <tbody>${notes.map((n) => html`<tr>
          <td><a href="/ehr/notes/${n.id}">${fmtDate(n.service_date || n.created_at)}</a></td>
          <td>${typeLabel(n)}${n.addenda ? html` <span class="pill">${n.addenda} addend${n.addenda === 1 ? "um" : "a"}</span>` : ""}</td>
          <td>${userLine({ name: n.author_name, credentials: n.author_credentials })}</td>
          <td>${badge(n.status)}</td>
          <td>${n.risk_level ? badge(n.risk_level) : ""}</td>
        </tr>`)}</tbody></table></div>` : html`<p class="muted">No notes yet.</p>`}
    </section>`;
  res.send(chartPage(req, patient, "notes", body, { title: `Notes · ${patientName(patient)}` }));
});

/* ------------------------------------------------------------------ */
/* New / create                                                       */
/* ------------------------------------------------------------------ */
const APPT_DEFAULT_TYPE = { consult: "trt_intake", new_patient: "trt_intake", follow_up: "trt_visit", injection: "injection", lab_draw: "lab_review", pellet: "visit" };

router.get("/patients/:id/notes/new", requirePerm("clinical:write"), (req, res) => {
  const patient = loadPatient(req, res);
  if (!patient) return;
  const { appt, error } = loadAppointment(req, patient.id, req.query.appointment_id);
  if (error) { req.flash("error", error); return res.redirect(`/ehr/patients/${patient.id}/notes`); }
  let type = String(req.query.type || "");
  const explicit = Boolean(TYPES[type]);
  if (!explicit) type = (appt && APPT_DEFAULT_TYPE[appt.type]) || "trt_visit";
  if (planRequiredFor(req.db, type, patient.id)) return planRequiredPage(req, res, patient, type);
  let format = String(req.query.format || "");
  if (!formatsFor(type).includes(format)) format = formatsFor(type)[0];
  const values = { service_date: today() };
  const ahcccs = isAhcccs(req.db, patient.id);
  const enc = fieldsFor(type, format).some((f) => f.enc);
  if (enc) {
    if (fieldsFor(type, format).some((f) => f.key === "screener_results")) values.screener_results = screenerSummary(req.db, patient.id);
  }
  if (appt) {
    values.service_date = appt.start_at.slice(0, 10);
    // AHCCCS requires actual start/stop times, not the schedule (AMPM 940 4.l.viii), so don't prefill them.
    if ((type === "trt_visit" || type === "visit") && !ahcccs) { values.session_start = appt.start_at.slice(11, 16); values.session_end = appt.end_at.slice(11, 16); }
    if (enc && appt.modality === "in_person") { values.telehealth_modality = "in_person"; values.pos = "11"; }
  }
  noteForm(req, res, { patient, type, format, values, action: `/ehr/patients/${patient.id}/notes`,
    appointmentId: appt ? appt.id : null, title: `New ${TYPES[type].label.replace(/^\w/, (c) => c.toLowerCase()).replace(/^aSAM/, "ASAM")}` });
});

router.post("/patients/:id/notes", requirePerm("clinical:write"), (req, res) => {
  const patient = loadPatient(req, res);
  if (!patient) return;
  const type = str(req.body.type);
  if (!TYPES[type]) return res.status(400).send(page(req, { title: "Invalid note", body: html`<div class="card"><h1>Unknown note type</h1></div>` }));
  if (planRequiredFor(req.db, type, patient.id)) return planRequiredPage(req, res, patient, type);
  let format = str(req.body.format);
  if (!formatsFor(type).includes(format)) format = formatsFor(type)[0];
  const { appt, error } = loadAppointment(req, patient.id, str(req.body.appointment_id));
  const form = readForm(req.body, type, format, {}, req.db);
  if (error) form.errors.appointment_id = error;
  const objs = PLAN_LINKED_TYPES.includes(type) ? readObjectives(req.db, req.body, patient.id) : { selected: {}, error: null };
  if (objs.error) form.errors.objectives = objs.error;
  if (Object.keys(form.errors).length) {
    return noteForm(req, res, { patient, type, format, values: { ...form.content, risk_level: form.risk_level, service_date: form.service_date },
      errors: form.errors, action: `/ehr/patients/${patient.id}/notes`, appointmentId: appt ? appt.id : null,
      title: `New ${TYPES[type].label.replace(/^\w/, (c) => c.toLowerCase()).replace(/^aSAM/, "ASAM")}`, status: 400, objectives: objs.selected });
  }
  const id = tx(req.db, () => {
    const noteId = Number(req.db.prepare(
      `INSERT INTO notes (patient_id, appointment_id, author_id, type, format, content, risk_level, status, service_date)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'draft', ?)`).run(patient.id, appt ? appt.id : null, req.user.id, type, format,
      JSON.stringify(form.content), form.risk_level, form.service_date).lastInsertRowid);
    saveObjectives(req.db, noteId, objs.selected);
    return noteId;
  });
  audit(req, "create", "note", id, patient.id, type);
  req.flash("success", "Draft saved. Review and sign when complete.");
  res.redirect(`/ehr/notes/${id}`);
});

/* ------------------------------------------------------------------ */
/* My notes                                                           */
/* ------------------------------------------------------------------ */
router.get("/notes", requirePerm("clinical:write"), (req, res) => {
  const cols = `n.id, n.type, n.format, n.status, n.service_date, n.updated_at, n.signed_at, n.patient_id,
                p.first_name, p.last_name, p.preferred_name, p.mrn`;
  const drafts = req.db.prepare(
    `SELECT ${cols} FROM notes n JOIN patients p ON p.id = n.patient_id
     WHERE n.author_id = ? AND n.status = 'draft' ORDER BY n.service_date, n.id`).all(req.user.id);
  const signed = req.db.prepare(
    `SELECT ${cols} FROM notes n JOIN patients p ON p.id = n.patient_id
     WHERE n.author_id = ? AND n.status = 'signed' ORDER BY n.signed_at DESC, n.id DESC LIMIT 25`).all(req.user.id);
  audit(req, "view", "note", null, null, "my notes list");
  const table = (rows, signedCol) => html`<div class="table-wrap"><table class="table">
    <thead><tr><th>Service date</th><th>Patient</th><th>Type</th><th>Status</th><th>${signedCol ? "Signed" : "Last saved"}</th></tr></thead>
    <tbody>${rows.map((n) => html`<tr>
      <td><a href="/ehr/notes/${n.id}">${fmtDate(n.service_date)}</a></td>
      <td><a href="/ehr/patients/${n.patient_id}/notes">${patientName(n)}</a> <span class="muted">${n.mrn}</span></td>
      <td>${typeLabel(n)}</td><td>${badge(n.status)}</td>
      <td>${fmtTimestamp(signedCol ? n.signed_at : n.updated_at)}</td></tr>`)}</tbody></table></div>`;
  res.send(page(req, { title: "My notes", active: "notes", body: html`
    <div class="page-head"><h1>My notes</h1></div>
    <section class="card"><div class="card__head"><h2>Unsigned drafts (${drafts.length})</h2></div>
      ${drafts.length ? table(drafts, false) : html`<p class="muted">No unsigned notes. Nice work.</p>`}</section>
    <section class="card"><div class="card__head"><h2>Recently signed</h2></div>
      ${signed.length ? table(signed, true) : html`<p class="muted">No signed notes yet.</p>`}</section>` }));
});

/* ------------------------------------------------------------------ */
/* View / edit / sign / addenda / delete                              */
/* ------------------------------------------------------------------ */
router.get("/notes/:noteId", requirePerm("clinical:read"), (req, res) => {
  const loaded = loadNote(req, res);
  if (!loaded) return;
  audit(req, "view", "note", loaded.note.id, loaded.patient.id);
  renderNote(req, res, loaded);
});

function editGuard(req, res, note) {
  if (note.author_id !== req.user.id) { deny(req, res, "Only the note's author can edit it."); return false; }
  if (note.status !== "draft") { deny(req, res, "Signed notes can't be edited. Add an addendum instead."); return false; }
  return true;
}

router.get("/notes/:noteId/edit", requirePerm("clinical:write"), (req, res) => {
  const loaded = loadNote(req, res);
  if (!loaded || !editGuard(req, res, loaded.note)) return;
  const { note, patient } = loaded;
  audit(req, "view", "note", note.id, patient.id, "edit form");
  noteForm(req, res, { patient, type: note.type, format: note.format,
    values: { ...parseContent(note), risk_level: note.risk_level, service_date: note.service_date },
    action: `/ehr/notes/${note.id}/edit`, title: `Edit ${typeLabel(note).toLowerCase()}`, noteId: note.id,
    objectives: objectiveValues(req.db, note.id) });
});

router.post("/notes/:noteId/edit", requirePerm("clinical:write"), (req, res) => {
  const loaded = loadNote(req, res);
  if (!loaded || !editGuard(req, res, loaded.note)) return;
  const { note, patient } = loaded;
  const form = readForm(req.body, note.type, note.format, parseContent(note), req.db);
  const objs = PLAN_LINKED_TYPES.includes(note.type) ? readObjectives(req.db, req.body, patient.id) : { selected: {}, error: null };
  if (objs.error) form.errors.objectives = objs.error;
  if (Object.keys(form.errors).length) {
    return noteForm(req, res, { patient, type: note.type, format: note.format,
      values: { ...form.content, risk_level: form.risk_level, service_date: form.service_date }, errors: form.errors,
      action: `/ehr/notes/${note.id}/edit`, title: `Edit ${typeLabel(note).toLowerCase()}`, noteId: note.id, status: 400,
      objectives: objs.selected });
  }
  const changed = tx(req.db, () => {
    const r = req.db.prepare(
      `UPDATE notes SET content = ?, risk_level = ?, service_date = ?, updated_at = datetime('now')
       WHERE id = ? AND author_id = ? AND status = 'draft'`).run(JSON.stringify(form.content), form.risk_level, form.service_date, note.id, req.user.id);
    if (r.changes !== 1) return false;
    if (PLAN_LINKED_TYPES.includes(note.type)) saveObjectives(req.db, note.id, objs.selected);
    return true;
  });
  if (!changed) return deny(req, res, "Signed notes can't be edited. Add an addendum instead.");
  audit(req, "update", "note", note.id, patient.id);
  req.flash("success", "Draft saved.");
  res.redirect(`/ehr/notes/${note.id}`);
});

const COMPLIANCE_TYPES = ["trt_visit", "visit", "trt_intake", "injection"];

router.post("/notes/:noteId/compliance-review", requirePerm("clinical:write"), async (req, res) => {
  const loaded = loadNote(req, res);
  if (!loaded) return;
  if (!COMPLIANCE_TYPES.includes(loaded.note.type)) return deny(req, res, "Compliance checks apply to billable clinical notes.");
  const review = await reviewNote(req.db, loaded.note);
  audit(req, "compliance_review", "note", loaded.note.id, loaded.patient.id,
    `rules:${review.rules.length} ai:${review.ai.ok ? review.ai.findings.length : review.ai.skipped ? "off" : "error"}`);
  renderNote(req, res, loaded, { review });
});

router.post("/notes/:noteId/sign", requirePerm("clinical:write"), (req, res) => {
  const loaded = loadNote(req, res);
  if (!loaded) return;
  const { note, patient } = loaded;
  if (note.author_id !== req.user.id) return deny(req, res, "Only the note's author can sign it.");
  if (note.status !== "draft") return deny(req, res, "This note is already signed.");
  if (planRequiredFor(req.db, note.type, patient.id)) return renderNote(req, res, loaded, { signErrs: { plan: PLAN_REQUIRED_MSG }, status: 409 });
  let thread = {};
  if (PLAN_LINKED_TYPES.includes(note.type)) {
    const ids = activePlan(req.db, patient.id).objectives.map((o) => o.id);
    const linkedIds = new Set(); // Step 0: treatment plans removed
    thread = { planObjectiveCount: ids.length, addressedCount: ids.filter((i) => linkedIds.has(i)).length };
  }
  const member = memberContext(req.db, patient, note.service_date);
  const errors = signErrors(note, { ...thread, ...member });
  // Late entry (AMPM 940 2.g/2.i): more than 48 hours after the service ended.
  const late = lateInfo(note);
  const lateReason = str(req.body.late_entry_reason).slice(0, 2000);
  if (late.late && member.ahcccs && !lateReason) {
    errors.late_entry_reason = `This note is being signed more than ${LATE_HOURS} hours after the service. Enter a late entry reason (AMPM 940).`;
  }
  // Cloned documentation (AMPM 940 2.h; edit MD435): blocks AHCCCS members, warns otherwise.
  const clone = findClone(req.db, note);
  if (clone && member.ahcccs) errors.clone = cloneMessage(clone);
  const pw = typeof req.body.password === "string" ? req.body.password : "";
  const stored = req.db.prepare("SELECT password_hash FROM users WHERE id = ?").get(req.user.id);
  if (!pw || !stored || !verifyPassword(pw, stored.password_hash)) {
    errors.password = "Password is incorrect. Re-enter your password to sign.";
    audit(req, "sign_failed", "note", note.id, patient.id, "password");
  }
  if (Object.keys(errors).length) {
    if (!errors.password) audit(req, "sign_failed", "note", note.id, patient.id, errors.clone ? "cloned" : "incomplete");
    return renderNote(req, res, loaded, { signErrs: errors, status: 400, lateReason });
  }
  const c = parseContent(note);
  if (late.late) Object.assign(c, { late_entry: true, late_entry_reason: lateReason, late_entry_hours: late.hours });
  const r = req.db.prepare(
    `UPDATE notes SET status = 'signed', signed_at = datetime('now'), signed_by = ?, updated_at = datetime('now'),
       content = CASE WHEN ? THEN json_set(?, '$.late_entry_at', datetime('now')) ELSE content END
     WHERE id = ? AND author_id = ? AND status = 'draft'`).run(req.user.id, late.late ? 1 : 0, JSON.stringify(c), note.id, req.user.id);
  if (r.changes !== 1) return deny(req, res, "This note is already signed.");
  const author = req.db.prepare("SELECT * FROM users WHERE id = ?").get(req.user.id);
  if (supervision.requiresCosign(author) && !supervision.NO_COSIGN_TYPES.includes(note.type)) {
    req.db.prepare(`UPDATE notes SET cosign_required = 1, cosign_due_at = datetime('now', ?) WHERE id = ?`)
      .run(`+${supervision.COSIGN_HOURS()} hours`, note.id);
    req.flash("info", `Sent to your supervisor for co-signature (due within ${supervision.COSIGN_HOURS()} hours).`);
  }
  audit(req, "sign", "note", note.id, patient.id, [late.late ? "late entry" : "", clone ? `similar to note ${clone.note_id}` : ""].filter(Boolean).join("; ") || null);
  req.flash("success", "Note signed.");
  if (late.late && !lateReason) req.flash("warn", "Signed as a late entry without a reason. Add an addendum explaining the delay.");
  if (clone) req.flash("warn", `Possible cloned note: ${cloneMessage(clone)}`);
  res.redirect(`/ehr/notes/${note.id}`);
});

router.post("/notes/:noteId/cosign", requirePerm("clinical:write"), (req, res) => {
  const loaded = loadNote(req, res);
  if (!loaded) return;
  const { note, patient } = loaded;
  const cs = cosignStatus(req.db, note);
  if (!cs.required) return deny(req, res, "This note doesn't need a co-signature.");
  if (cs.cosigned) return deny(req, res, "This note is already co-signed.");
  if (req.user.id === note.signed_by) return deny(req, res, "A different, licensed clinician must co-sign.");
  if (cs.general) {
    const author = req.db.prepare("SELECT * FROM users WHERE id = ?").get(note.author_id);
    if (!supervision.mayCosign(req.user, author)) return deny(req, res, "Only the clinician's assigned supervisor (or an administrator) can co-sign this note.");
  } else if (!isLicensed(req.user.credentials)) return deny(req, res, "Only a licensed BHP can co-sign an assessment.");
  const pw = typeof req.body.password === "string" ? req.body.password : "";
  const stored = req.db.prepare("SELECT password_hash FROM users WHERE id = ?").get(req.user.id);
  if (!pw || !stored || !verifyPassword(pw, stored.password_hash)) {
    audit(req, "cosign_failed", "note", note.id, patient.id, "password");
    return renderNote(req, res, loaded, { signErrs: { cosign: "Password is incorrect. Re-enter your password to co-sign." }, status: 400 });
  }
  const comment = str(req.body.comment).slice(0, 2000);
  if (cs.general) {
    req.db.prepare("UPDATE notes SET cosigned_by = ?, cosigned_at = datetime('now') WHERE id = ? AND cosigned_at IS NULL").run(req.user.id, note.id);
    if (comment) req.db.prepare("INSERT INTO note_addenda (note_id, author_id, content) VALUES (?, ?, ?)").run(note.id, req.user.id, `Supervisor comment: ${comment}`);
  } else {
    req.db.prepare("INSERT INTO note_addenda (note_id, author_id, content) VALUES (?, ?, ?)")
      .run(note.id, req.user.id, `${COSIGN_PREFIX}: reviewed and agree with this assessment.${comment ? ` ${comment}` : ""}`);
  }
  audit(req, "cosign", "note", note.id, patient.id);
  req.flash("success", "Note co-signed.");
  res.redirect(`/ehr/notes/${note.id}`);
});

router.post("/notes/:noteId/addenda", requirePerm("clinical:write"), (req, res) => {
  const loaded = loadNote(req, res);
  if (!loaded) return;
  const { note, patient } = loaded;
  if (note.status !== "signed") return deny(req, res, "Addenda can only be added to signed notes. Edit the draft instead.");
  const content = str(req.body.content);
  if (!content) return renderNote(req, res, loaded, { addendumError: "Addendum text is required.", status: 400 });
  if (content.toLowerCase().startsWith(COSIGN_PREFIX.toLowerCase())) {
    return renderNote(req, res, loaded, { addendumError: "Use the co-sign action to co-sign an assessment.", status: 400, addendumText: content });
  }
  const id = tx(req.db, () => {
    const addId = Number(req.db.prepare("INSERT INTO note_addenda (note_id, author_id, content) VALUES (?, ?, ?)")
      .run(note.id, req.user.id, content).lastInsertRowid);
    audit(req, "addendum", "note", note.id, patient.id, `addendum ${addId}`);
    return addId;
  });
  void id;
  req.flash("success", "Addendum added.");
  res.redirect(`/ehr/notes/${note.id}`);
});

router.post("/notes/:noteId/delete", requirePerm("clinical:write"), (req, res) => {
  const loaded = loadNote(req, res);
  if (!loaded) return;
  const { note, patient } = loaded;
  if (note.author_id !== req.user.id) return deny(req, res, "Only the note's author can delete it.");
  if (note.status !== "draft") return deny(req, res, "Signed notes can't be deleted.");
  const r = req.db.prepare("DELETE FROM notes WHERE id = ? AND author_id = ? AND status = 'draft'").run(note.id, req.user.id);
  if (r.changes !== 1) return deny(req, res, "Signed notes can't be deleted.");
  audit(req, "delete", "note", note.id, patient.id);
  req.flash("success", "Draft deleted.");
  res.redirect(`/ehr/patients/${patient.id}/notes`);
});

module.exports = { router, reviewPanel, TYPES, PLAN_REQUIRED_TYPES, activePlan, signErrors, memberContext, findClone, lateInfo, cosignStatus,
  sessionMinutes, fieldsFor, needsCosign, COSIGN_PREFIX };
