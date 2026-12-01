"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

/**
 * Open (and migrate) the database. Pass ':memory:' for tests.
 * Usage in routes: req.db.prepare(sql).get(...)/.all(...)/.run(...)
 */
function openDb(file) {
  if (file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec("PRAGMA foreign_keys = ON;");
  if (file !== ":memory:") db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;");
  const schema = fs.readFileSync(path.join(__dirname, "schema.sql"), "utf8");
  db.exec(schema);
  migrate(db, schema);
  require("./clinic").ensureClinic(db);
  return db;
}

/**
 * Upgrade older databases in place. SQLite can't ALTER a CHECK constraint, so a table
 * whose constraint changed is rebuilt (the documented 12-step procedure, simplified).
 */
function migrate(db, schema) {
  // [table, marker that must appear `count` times in the current definition, indexes to recreate]
  // None yet: fresh product. Add [table, marker, count, indexes] entries when a CHECK changes.
  const REBUILDS = [];
  // Columns added after first release (ALTER TABLE ADD COLUMN is safe and instant in SQLite).
  const ADD_COLUMNS = {
    fhir_clients: [
      ["kind", "TEXT NOT NULL DEFAULT 'backend'"],   // backend (system) | smart (signs in a staff user)
      ["redirect_uris", "TEXT"],              // SMART apps: allowed redirect URIs, one per line
      ["public_client", "INTEGER NOT NULL DEFAULT 0"], // SMART public app (PKCE, no secret)
      ["jwks", "TEXT"],                       // public keys (JWK Set JSON) for private_key_jwt sign-in
    ],
    fhir_tokens: [
      ["user_id", "INTEGER REFERENCES users(id)"],   // SMART: the staff user who authorized the app
      ["patient_id", "INTEGER REFERENCES patients(id)"], // SMART: patient in context (patient/ scopes)
      ["portal_account_id", "INTEGER REFERENCES portal_accounts(id)"], // SMART: the client who connected the app
    ],
    clinic_settings: [
      ["trt_enabled", "INTEGER NOT NULL DEFAULT 0"],         // hormone therapy (TRT) module on/off (routes/trt.js)
      ["portal_notes", "INTEGER NOT NULL DEFAULT 1"],        // show signed visit notes to clients in the patient portal
    ],
    checkins: [
      ["quick", "INTEGER NOT NULL DEFAULT 0"],              // returning client: one-tap check-in (routes/checkin.js)
      ["link_sent_at", "TEXT"],                              // when the check-in link was emailed/texted automatically
      ["link_sent_via", "TEXT"],
      ["insurance_relation", "TEXT"],                        // client's relationship to the policyholder (options.SUBSCRIBER_RELATIONSHIPS)
    ],
    // HIPAA hardening (see docs/hipaa/)
    users: [
      ["can_prescribe", "INTEGER NOT NULL DEFAULT 0"],      // may write prescriptions (routes/rx.js)
      ["dea_number", "TEXT"],                                // needed for controlled substances
      ["dea_expires", "TEXT"],
      ["license_number", "TEXT"],                            // state prescriptive license
      ["license_state", "TEXT"],
      ["supervisor_id", "INTEGER REFERENCES users(id)"],  // clinical supervisor who co-signs this user's notes
      ["digest_email", "INTEGER NOT NULL DEFAULT 1"],      // end-of-day outstanding-notes email (src/digest.js)
      ["requires_cosign", "INTEGER"],         // 1 / 0 override; NULL = decide from credentials (src/supervision.js)
      ["education_level", "TEXT"],            // AHCCCS modifier HM/HN/HO/HP; derived from credentials when empty
      ["mfa_secret", "TEXT"],                 // base32 TOTP secret (encrypted at rest when EHR_DATA_KEY is set)
      ["mfa_enabled", "INTEGER NOT NULL DEFAULT 0"],
      ["mfa_recovery", "TEXT"],               // JSON array of sha256 hashes of one-time recovery codes
      ["mfa_enrolled_at", "TEXT"],
      ["password_changed_at", "TEXT"],
    ],
    sessions: [
      ["mfa_pending", "INTEGER NOT NULL DEFAULT 0"], // password accepted, second factor not yet verified
    ],
    // Demographics (race/ethnicity/language for US Core; ahcccs_id is dropped in the final integration pass)
    patients: [
      ["race", "TEXT"],                       // OMB race code (CDC race & ethnicity code set), 'multiple' or 'ASKU'
      ["ethnicity", "TEXT"],                  // OMB ethnicity code or 'ASKU'
      ["language", "TEXT"],                   // preferred language (BCP-47)
      ["ahcccs_id", "TEXT"],                  // AHCCCS member ID (e.g. A12345678)
      ["gender", "TEXT"],                     // AHCCCS expects gender in member demographics
    ],
    notes: [
      ["cosign_required", "INTEGER NOT NULL DEFAULT 0"],
      ["cosign_due_at", "TEXT"],              // UTC 'YYYY-MM-DD HH:MM:SS'
      ["cosigned_by", "INTEGER REFERENCES users(id)"],
      ["cosigned_at", "TEXT"],
    ],
    allergies: [
      ["allergy_type", "TEXT"],                // drug | food | environmental | latex | other
    ],
    payments: [
      ["adjustment_type", "TEXT"],             // contractual, write-off, refund... (when method = adjustment)
    ],
    charges: [
      ["denial_reason", "TEXT"],               // CARC code when a claim is denied, e.g. CO-16
      ["pos", "TEXT"],                        // place of service (member's location for telehealth under AHCCCS)
      ["minutes", "INTEGER"],                 // documented minutes supporting time-based units
      ["note_id", "INTEGER REFERENCES notes(id)"],
    ],
    audit_log: [
      ["prev_hash", "TEXT"],                  // tamper-evident hash chain
      ["hash", "TEXT"],
    ],
  };
  for (const [table, cols] of Object.entries(ADD_COLUMNS)) {
    const have = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
    for (const [name, def] of cols) {
      if (have.has(name)) continue;
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${def}`);
      if (table === "users" && name === "can_prescribe") {
        // First time prescribing exists: turn it on for staff whose credentials carry prescriptive authority.
        const { prescribingCredential } = require("./routes/rx");
        for (const u of db.prepare("SELECT id, credentials FROM users WHERE role IN ('admin', 'clinician')").all()) {
          if (prescribingCredential(u.credentials)) db.prepare("UPDATE users SET can_prescribe = 1 WHERE id = ?").run(u.id);
        }
      }
    }
  }

  for (const [table, marker, count, indexes] of REBUILDS) {
    const current = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
    if (!current || current.sql.split(marker).length - 1 >= count) continue;
    const create = schema.match(new RegExp(`CREATE TABLE IF NOT EXISTS ${table} \\([\\s\\S]*?\\n\\);`))[0]
      .replace(`CREATE TABLE IF NOT EXISTS ${table} (`, `CREATE TABLE ${table}_new (`);
    db.exec("PRAGMA foreign_keys = OFF;");
    try {
      tx(db, () => {
        db.exec(create);
        // Carry over columns added later by ADD_COLUMNS, then copy by explicit column list.
        const newCols = new Set(db.prepare(`PRAGMA table_info(${table}_new)`).all().map((c) => c.name));
        const oldCols = db.prepare(`PRAGMA table_info(${table})`).all();
        for (const c of oldCols) if (!newCols.has(c.name)) db.exec(`ALTER TABLE ${table}_new ADD COLUMN ${c.name} ${c.type || ""}`);
        const cols = oldCols.map((c) => c.name).join(", ");
        db.exec(`INSERT INTO ${table}_new (${cols}) SELECT ${cols} FROM ${table};`);
        db.exec(`DROP TABLE ${table};`);
        db.exec(`ALTER TABLE ${table}_new RENAME TO ${table};`);
        indexes.forEach((sql) => db.exec(sql));
      });
    } finally {
      db.exec("PRAGMA foreign_keys = ON;");
    }
  }
}

/** Run fn inside a transaction; rolls back on throw. */
function tx(db, fn) {
  db.exec("BEGIN");
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/** Generate the next MRN, e.g. 'CR-000123'. */
function nextMrn(db) {
  const row = db.prepare("SELECT COALESCE(MAX(id), 0) + 1 AS n FROM patients").get();
  return "CR-" + String(row.n).padStart(6, "0");
}

module.exports = { openDb, tx, nextMrn };
