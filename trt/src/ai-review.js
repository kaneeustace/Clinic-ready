"use strict";
/*
 * Insurance / medical-necessity documentation review for TRT and men's health notes.
 *
 * Two layers, both advisory (nothing is changed automatically):
 *   1. ruleChecks(): deterministic checks that always run (dose changes vs recent labs, hematocrit and PSA follow-up,
 *      E/M support, injection documentation, telehealth modifiers, diagnosis, wording).
 *   2. aiReview(): Claude reviews the note text against payer documentation expectations and returns
 *      structured findings. Runs only when EHR_AI_REVIEW=1 and Anthropic credentials are configured.
 *
 * PHI: the AI step sends note text to Anthropic. Only enable it once the practice has a BAA with Anthropic
 * that covers this use (see docs/hipaa/policies/vendor-and-baa-management.md). Names, DOB, MRN and contact
 * details are never sent as structured fields, and scrubIdentifiers() replaces any of them a clinician typed into
 * the note text before the request is built.
 */
const AnthropicSDK = require("@anthropic-ai/sdk");
const Anthropic = AnthropicSDK.default || AnthropicSDK;

const MODEL = process.env.EHR_AI_MODEL || "claude-opus-5-5";

/* ------------------------------------------------------------------ */
/* Context                                                            */
/* ------------------------------------------------------------------ */
const minutesBetween = (a, b) => {
  if (!/^\d\d:\d\d$/.test(a || "") || !/^\d\d:\d\d$/.test(b || "")) return null;
  const [h1, m1] = a.split(":").map(Number);
  const [h2, m2] = b.split(":").map(Number);
  return h2 * 60 + m2 - (h1 * 60 + m1);
};
const LAB_KEYS = ["total_t", "free_t", "estradiol", "hematocrit", "hemoglobin", "psa", "lh", "fsh"];

/** Gather what an auditor would look at alongside the note (no direct identifiers). */
function buildContext(db, note) {
  const content = safeJson(note.content);
  const appt = note.appointment_id ? db.prepare("SELECT type, modality, start_at, end_at FROM appointments WHERE id = ?").get(note.appointment_id) : null;
  const charges = db.prepare(`SELECT cpt_code, modifier, units, diagnosis_codes, pos, minutes FROM charges
    WHERE (appointment_id = ? OR note_id = ?) AND status <> 'void' ORDER BY id`).all(note.appointment_id || -1, note.id);
  const diagnoses = db.prepare("SELECT icd10_code, description, is_primary FROM diagnoses WHERE patient_id = ? AND status = 'active' ORDER BY is_primary DESC")
    .all(note.patient_id);
  const upTo = note.service_date || "9999-12-31";
  const labs = db.prepare(`SELECT drawn_on, timing, ${LAB_KEYS.join(", ")} FROM trt_labs WHERE patient_id = ? AND drawn_on <= ?
    ORDER BY drawn_on DESC, id DESC LIMIT 12`).all(note.patient_id, upTo);
  const prog = db.prepare("SELECT status, medication, dose_mg, route, frequency_days, start_date FROM trt_programs WHERE patient_id = ?").get(note.patient_id);
  db.prepare("INSERT OR IGNORE INTO trt_settings (id) VALUES (1)").run();
  const s = db.prepare("SELECT hct_max, psa_max, psa_rise, t_low, t_high FROM trt_settings WHERE id = 1").get();
  return {
    note_type: note.type,
    format: note.format,
    service_date: note.service_date,
    session_minutes: minutesBetween(content.session_start, content.session_end),
    appointment: appt ? { type: appt.type, modality: appt.modality, scheduled_minutes: minutesBetween(appt.start_at.slice(11, 16), appt.end_at.slice(11, 16)) } : null,
    charges: charges.map((c) => ({ cpt: c.cpt_code, modifier: c.modifier, units: c.units, diagnosis_codes: c.diagnosis_codes, pos: c.pos, minutes: c.minutes })),
    diagnoses: diagnoses.map((d) => ({ code: d.icd10_code, description: d.description, primary: !!d.is_primary })),
    trt_program: prog ? { status: prog.status, medication: prog.medication, dose_mg: prog.dose_mg, route: prog.route, frequency_days: prog.frequency_days, start_date: prog.start_date } : null,
    labs: labs.map((l) => Object.fromEntries(Object.entries(l).filter(([, v]) => v != null))),
    thresholds: s,
    content,
  };
}

