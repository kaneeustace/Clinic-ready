"use strict";
/*
 * Demo data. SYNTHETIC ONLY: never load real patient information into a demo.
 *   npm run seed            -> seeds ./data/ehr.sqlite (refuses if users already exist)
 *   npm run seed -- --reset -> deletes the database file first
 * Module-specific seed data lives in src/seeds/*.js, each exporting `function (db, ctx)`.
 */
const fs = require("node:fs");
const path = require("node:path");
const { openDb, tx } = require("./db");
const { hashPassword } = require("./auth");

// Website request "service" key: the TRT consult key once routes/requests.js has one, else "not_sure".
const REQUEST_SERVICE = (() => {
  try {
    const src = fs.readFileSync(path.join(__dirname, "routes", "requests.js"), "utf8");
    const m = src.match(/service:\s*\[([^\]]*)\]/);
    const keys = m ? [...m[1].matchAll(/"([a-z_]+)"/g)].map((x) => x[1]) : [];
    return keys.find((k) => /consult|trt/.test(k)) || (keys.includes("not_sure") ? "not_sure" : keys[0] || "not_sure");
  } catch { return "not_sure"; }
})();

const DEMO_PASSWORD = process.env.EHR_DEMO_PASSWORD || "Demo-Password-2026!";

const USERS = [
  { key: "admin", email: "admin@example.com", name: "Alex Admin", role: "admin", credentials: null },
  { key: "provider", email: "provider@example.com", name: "Pat Provider", role: "clinician", credentials: "FNP-C", npi: "0000000003" },
  { key: "physician", email: "physician@example.com", name: "Dana Physician", role: "clinician", credentials: "MD", npi: "0000000004" },
  { key: "nurse", email: "nurse@example.com", name: "Taylor Nurse", role: "clinician", credentials: "RN", npi: "0000000001" },
  { key: "nurse2", email: "nurse2@example.com", name: "Casey Nurse", role: "clinician", credentials: "LPN", npi: "0000000002" },
  { key: "frontdesk", email: "frontdesk@example.com", name: "Frankie Frontdesk", role: "frontdesk", credentials: null },
  { key: "billing", email: "billing@example.com", name: "Bailey Biller", role: "billing", credentials: null },
];

// TRT and men's health fee schedule. PLACEHOLDER fees: replace with your clinic's own prices and payer contracts.
// J1071 and J3121 are billed per 1 mg (units = mg given); S0189 per pellet (75 mg).
const FEES = [
  ["99204", "Office/outpatient visit, new patient, moderate complexity", 25000],
  ["99213", "Office/outpatient visit, established, low complexity", 12000],
  ["99214", "Office/outpatient visit, established, moderate complexity", 17000],
  ["96372", "Therapeutic injection, subcutaneous or intramuscular", 3500],
  ["J1071", "Injection, testosterone cypionate, 1 mg", 10],
  ["J3121", "Injection, testosterone enanthate, 1 mg", 12],
  ["36415", "Routine venipuncture", 1500],
  ["84403", "Testosterone, total", 6500],
  ["85014", "Hematocrit", 1200],
  ["84153", "PSA, total", 4500],
  ["11980", "Subcutaneous hormone pellet implantation", 30000],
  ["S0189", "Testosterone pellet, 75 mg", 4500],
];

// Synthetic patients (fictional): the Summit Men's Health demo panel.
// The order matters to the tests (ctx.patients[i]); add new patients at the end.
// [first, last, preferred, dob, pronouns, primary clinician]
const PATIENTS = [
  ["Jordan", "Rivera", null, "1981-04-12", "he/him", "nurse"],
  ["Morgan", "Lee", "Mo", "1977-09-30", "he/him", "nurse"],
  ["Sam", "Okafor", null, "1983-01-22", "he/him", "nurse2"],
  ["Riley", "Nguyen", null, "1971-06-05", "he/him", "provider"],
  ["Devon", "Brooks", null, "1988-11-17", "he/him", "nurse2"],
  ["Quinn", "Patel", null, "1994-02-08", "he/him", "nurse"],
  ["Harper", "Johansson", null, "1962-12-01", "he/him", "provider"],
  ["Elliot", "Martinez", "Eli", "1990-07-19", "he/him", "nurse2"],
  ["Rowan", "Kim", null, "1968-03-27", "he/him", "nurse"],
  ["Avery", "Thompson", null, "1975-10-10", "he/him", "provider"],
  ["Marcus", "Bell", null, "1972-05-14", "he/him", "provider"],
  ["Derek", "Alvarez", null, "1979-08-03", "he/him", "nurse"],
];

