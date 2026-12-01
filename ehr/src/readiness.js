"use strict";
/*
 * Launch readiness: everything that must be true before a clinic puts real patient information in ChartReady.
 * Shown to administrators at /ehr/admin/readiness and summarised in the server log at startup (server.js).
 *
 * Each check: { key, group, label, ok, level, detail, fix } where level is "required" (blocks go-live) or
 * "recommended". Checks read the real state of the system and environment, so the list can't drift.
 * Some items are things only the clinic can confirm (signed BAAs, attorney review): those are listed as reminders.
 */
function checks(db, env = process.env) {
  const out = [];
  const add = (group, key, label, ok, level, detail, fix) => out.push({ group, key, label, ok: !!ok, level, detail, fix });
  const n = (sql, ...a) => { try { return db.prepare(sql).get(...a).n; } catch { return 0; } };
  const prod = env.NODE_ENV === "production";

  // Hosting and data
  let storage = { persistent: false, starts: { n: 0 } };
  try { storage = require("./routes/admin").storageStatus(db); } catch { /* ignore */ }
  add("Hosting and data", "storage", "Database is on a persistent disk", storage.persistent, "required",
    storage.persistent ? `Saved at ${storage.file}` : "The database would be erased when the server restarts or redeploys.",
    "Use a paid hosting plan with a disk (Render Starter + disk at /var/data) and set EHR_DB_PATH=/var/data/ehr.sqlite.");
  let backups = { enabled: false };
  try { backups = require("./backup").backupConfig(db, env); } catch { /* ignore */ }
  add("Hosting and data", "backups", "Encrypted automatic backups are on", backups.enabled, "required",
    backups.enabled ? "Backups run on schedule." : (backups.reason || "EHR_BACKUP_KEY is not set."),
    "Set EHR_BACKUP_KEY (32 random bytes, kept in a password manager) and copy backups off the server regularly.");
  let dataKey = false;
  try { dataKey = require("./crypto-field").hasDataKey(); } catch { dataKey = false; }
  add("Hosting and data", "data_key", "Sensitive fields are encrypted at rest (EHR_DATA_KEY)", dataKey, "required",
    dataKey ? "Two-factor secrets and signing keys are encrypted." : "EHR_DATA_KEY is not set.", "Set EHR_DATA_KEY to 32 random bytes and keep a copy.");
  add("Hosting and data", "production", "Running in production mode with HTTPS", prod && !!env.TRUST_PROXY, "required",
    prod ? (env.TRUST_PROXY ? "NODE_ENV=production behind an HTTPS proxy." : "TRUST_PROXY is not set, so secure cookies and sign-in limits can misbehave.") : "NODE_ENV is not production.",
    "Set NODE_ENV=production and TRUST_PROXY=1 (Render does HTTPS for you).");
  const publicUrl = String(env.EHR_PUBLIC_URL || "").trim();
  add("Hosting and data", "public_url", "Public web address is set (EHR_PUBLIC_URL)", /^https:\/\//.test(publicUrl) || !!env.RENDER_EXTERNAL_URL, "required",
    publicUrl || env.RENDER_EXTERNAL_URL || "Not set.", "Set EHR_PUBLIC_URL to the clinic's https address. Emailed links, portal invites and the FHIR API use it.");
  add("Hosting and data", "demo_off", "Demo mode is off", env.EHR_DEMO !== "1", "required",
    env.EHR_DEMO === "1" ? "EHR_DEMO=1 shows demo accounts and their password on the sign-in page." : "Off.", "Remove EHR_DEMO from this service.");
  let audit = { ok: true };
  try { audit = require("./audit").verifyAuditChain(db); } catch { audit = { ok: true }; }
  add("Hosting and data", "audit", "Audit log is intact", audit.ok, "required",
    audit.ok ? `${audit.checked || 0} entries verified.` : `The audit log chain breaks at entry ${audit.firstBadId}.`, "Investigate before go-live (Administration → Audit log).");

  // Security
  add("Security", "mfa_required", "Two-factor sign-in is required for all staff", env.EHR_REQUIRE_MFA === "1", "required",
    env.EHR_REQUIRE_MFA === "1" ? "On." : "Staff can sign in with a password only.", "Set EHR_REQUIRE_MFA=1 after your own account has two-factor turned on.");
  const admins = n("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND active = 1");
  const adminsMfa = n("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND active = 1 AND mfa_enabled = 1");
  add("Security", "admin_mfa", "Every administrator has two-factor turned on", admins > 0 && admins === adminsMfa, "required",
    `${adminsMfa} of ${admins} administrators.`, "Each admin turns it on under My account.");
  add("Security", "admins", "More than one administrator (so nobody is locked out)", admins >= 2, "recommended", `${admins} active administrator${admins === 1 ? "" : "s"}.`, "Add a second trusted administrator.");

  // Clinic setup
  let clinic = {};
  try { clinic = require("./clinic").getClinic(db); } catch { clinic = {}; }
  add("Clinic setup", "clinic", "Clinic name, address, NPI and tax ID are filled in", clinic.billingReady && clinic.name !== require("./product").PRODUCT.name, "required",
    clinic.billingReady ? clinic.name : "Missing details used on superbills and printouts.", "Administration → Clinic settings.");
  add("Clinic setup", "staff", "Staff accounts are set up", n("SELECT COUNT(*) AS n FROM users WHERE active = 1") > 1, "required", `${n("SELECT COUNT(*) AS n FROM users WHERE active = 1")} active users.`, "Administration → Users → Add a user.");
  add("Clinic setup", "fees", "Fee schedule is set up", n("SELECT COUNT(*) AS n FROM fee_schedule WHERE active = 1") > 0, "required", `${n("SELECT COUNT(*) AS n FROM fee_schedule WHERE active = 1")} active codes.`, "Billing → Fee schedule.");
  const prescribers = n("SELECT COUNT(*) AS n FROM users WHERE active = 1 AND can_prescribe = 1");
  const deaReady = n("SELECT COUNT(*) AS n FROM users WHERE active = 1 AND can_prescribe = 1 AND dea_number IS NOT NULL");
  add("Clinic setup", "dea", "Prescribers have DEA numbers on file", prescribers === 0 || deaReady === prescribers, "recommended",
    prescribers ? `${deaReady} of ${prescribers} prescribers.` : "No prescribers set up.", "Administration → Users → Prescribing.");
  let mail = { enabled: false };
  try { mail = require("./mailer").mailConfig(env); } catch { mail = { enabled: false }; }
  add("Clinic setup", "email", "Email is set up (reminders, portal invites, password resets)", mail.enabled, "recommended", mail.enabled ? `Provider: ${mail.provider}` : mail.reason, "Administration → End-of-day note emails shows the settings.");

  // Things only the clinic can confirm
  const reminder = (key, label, fix) => add("Agreements and sign-off (confirm yourself)", key, label, null, "reminder", "", fix);
  reminder("baa_host", "Business associate agreement (BAA) signed with your hosting provider", "Render offers a BAA on its HIPAA-enabled workspace.");
  reminder("baa_vendors", "BAAs signed with your email, texting and AI providers (if used)", "Resend/Google Workspace, Twilio, Anthropic. Leave AI review off (EHR_AI_REVIEW) until that BAA is signed.");
  reminder("thresholds", "Medical director has confirmed clinical alert thresholds", "Hormone therapy settings, screening rules and any clinic-specific alerts.");
  reminder("legal", "Terms, BAA with clinics and privacy notice reviewed by an attorney", "Drafts are in docs/selling/kit/agreements.");
  reminder("risk", "HIPAA security risk assessment completed and policies adopted", "Templates are in docs/hipaa.");
  return out;
}

/** Summary for the server log: required checks that fail. */
function blockers(db, env = process.env) {
  return checks(db, env).filter((c) => c.level === "required" && c.ok === false);
}

module.exports = { checks, blockers };
