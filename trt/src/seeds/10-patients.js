"use strict";
// Synthetic allergies, medications and diagnoses for the demo patients (fictional data only).
// Testosterone itself is added by seeds/85-rx.js (prescription) and tracked on the TRT tab (seeds/80-trt.js).
const { addDays, today } = require("../views");

module.exports = function seedPatients(db, ctx) {
  const P = ctx.patients;
  const U = ctx.users;
  const t = today();
  const insAllergy = db.prepare("INSERT INTO allergies (patient_id, substance, reaction, severity) VALUES (?, ?, ?, ?)");
  const insMed = db.prepare(`INSERT INTO medications (patient_id, name, dose, route, frequency, prescriber, start_date, end_date, active, created_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const insDx = db.prepare(`INSERT INTO diagnoses (patient_id, icd10_code, description, status, is_primary, onset_date, created_by)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);

  insAllergy.run(P[0], "Penicillin", "Rash", "moderate");
  insAllergy.run(P[3], "Sulfa drugs", "Hives", "mild");
  insAllergy.run(P[6], "Latex", "Contact dermatitis", "mild");
  insAllergy.run(P[10], "Codeine", "Nausea and vomiting", "mild");

  const presc = "Pat Provider, FNP-C";
  const pcp = "Outside provider (primary care)";
  const meds = [
    [1, "Tadalafil", "5 mg", "by mouth", "once daily", presc, -200, null, 1, "provider"],
    [3, "Lisinopril", "10 mg", "by mouth", "once daily", pcp, -700, null, 1, "nurse"],
    [6, "Tamsulosin", "0.4 mg", "by mouth", "once daily at bedtime", pcp, -400, null, 1, "provider"],
    [8, "Atorvastatin", "20 mg", "by mouth", "once daily", pcp, -900, null, 1, "nurse"],
    [10, "Metformin ER", "500 mg", "by mouth", "twice daily with meals", pcp, -500, null, 1, "provider"],
    [10, "Anastrozole", "0.5 mg", "by mouth", "twice weekly", presc, -60, -20, 0, "provider"],
    [7, "Clomiphene citrate", "25 mg", "by mouth", "every other day", "Outside provider (fertility clinic)", -30, null, 1, "nurse2"],
  ];
  for (const [i, name, dose, route, freq, by, start, end, active, who] of meds) {
    if (P[i] != null) insMed.run(P[i], name, dose, route, freq, by, addDays(t, start), end == null ? null : addDays(t, end), active, U[who]);
  }

  // Men's health diagnoses: E29.1 testicular hypofunction (hypogonadism) first for everyone on or evaluating therapy.
  const D = {
    E291: ["E29.1", "Testicular hypofunction"],
    R6882: ["R68.82", "Decreased libido"],
    N529: ["N52.9", "Male erectile dysfunction, unspecified"],
    E669: ["E66.9", "Obesity, unspecified"],
    G4733: ["G47.33", "Obstructive sleep apnea (adult)"],
    D751: ["D75.1", "Secondary polycythemia"],
  };
  const dx = [
    [0, "E291", "nurse"],
    [1, "E291", "provider"], [1, "N529", "provider", 0],
    [2, "E291", "nurse2"],
    [3, "E291", "provider"], [3, "D751", "provider", 0], [3, "G4733", "provider", 0],
    [4, "R6882", "provider"], [4, "E669", "provider", 0],
    [5, "E291", "nurse"],
    [6, "E291", "provider"], [6, "R6882", "provider", 0],
    [7, "E291", "nurse2"],
    [8, "E291", "nurse"], [8, "E669", "nurse", 0],
    [9, "E291", "provider"], [9, "R6882", "provider", 0],
    [10, "E291", "provider"], [10, "E669", "provider", 0], [10, "G4733", "provider", 0],
    [11, "E291", "nurse"],
  ];
  for (const [i, key, by, primary = 1] of dx) if (P[i] != null) insDx.run(P[i], ...D[key], "active", primary, addDays(t, -200), U[by]);
  insDx.run(P[7], ...D.R6882, "resolved", 0, addDays(t, -500), U.nurse2);
};