const CITIES = [["Scottsdale", "85251"], ["Phoenix", "85016"], ["Tempe", "85281"], ["Mesa", "85201"]];

function seed(db, { password = DEMO_PASSWORD } = {}) {
  const ctx = { users: {}, patients: [], clinicianOf: PATIENTS.map((p) => p[5]), password };
  // Default TRT fee schedule from billing (it opens its own transaction, so it runs before ours).
  const billing = require("./routes/billing");
  if (typeof billing.ensureDefaultFees === "function") billing.ensureDefaultFees(db);
  tx(db, () => {
    const hash = hashPassword(password);
    const insUser = db.prepare("INSERT INTO users (email, name, role, credentials, npi, password_hash) VALUES (?, ?, ?, ?, ?, ?)");
    for (const u of USERS) {
      ctx.users[u.key] = Number(insUser.run(u.email, u.name, u.role, u.credentials, u.npi || null, hash).lastInsertRowid);
    }
    for (const id of Object.values(ctx.users)) require("./routes/rx").autoEnablePrescriber(db, id); // the FNP-C and MD
    if (db.prepare("SELECT COUNT(*) AS n FROM fee_schedule").get().n === 0) {
      const insFee = db.prepare("INSERT OR REPLACE INTO fee_schedule (cpt_code, description, fee_cents) VALUES (?, ?, ?)");
      FEES.forEach((f) => insFee.run(...f));
    }

    const insPt = db.prepare(`INSERT INTO patients (mrn, first_name, last_name, preferred_name, dob, pronouns, phone, email,
      address_line1, city, state, zip, preferred_contact, ok_voicemail, emergency_name, emergency_relation, emergency_phone, primary_clinician_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'AZ', ?, 'phone', 1, ?, ?, ?, ?)`);
    const insIns = db.prepare(`INSERT INTO insurance_policies (patient_id, payer_name, member_id, group_number, subscriber_name, subscriber_relation, copay_cents)
      VALUES (?, ?, ?, ?, ?, 'self', ?)`);
    PATIENTS.forEach(([first, last, pref, dob, pronouns, clin], i) => {
      const n = i + 1;
      const id = Number(insPt.run(`CR-${String(n).padStart(6, "0")}`, first, last, pref, dob, pronouns,
        `(555) 010-${String(1000 + n)}`, `${first.toLowerCase()}.${last.toLowerCase()}@example.com`,
        `${100 + n} Sample St`, ...CITIES[i % CITIES.length], "Emergency Contact", "Spouse", "(555) 010-9999", ctx.users[clin]).lastInsertRowid);
      ctx.patients.push(id);
      if (n % 4 !== 0) insIns.run(id, n % 2 ? "Sample Health Plan" : "Example Mutual", `MBR${100000 + n}`, `GRP${200 + n}`, `${first} ${last}`, 2500);
    });

    // Website appointment requests.
    const insReq = db.prepare(`INSERT INTO appointment_requests (first_name, last_name, phone, email, contact_method, ok_voicemail,
      care_for, service, visit_preference, insurance, reason, referral_source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    insReq.run("Skyler", "Example", "(555) 010-2001", "skyler@example.com", "phone", "yes", "myself", REQUEST_SERVICE, "in_person", "Self-pay",
      "Tired all the time and low sex drive for about a year. My primary care doctor said my testosterone was borderline. Would like a consult.", "search");

    // Module seeds (schedule, notes, billing, check-ins, TRT, prescriptions, portal, requests).
    const dir = path.join(__dirname, "seeds");
    if (fs.existsSync(dir)) {
      for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".js")).sort()) require(path.join(dir, f))(db, ctx);
    }
  });
  return ctx;
}

if (require.main === module) {
  const file = process.env.EHR_DB_PATH || path.join(__dirname, "..", "data", "ehr.sqlite");
  if (process.argv.includes("--reset")) for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(file + suffix, { force: true });
  const db = openDb(file);
  if (db.prepare("SELECT COUNT(*) AS n FROM users").get().n > 0) {
    console.error("Database already has users. Use `npm run seed -- --reset` to start over.");
    process.exit(1);
  }
  seed(db);
  console.log(`Seeded ${file}`);
  console.log(`Demo logins (password: ${DEMO_PASSWORD}):`);
  USERS.forEach((u) => console.log(`  ${u.role.padEnd(10)} ${u.email}`));
}

module.exports = { seed, USERS, PATIENTS, FEES, DEMO_PASSWORD, REQUEST_SERVICE };