function safeJson(s) {
  try { return JSON.parse(s || "{}") || {}; } catch { return {}; }
}

/**
 * Replace the patient's direct identifiers (names, MRN, date of birth, phone, email) wherever they appear in the
 * context's text with placeholders, so typed identifiers never reach the AI reviewer.
 */
function scrubIdentifiers(ctx, patient) {
  if (!patient) return ctx;
  const esc = (x) => String(x).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pairs = [];
  for (const k of ["first_name", "last_name", "preferred_name"]) if (patient[k] && String(patient[k]).trim().length >= 2) pairs.push([new RegExp(`\\b${esc(String(patient[k]).trim())}\\b`, "gi"), "[patient]"]);
  if (patient.mrn) pairs.push([new RegExp(esc(patient.mrn), "gi"), "[MRN]"]);
  if (patient.email) pairs.push([new RegExp(esc(patient.email), "gi"), "[email]"]);
  if (patient.dob) {
    const [y, m, d] = String(patient.dob).slice(0, 10).split("-");
    pairs.push([new RegExp(esc(String(patient.dob).slice(0, 10)), "g"), "[DOB]"]);
    if (y && m && d) pairs.push([new RegExp(`\\b0?${Number(m)}/0?${Number(d)}/(${y}|${y.slice(2)})\\b`, "g"), "[DOB]"]);
  }
  const digits = String(patient.phone || "").replace(/\D/g, "");
  if (digits.length >= 7) pairs.push([new RegExp(digits.slice(-10).split("").map(esc).join("[\\s().-]*"), "g"), "[phone]"]);
  const clean = (v) => {
    if (typeof v === "string") return pairs.reduce((acc, [re, rep]) => acc.replace(re, rep), v);
    if (Array.isArray(v)) return v.map(clean);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clean(x)]));
    return v;
  };
  return clean(ctx);
}

/* ------------------------------------------------------------------ */
/* Rule checks (always on)                                            */
/* ------------------------------------------------------------------ */
/** CMS 2021 E/M total-time minimums (office/outpatient). MDM can also support the level; time is the checkable part. */
const EM_TIME = { "99202": 15, "99203": 30, "99204": 45, "99205": 60, "99212": 10, "99213": 20, "99214": 30, "99215": 40 };
const NEW_PATIENT_EM = /^9920[2-5]$/;
const TELEHEALTH_MODS = ["95", "93", "GT", "FQ"];
const RECENT_T_DAYS = 120;
const VAGUE = [/\bdoing (well|fine|ok(ay)?)\b/i, /\bpatient is (fine|good|ok(ay)?)\b/i, /\bno (new )?(issues|complaints|changes)\b/i,
  /\bstable,? continue\b/i, /\bf\/u prn\b/i, /\bsee (above|previous)\b/i, /\bsame as last( visit)?\b/i];
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 864e5);
const modsOf = (m) => String(m || "").toUpperCase().split(/[\s,;:/]+/).filter(Boolean);
const num = (v) => (v === "" || v == null || !Number.isFinite(Number(v)) ? null : Number(v));
const list = (v) => (Array.isArray(v) ? v : v ? [String(v)] : []);

function finding(severity, category, issue, suggestion) {
  return { severity, category, issue, suggestion, source: "rule" };
}

/** Latest value of a lab: the trt_labs row, else the value typed into the note. */
function latestLab(ctx, key) {
  const row = (ctx.labs || []).find((l) => l[key] != null);
  if (row) return { value: row[key], drawn_on: row.drawn_on };
  const typed = num((ctx.content || {})[key]);
  return typed == null ? null : { value: typed, drawn_on: null };
}

