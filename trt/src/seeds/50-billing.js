"use strict";
/*
 * Billing demo data (SYNTHETIC ONLY). Creates charges for most completed past
 * appointments (visits, injections with 96372 plus the testosterone J-code, lab draws)
 * and a few payments. The most recent completed visits are left uncharged so the
 * billing work queue has something in it.
 * Runs inside seed()'s transaction; do not open another one here.
 */
const { nowLocal } = require("../views");

const FALLBACK_DX = { injection: "E29.1", follow_up: "E29.1", lab_draw: "E29.1" };

module.exports = function seedBilling(db, ctx) {
  const appts = db.prepare(
    `SELECT a.*, (SELECT COUNT(*) FROM insurance_policies i WHERE i.patient_id = a.patient_id AND i.active = 1) AS insured
     FROM appointments a WHERE a.status = 'completed' AND a.start_at < ? ORDER BY a.start_at, a.id`).all(nowLocal());
  if (!appts.length) return;
  const fee = (cpt) => db.prepare("SELECT fee_cents FROM fee_schedule WHERE cpt_code = ?").get(cpt);
  const dxFor = db.prepare("SELECT icd10_code FROM diagnoses WHERE patient_id = ? AND status = 'active' ORDER BY is_primary DESC, id");
  const insCharge = db.prepare(
    `INSERT INTO charges (patient_id, appointment_id, date_of_service, cpt_code, modifier, units, fee_cents, diagnosis_codes,
      rendering_provider_id, bill_to, status, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const insPay = db.prepare(
    `INSERT INTO payments (patient_id, amount_cents, method, reference, received_on, note, entered_by) VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const biller = (ctx.users && (ctx.users.billing || ctx.users.admin)) || null;
  // Drug line billed with an in-clinic injection: J-code per 1 mg (Sam Okafor, ctx.patients[2], is on enanthate).
  const drugLine = (pid) => (ctx.patients && pid === ctx.patients[2] ? ["J3121", 120] : ["J1071", 100]);

  const chargeable = appts.slice(0, Math.max(0, appts.length - 3)); // leave the newest 3 for the work queue
  chargeable.forEach((a, i) => {
    let cpt;
    if (a.type === "follow_up") cpt = "99214";
    else if (a.type === "injection") cpt = "96372";
    else cpt = { consult: "99204", new_patient: "99204", lab_draw: "36415", pellet: "11980" }[a.type] || "99213";
    const f = fee(cpt);
    if (!f) return;
    const dx = dxFor.all(a.patient_id).map((d) => d.icd10_code);
    const codes = (dx.length ? dx : [FALLBACK_DX[a.type] || "E29.1"]).join(",");
    const dos = a.start_at.slice(0, 10);
    // Older charges move through the cycle; recent ones are still unbilled.
    const age = chargeable.length - i;
    const status = age > 8 ? (i % 5 === 0 ? "denied" : "paid") : age > 4 ? "billed" : "unbilled";
    const billTo = a.insured ? "insurance" : "patient";
    let total = 0;
    const line = (code, units, cents) => (total += cents, insCharge.run(a.patient_id, a.id, dos, code, a.modality === "telehealth" ? "95" : null, units, cents, codes,
      a.clinician_id, billTo, status, biller));
    line(cpt, 1, f.fee_cents);
    if (a.type === "injection") {
      const [jcode, units] = drugLine(a.patient_id);
      const jf = fee(jcode);
      if (jf) line(jcode, units, jf.fee_cents * units);
    }
    if (a.type === "lab_draw") for (const lab of ["84403", "85014"]) { const lf = fee(lab); if (lf) line(lab, 1, lf.fee_cents); }
    // Copay at time of service for some insured visits, and payer payments for paid charges.
    if (a.insured && i % 2 === 0) insPay.run(a.patient_id, 2500, "card", `DEMO-${1000 + i}`, dos, "Copay", biller);
    if (status === "paid") {
      const paid = a.insured ? Math.round(total * 0.6) : total;
      insPay.run(a.patient_id, paid, a.insured ? "insurance" : "check", `EOB-DEMO-${2000 + i}`, dos, null, biller);
      const copay = i % 2 === 0 ? 2500 : 0;
      const writeOff = total - paid - copay;
      if (a.insured && writeOff > 0) insPay.run(a.patient_id, writeOff, "adjustment", null, dos, "Contractual adjustment", biller);
    }
  });
};