function ruleChecks(ctx) {
  const out = [];
  const c = ctx.content || {};
  const s = ctx.thresholds || { hct_max: 54, psa_max: 4, psa_rise: 1.4 };
  const text = Object.values(c).flatMap((v) => (typeof v === "string" ? [v] : Array.isArray(v) ? v.map(String) : [])).join("\n");
  const planText = [c.plan, c.dose_reason, c.plan_notes, c.action_details, c.assessment, c.interpretation].filter(Boolean).join("\n");
  const labsOrdered = list(c.labs_ordered);
  const actions = list(c.actions).concat(c.actions_other ? [c.actions_other] : []);
  const doseChanged = c.dose_action === "adjust" || (ctx.note_type === "lab_review" && actions.some((a) => /dose change/i.test(a)));

  // 1. Dose change without a recent testosterone level.
  if (doseChanged) {
    const tt = (ctx.labs || []).find((l) => l.total_t != null);
    const recent = tt && ctx.service_date && daysBetween(tt.drawn_on, ctx.service_date) <= RECENT_T_DAYS;
    if (!recent) {
      out.push(finding("high", "Medical necessity", tt ? `The dose was changed, but the latest total testosterone is from ${tt.drawn_on} (more than ${RECENT_T_DAYS} days before the visit).`
        : "The dose was changed, but no total testosterone level is on file.",
      "Document a recent total testosterone level (and its timing) that supports the dose change, or explain the clinical reason."));
    }
  }
  // 2. Hematocrit over the threshold with no action documented.
  const hct = latestLab(ctx, "hematocrit");
  if (hct && hct.value > s.hct_max && ["trt_visit", "lab_review", "injection", "visit"].includes(ctx.note_type)) {
    const acted = ["adjust", "hold", "stop"].includes(c.dose_action) || labsOrdered.some((x) => /hematocrit|CBC/i.test(x))
      || actions.some((a) => /dose change|hold|phlebotomy|repeat/i.test(a)) || /phlebotom|blood donat|therapeutic donat|hold|reduc|lower(ed)? (the )?dose|hematolog/i.test(planText);
    if (!acted) {
      out.push(finding("high", "Risk", `Hematocrit ${hct.value}% is above the clinic's ${s.hct_max}% threshold, but the note documents no action.`,
        "Document the response: dose reduction or hold, phlebotomy or donation referral, repeat CBC, or why no change is safe."));
    }
  }
  // 3. PSA rise (or PSA over the threshold) with no plan.
  const psaRows = (ctx.labs || []).filter((l) => l.psa != null);
  let psaIssue = null;
  if (psaRows.length) {
    const latest = psaRows[0];
    const earlier = psaRows.filter((l) => l.drawn_on < latest.drawn_on && daysBetween(l.drawn_on, latest.drawn_on) <= 365);
    const base = earlier.length ? earlier[earlier.length - 1] : null;
    if (base && latest.psa - base.psa > s.psa_rise) psaIssue = `PSA rose ${Math.round((latest.psa - base.psa) * 100) / 100} ng/mL within 12 months (more than ${s.psa_rise})`;
    else if (latest.psa > s.psa_max) psaIssue = `PSA ${latest.psa} ng/mL is above ${s.psa_max}`;
  } else if (num(c.psa) != null && num(c.psa) > s.psa_max) psaIssue = `PSA ${num(c.psa)} ng/mL is above ${s.psa_max}`;
  if (psaIssue && ["trt_visit", "lab_review", "visit"].includes(ctx.note_type)) {
    const planned = labsOrdered.some((x) => /PSA/i.test(x)) || actions.some((a) => /urology|repeat/i.test(a)) || /urolog|repeat (the )?psa|recheck (the )?psa|psa (in|again)|biopsy|DRE/i.test(planText);
    if (!planned) {
      out.push(finding("high", "Risk", `${psaIssue}, but the note has no plan for it.`,
        "Document the plan: repeat PSA, urology referral, or why it isn't needed (e.g. a confirmed lab error)."));
    }
  }
  // 4. E/M code not supported by the note.
  for (const ch of ctx.charges || []) {
    const min = EM_TIME[ch.cpt];
    if (!min) continue;
    if (!String(c.assessment || "").trim()) {
      out.push(finding("high", "Coding", `E/M code ${ch.cpt} is billed, but the note has no assessment.`, "Document the assessment and medical decision making that support the level billed."));
    } else if (ctx.session_minutes != null && ctx.session_minutes < min && String(c.assessment || "").trim().split(/\s+/).length < 15) {
      out.push(finding("medium", "Coding", `E/M code ${ch.cpt} needs ${min}+ minutes when billed on time, but the note documents ${ctx.session_minutes} minutes and a brief assessment.`,
        "Bill the level the documented time or medical decision making supports, or document the MDM (problems, data reviewed, risk) behind this level."));
    }
    if (NEW_PATIENT_EM.test(ch.cpt) && ctx.note_type === "trt_visit") {
      out.push(finding("medium", "Coding", `New-patient code ${ch.cpt} is billed on a follow-up TRT visit note.`, "Use an established-patient code (99212–99215) unless the patient is new to the practice."));
    }
  }
  // 5. Injection note missing lot, dose or site.
  if (ctx.note_type === "injection") {
    const missing = [!String(c.lot_id || c.lot || "").trim() && "lot", num(c.dose_mg) == null && "dose", !String(c.site || "").trim() && "site"].filter(Boolean);
    if (missing.length) {
      out.push(finding("high", "Other", `The injection note is missing the ${missing.join(", ")}.`,
        "Record the lot, dose (mg) and injection site; payers and the controlled-substance record need all three."));
    }
  }
  // 6. Telehealth visit billed without a telehealth modifier.
  if (ctx.appointment && ctx.appointment.modality === "telehealth") {
    for (const ch of ctx.charges || []) {
      if (!modsOf(ch.modifier).some((m) => TELEHEALTH_MODS.includes(m))) {
        out.push(finding("medium", "Coding", `Telehealth visit billed as ${ch.cpt} without a telehealth modifier.`, "Add modifier 95 (or the payer's required modifier) and the place-of-service code."));
      }
    }
  }
  if (!(ctx.diagnoses || []).length && !String(c.diagnosis || "").trim()) {
    out.push(finding("high", "Diagnosis", "The patient has no active diagnosis.", "Add the diagnosis that justifies the service (e.g. E29.1, E23.0)."));
  }
  const vague = VAGUE.filter((re) => re.test(text)).map((re) => text.match(re)[0]);
  if (vague.length) {
    out.push(finding("low", "Specificity", `Vague phrasing that auditors flag: "${[...new Set(vague)].join('", "')}".`, "Replace with symptoms, scores, exam findings and lab values."));
  }
  if (c.late_entry && !String(c.late_entry_reason || "").trim()) {
    out.push(finding("medium", "Other", "The note was signed as a late entry (more than 48 hours after the visit) without a reason.", "Add an addendum giving the reason for the late entry."));
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* AI review                                                          */
/* ------------------------------------------------------------------ */
const FINDINGS_SCHEMA = {
  type: "object",
  properties: {
    summary: { type: "string" },
    findings: {
      type: "array",
      items: {
        type: "object",
        properties: {
          severity: { type: "string", enum: ["high", "medium", "low"] },
          category: { type: "string", enum: ["Medical necessity", "Monitoring", "Response to treatment", "Risk", "Time", "Coding", "Diagnosis", "Specificity", "Other"] },
          issue: { type: "string" },
          suggestion: { type: "string" },
          quote: { type: "string" },
        },
        required: ["severity", "category", "issue", "suggestion", "quote"],
        additionalProperties: false,
      },
    },
  },
  required: ["summary", "findings"],
  additionalProperties: false,
};

const SYSTEM_PROMPT = `You review outpatient testosterone replacement therapy (TRT) and men's health documentation the way a payer auditor does (Medicare, Medicaid and commercial payer documentation standards, and E/M coding rules). You receive one clinical note as JSON (its sections plus billing, recent labs, the TRT program and the clinic's lab alert thresholds) and report what would put the claim at risk or weaken the record.

Check for: medical necessity (symptoms of hypogonadism and confirmed low morning testosterone for starting therapy; the diagnosis supported by the note); monitoring and safety (hematocrit, PSA, estradiol and testosterone levels reviewed, and an action documented when a value is outside the thresholds); dose decisions tied to labs and symptoms; contraindications and consent for new starts; injection documentation (medication, lot, dose, route, site, tolerance); E/M level supported by documented time or medical decision making; telehealth modifiers; and vague or boilerplate language. Report only problems you can point to in this note or its context, each with a concrete fix the clinician can make. Quote the relevant text in "quote" when there is one, otherwise leave it empty. Do not invent clinical facts, do not rewrite the note, do not make dosing decisions, and do not give legal or billing guarantees. If the note is well documented, say so in the summary and return few or no findings. Keep each issue and suggestion to one or two sentences.`;

let clientOverride = null;
/** Tests can inject a fake client: setClient({ beta: { messages: { create: async () => response } } }). */
function setClient(c) { clientOverride = c; }

/** EHR_AI_REVIEW accepts 1 / true / yes / on (any case, surrounding spaces ignored). */
const aiFlagOn = (env = process.env) => /^(1|true|yes|on)$/i.test(String(env.EHR_AI_REVIEW ?? "").trim());

function aiConfigured() {
  if (clientOverride) return true;
  return aiFlagOn() && !!(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN || "").trim();
}

function makeClient(timeout = 120_000) {
  // Personal Console keys (sk-ant-usr-...) that span several workspaces must name one.
  const workspace = process.env.ANTHROPIC_WORKSPACE_ID;
  return clientOverride || new Anthropic({ timeout, maxRetries: 2,
    ...(workspace ? { defaultHeaders: { "anthropic-workspace-id": workspace } } : {}) });
}

/** Plain-language reason an API call failed (no secrets). */
function explainError(err) {
  const status = err && err.status;
  const msg = String((err && err.message) || "");
  return /credit balance/i.test(msg) ? "The Anthropic account has no API credits. Add credits under Settings → Billing in the Claude Console."
    : /workspace/i.test(msg) ? "The API key needs a workspace. Set ANTHROPIC_WORKSPACE_ID in the hosting settings."
    : status === 429 ? "The AI reviewer is busy (rate limited). Try again in a minute."
    : status === 401 || status === 403 ? "The AI reviewer isn't authorized. Check the Anthropic API key in the hosting settings."
    : status === 404 ? "The AI model wasn't found for this API key. Check that the key's workspace has access to the model."
    : "The AI reviewer couldn't be reached.";
}

/** Status for the admin page: what's configured, without revealing secrets. */
function aiStatus(env = process.env) {
  const key = env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN || "";
  const raw = env.EHR_AI_REVIEW;
  return { flag: aiFlagOn(env), flagRaw: raw === undefined ? null : String(raw).slice(0, 20), hasKey: !!key.trim(), keyKind: key.startsWith("sk-ant-usr-") ? "personal Console key" : key.startsWith("sk-ant-api") ? "API key" : key ? "key" : "",
    workspace: !!env.ANTHROPIC_WORKSPACE_ID, enabled: aiConfigured(), model: MODEL };
}

/** Tiny round trip with no patient data, to prove the key, credits and network work. */
async function testConnection() {
  if (!aiConfigured()) return { ok: false, error: "AI review is off (needs EHR_AI_REVIEW=1 and ANTHROPIC_API_KEY)." };
  const started = Date.now();
  try {
    const r = await makeClient(30_000).beta.messages.create({
      model: MODEL, max_tokens: 16, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default",
      messages: [{ role: "user", content: "Connection test. Reply with the single word OK." }],
    });
    const text = (r.content || []).filter((b) => b.type === "text").map((b) => b.text).join("").trim();
    return { ok: true, model: r.model, reply: text.slice(0, 40), ms: Date.now() - started };
  } catch (err) {
    console.error("AI connection test failed:", err && err.status, err && err.message);
    return { ok: false, error: explainError(err), status: err && err.status };
  }
}

async function aiReview(ctx) {
  const client = makeClient();
  const response = await client.beta.messages.create({
    model: MODEL,
    max_tokens: 16000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: { effort: "high", format: { type: "json_schema", schema: FINDINGS_SCHEMA } },
    system: SYSTEM_PROMPT,
    messages: [{ role: "user", content: `Review this note.\n\n${JSON.stringify(ctx, null, 2)}` }],
  });
  if (response.stop_reason === "refusal") {
    return { ok: false, error: "The AI reviewer declined this request. The rule-based checks above still apply." };
  }
  if (response.stop_reason === "max_tokens") {
    return { ok: false, error: "The AI review was cut off before finishing. Try again." };
  }
  const text = response.content.filter((b) => b.type === "text").map((b) => b.text).join("");
  let parsed;
  try { parsed = JSON.parse(text); } catch { return { ok: false, error: "The AI review returned an unreadable result. Try again." }; }
  const findings = (parsed.findings || []).map((f) => ({ ...f, source: "ai" }));
  return { ok: true, summary: String(parsed.summary || ""), findings, model: response.model };
}

const PDF_PAYERS = {
  commercial: "a commercial insurance plan",
  medicare: "Medicare (apply Medicare documentation and E/M requirements)",
  medicaid: "a state Medicaid plan",
  cash: "a self-pay (cash) visit: review it for clinical documentation quality and safety monitoring rather than claim risk",
};

/**
 * Review an uploaded PDF note (e.g. written in another system or scanned from paper). AI only: rule-based checks
 * need the EHR's structured fields. The PDF is sent to the model and not stored. Never throws.
 */
async function reviewPdf({ data, payer = "commercial", noteType = "", context = "" }) {
  if (!aiConfigured()) return { ok: false, skipped: true };
  const payerText = PDF_PAYERS[payer] || PDF_PAYERS.commercial;
  const system = SYSTEM_PROMPT.replace("You receive one clinical note as JSON (its sections plus billing, recent labs, the TRT program and the clinic's lab alert thresholds)",
    "You receive one clinical note as a PDF document, possibly scanned, handwritten or exported from another system")
    + `\n\nIf the PDF is not a clinical note, or it is unreadable, say so in the summary and return no findings. If it contains several notes, review each and say which note each finding is about.`;
  const ask = [`Review this note for ${payerText}.`, noteType ? `The clinician says the note type is: ${noteType}.` : "", context ? `Additional context from the clinician: ${context}` : ""].filter(Boolean).join(" ");
  try {
    const response = await makeClient(180_000).beta.messages.create({
      model: MODEL,
      max_tokens: 16000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: { effort: "high", format: { type: "json_schema", schema: FINDINGS_SCHEMA } },
      system,
      messages: [{ role: "user", content: [
        { type: "document", source: { type: "base64", media_type: "application/pdf", data } },
        { type: "text", text: ask },
      ] }],
    });
    if (response.stop_reason === "refusal") return { ok: false, error: "The AI reviewer declined this document." };
    if (response.stop_reason === "max_tokens") return { ok: false, error: "The AI review was cut off before finishing. Try a shorter PDF." };
    const text = response.content.filter((b) => b.type === "text").map((b) => b.text).join("");
    let parsed;
    try { parsed = JSON.parse(text); } catch { return { ok: false, error: "The AI review returned an unreadable result. Try again." }; }
    return { ok: true, summary: String(parsed.summary || ""), findings: (parsed.findings || []).map((f) => ({ ...f, source: "ai" })), model: response.model };
  } catch (err) {
    console.error("AI PDF review failed:", (err && err.status) || "", err && err.message);
    const msg = String((err && err.message) || "");
    return { ok: false, error: /pdf|document|page/i.test(msg) && err.status === 400 && !/credit/i.test(msg)
      ? "The PDF couldn't be read (it may be password-protected, damaged or over 100 pages)." : explainError(err) };
  }
}

/** Run both layers. Never throws: AI failures come back as { ai: { ok: false, error } }. */
async function reviewNote(db, note) {
  const ctx = buildContext(db, note);
  const rules = ruleChecks(ctx);
  let ai = { ok: false, skipped: true };
  if (aiConfigured()) {
    try {
      const patient = db.prepare("SELECT first_name, last_name, preferred_name, mrn, dob, phone, email FROM patients WHERE id = ?").get(note.patient_id);
      ai = await aiReview(scrubIdentifiers(ctx, patient));
    } catch (err) {
      const e = explainError(err);
      ai = { ok: false, error: e === "The AI reviewer couldn't be reached." ? `${e} The rule-based checks above still apply.` : e };
      console.error("AI note review failed:", (err && err.status) || "", err && err.message);
    }
  }
  return { rules, ai, ctx };
}

module.exports = { reviewNote, reviewPdf, PDF_PAYERS, testConnection, aiStatus, explainError, ruleChecks, buildContext, scrubIdentifiers, aiConfigured, setClient,
  FINDINGS_SCHEMA, EM_TIME, MODEL, SYSTEM_PROMPT };
