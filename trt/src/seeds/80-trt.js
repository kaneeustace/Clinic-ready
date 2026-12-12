"use strict";
/*
 * Demo TRT data for Summit Men's Health (fictional). Only in demo mode (EHR_DEMO=1); tests start with no TRT data.
 *
 * The panel is built so the dashboard and the TRT pages have something in every list:
 *   doses due today (Jordan, Mo, Derek) and one late (Sam), labs overdue (Quinn) and due soon (Derek),
 *   a hematocrit hold (Riley), a PSA rise referred to urology (Harper), a new consult (Devon),
 *   a patient who stopped for fertility (Elliot), pellets (Rowan), enanthate (Sam), home injections (Marcus),
 *   and stock that is expiring (one cypionate lot) or low (enanthate).
 * Runs inside seed()'s transaction.
 */
const { addDays, today } = require("../views");

module.exports = function seedTrt(db, ctx) {
  if (process.env.EHR_DEMO !== "1") return;
  const P = ctx.patients;
  const U = ctx.users;
  if (P.length < 12) return;
  const t = today();
  const d = (n) => addDays(t, n);
  db.prepare("INSERT OR IGNORE INTO trt_settings (id) VALUES (1)").run();

  /* ---------- Stock: lots are created first; each lot's receipt is sized after the doses below are logged ---------- */
  const insLot = db.prepare(`INSERT INTO trt_lots (product, ndc, lot_number, expiration, concentration_mg_ml, supplier, invoice, received_on, received_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const lotIds = {};
  const lotMeta = {};
  const newLot = (key, product, ndc, lotNo, exp, mgml, supplier, invoice, receivedOn, minOnHand, vialMl) => {
    lotIds[key] = Number(insLot.run(product, ndc, lotNo, exp, mgml, supplier, invoice, receivedOn, U.admin).lastInsertRowid);
    lotMeta[key] = { receivedOn, minOnHand, vialMl, used: 0, mgml };
  };
  newLot("cypNew", "Testosterone cypionate 200 mg/mL (10 mL multi-dose vial)", "00000-0001-10", "CYP-25K118", d(330), 200,
    "Example Pharmaceutical Wholesale", "INV-20931", d(-30), 6, 10);
  newLot("cypOld", "Testosterone cypionate 200 mg/mL (10 mL multi-dose vial)", "00000-0001-10", "CYP-25F042", d(18), 200,
    "Example Pharmaceutical Wholesale", "INV-20417", d(-120), 1, 10);
  newLot("ena", "Testosterone enanthate 200 mg/mL (5 mL multi-dose vial)", "00000-0002-05", "ENA-24M77", d(150), 200,
    "Example Pharmaceutical Wholesale", "INV-20588", d(-75), 0.5, 5);

  const insLedger = db.prepare(`INSERT INTO trt_ledger (lot_id, event, quantity_ml, occurred_on, patient_id, dose_id, witness_id, reason, user_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const insDose = db.prepare(`INSERT INTO trt_doses (patient_id, given_on, kind, medication, lot_id, dose_mg, volume_ml, days_supply, site, notes, given_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const SITES = ["Left glute", "Right glute", "Left deltoid", "Right deltoid", "Left thigh", "Right thigh"];
  /** One dose. Injections draw from a lot (cypionate: older lot before 4 weeks ago, newer lot after). */
  const dose = (pi, on, medication, mg, by, { kind = "administered", lot = null, volume = null, days = null, site = null, notes = null } = {}) => {
    let lotKey = lot;
    if (!lotKey && medication === "cypionate") lotKey = on < d(-28) ? "cypOld" : "cypNew";
    if (!lotKey && medication === "enanthate") lotKey = "ena";
    const vol = volume != null ? volume : lotKey ? Math.round((mg / lotMeta[lotKey].mgml) * 100) / 100 : null;
    const id = Number(insDose.run(P[pi], on, kind, medication, lotKey ? lotIds[lotKey] : null, mg, vol, days, site, notes, U[by]).lastInsertRowid);
    if (lotKey) {
      insLedger.run(lotIds[lotKey], kind, -vol, on, P[pi], id, null, null, U[by]);
      lotMeta[lotKey].used += vol;
    }
    return id;
  };
  /** Weekly-style series: every `every` days from `first` up to `last` (dates as offsets from today). */
  const series = (pi, medication, mg, every, first, last, by, opts = {}) => {
    let k = 0;
    for (let n = first; n <= last; n += every) dose(pi, d(n), medication, mg, typeof by === "function" ? by(k) : by, { site: SITES[k++ % SITES.length], ...opts });
  };

  const insProg = db.prepare(`INSERT INTO trt_programs (patient_id, status, medication, dose_mg, route, frequency_days, ancillary, prescriber_id, start_date, goals, stop_reason, created_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const prog = (pi, status, medication, mg, route, every, start, goals, { ancillary = null, stop = null } = {}) =>
    insProg.run(P[pi], status, medication, mg, route, every, ancillary, U.provider, start, goals, stop, U.provider);

  const insLab = db.prepare(`INSERT INTO trt_labs (patient_id, drawn_on, timing, total_t, free_t, estradiol, hematocrit, hemoglobin, psa, lh, fsh, notes, entered_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  /** [offset, timing, total_t, free_t, estradiol, hct, hgb, psa, lh, fsh, notes] */
  const labs = (pi, rows) => rows.forEach(([off, timing, tt, ft, e2, hct, hgb, psa, lh = null, fsh = null, notes = null]) =>
    insLab.run(P[pi], d(off), timing, tt, ft, e2, hct, hgb, psa, lh, fsh, notes, U.provider));

  const insVisit = db.prepare(`INSERT INTO trt_visits (patient_id, visit_date, bp_sys, bp_dia, heart_rate, weight_lb, energy, libido, mood, sleep, erectile, focus, side_effects, source, entered_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'staff', ?)`);
  /** [offset, bp_sys, bp_dia, hr, weight, energy, libido, mood, sleep, erectile, focus, side effects] */
  const visits = (pi, rows, by = "provider") => rows.forEach(([off, ...v]) => insVisit.run(P[pi], d(off), ...v, U[by]));

  const nurses = (k) => (k % 2 ? "nurse" : "nurse2");

  /* ---------- 0 Jordan Rivera: stable on weekly cypionate, dose due today ---------- */
  prog(0, "active", "cypionate", 140, "im", 7, d(-400),
    "Fatigue, low libido and poor recovery from exercise. Total testosterone 262 and 248 ng/dL on two morning draws. Goal: energy and libido back to baseline.");
  labs(0, [
    [-421, "baseline", 262, 51, 18, 44.8, 15.1, 0.7, 4.2, 5.0],
    [-414, "baseline", 248, 47, 17, 45.0, 15.2, 0.7],
    [-310, "trough", 486, 98, 27, 47.2, 16.0, 0.8],
    [-218, "trough", 541, 109, 30, 48.1, 16.3, 0.8],
    [-130, "trough", 578, 117, 32, 48.9, 16.6, 0.8],
  ]);
  series(0, "cypionate", 140, 7, -56, -7, nurses);
  visits(0, [
    [-414, 132, 84, 74, 212, 3, 2, 5, 4, 4, 4, "None reported"],
    [-310, 128, 82, 70, 208, 6, 5, 6, 6, 6, 6, "Acne / oily skin"],
    [-130, 126, 80, 68, 205, 7, 7, 7, 7, 7, 7, "None reported"],
    [-7, 124, 78, 66, 203, 8, 7, 8, 7, 8, 7, "None reported"],
  ], "nurse");

  /* ---------- 1 Morgan "Mo" Lee: titrating twice weekly, trough below target, dose due today ---------- */
  prog(1, "active", "cypionate", 60, "im", 3, d(-75),
    "Low energy, low libido and erectile changes. Total T 221 ng/dL. Started 50 mg twice weekly, raised to 60 mg three weeks ago.",
    { ancillary: "Tadalafil 5 mg daily" });
  labs(1, [
    [-90, "baseline", 221, 39, 15, 43.9, 14.7, 0.6, 3.4, 4.1],
    [-84, "baseline", 236, 42, 16, 44.1, 14.8, 0.6],
    [-24, "trough", 398, 81, 24, 45.6, 15.4, 0.6, null, null, "Trough on 50 mg twice weekly"],
  ]);
  series(1, "cypionate", 50, 3, -45, -21, nurses);
  series(1, "cypionate", 60, 3, -18, -3, nurses);
  visits(1, [
    [-84, 136, 86, 76, 228, 3, 3, 5, 5, 3, 4, "None reported"],
    [-24, 132, 84, 72, 226, 5, 5, 6, 6, 5, 5, "Injection site reaction"],
  ]);

  /* ---------- 2 Sam Okafor: enanthate weekly, missed this week's injection (late) ---------- */
  prog(2, "active", "enanthate", 120, "im", 7, d(-250),
    "Fatigue and low mood; total T 244 ng/dL twice. Prefers enanthate (sesame oil) after a reaction to cottonseed oil.");
  labs(2, [
    [-262, "baseline", 244, 45, 19, 45.5, 15.3, 0.5],
    [-160, "trough", 540, 104, 29, 46.0, 15.6, 0.6],
    [-60, "trough", 566, 112, 31, 47.0, 15.9, 0.6],
  ]);
  series(2, "enanthate", 120, 7, -45, -10, "nurse2");

  /* ---------- 3 Riley Nguyen: hematocrit 55.2%, dose on hold ---------- */
  prog(3, "paused", "cypionate", 160, "im", 7, d(-600),
    "Hypogonadism with fatigue. Known sleep apnea on CPAP. Dose held while hematocrit is above 54%.",
    { stop: "Hematocrit too high" });
  labs(3, [
    [-612, "baseline", 231, 44, 20, 46.0, 15.6, 0.9],
    [-400, "trough", 612, 120, 35, 49.5, 16.8, 1.0],
    [-220, "trough", 644, 128, 38, 52.8, 17.6, 1.1],
    [-12, "trough", 701, 139, 41, 55.2, 18.4, 1.1, null, null, "Hematocrit above 54%: held, recheck in 4 weeks"],
  ]);
  series(3, "cypionate", 160, 7, -49, -14, "nurse");
  visits(3, [[-12, 142, 90, 78, 238, 6, 6, 6, 4, 6, 6, "Sleep apnea symptoms / snoring"]]);

  /* ---------- 4 Devon Brooks: new consult, baseline labs only ---------- */
  prog(4, "evaluating", "cypionate", null, "im", null, null,
    "Low energy and libido for a year; PCP total T borderline. Needs a second morning testosterone before deciding. Discuss fertility plans.");
  labs(4, [[-6, "baseline", 268, 48, 19, 44.0, 14.8, 0.5, 3.1, 4.0, "Morning draw, fasting"]]);

  /* ---------- 5 Quinn Patel: stable, labs overdue ---------- */
  prog(5, "active", "cypionate", 100, "im", 7, d(-420), "Fatigue and low libido; total T 255 ng/dL. Goal: symptom relief, labs every 6 months.");
  labs(5, [
    [-430, "baseline", 255, 49, 18, 44.6, 15.0, 0.4],
    [-330, "trough", 610, 121, 33, 47.1, 15.9, 0.5],
    [-222, "trough", 560, 110, 30, 48.0, 16.2, 0.5],
  ]);
  series(5, "cypionate", 100, 7, -54, -5, "nurse");

  /* ---------- 6 Harper Johansson: PSA rise, held and referred to urology ---------- */
  prog(6, "paused", "cypionate", 120, "im", 7, d(-900),
    "Hypogonadism; on therapy 2.5 years. PSA rose 2.1 ng/mL in 12 months: testosterone held, referred to urology.",
    { stop: "PSA high or rising" });
  labs(6, [
    [-380, "trough", 548, 106, 29, 47.0, 15.8, 1.6],
    [-200, "trough", 562, 110, 30, 47.6, 16.0, 2.1],
    [-15, "trough", 571, 112, 31, 48.0, 16.1, 3.7, null, null, "Repeat PSA 3.6 one week later"],
  ]);
  series(6, "cypionate", 120, 7, -50, -15, "nurse");

  /* ---------- 7 Elliot Martinez: stopped for fertility plans ---------- */
  prog(7, "stopped", "cypionate", 100, "im", 7, d(-500),
    "Low testosterone with fatigue. Stopped to try for a pregnancy; on clomiphene through a fertility clinic.",
    { stop: "Fertility plans" });
  labs(7, [
    [-512, "baseline", 259, 50, 20, 45.2, 15.2, 0.4],
    [-60, "trough", 590, 116, 30, 47.4, 16.0, 0.5],
  ]);
  series(7, "cypionate", 100, 7, -63, -35, "nurse2");

  /* ---------- 8 Rowan Kim: pellets every 3 months, next insertion this week ---------- */
  prog(8, "active", "pellets", 900, "pellet", 90, d(-460),
    "Prefers pellets to weekly injections. 12 × 75 mg pellets every 3 to 4 months.");
  labs(8, [
    [-470, "baseline", 240, 46, 21, 45.0, 15.1, 1.0],
    [-150, "trough", 488, 95, 27, 47.0, 15.8, 1.0, null, null, "Drawn just before pellet insertion"],
    [-30, "other", 505, 99, 28, 47.5, 16.0, 1.1, null, null, "8 weeks after insertion"],
  ]);
  dose(8, d(-178), "pellets", 900, "provider", { site: "Right upper buttock", notes: "12 × 75 mg pellets, lot PEL-DEMO-0411" });
  dose(8, d(-88), "pellets", 900, "provider", { site: "Left upper buttock", notes: "12 × 75 mg pellets, lot PEL-DEMO-0632" });

  /* ---------- 9 Avery Thompson: in range on 100 mg weekly (has a written prescription, seeds/85-rx.js) ---------- */
  prog(9, "active", "cypionate", 100, "im", 7, d(-140),
    "Fatigue and low libido; total testosterone 238 and 251 ng/dL on two morning draws. Shared decision after discussing risks.");
  labs(9, [
    [-154, "baseline", 238, 42, 18, 45.1, 15.0, 0.9, 3.8, 4.4],
    [-147, "baseline", 251, 44, 18, 45.3, 15.1, 0.9],
    [-50, "trough", 532, 104, 28, 47.8, 16.2, 1.0],
  ]);
  series(9, "cypionate", 100, 7, -55, -6, nurses);
  visits(9, [
    [-147, 130, 84, 72, 206, 4, 3, 6, 5, 5, 5, "None reported"],
    [-50, 128, 82, 68, 204, 7, 6, 7, 6, 6, 7, "Acne / oily skin"],
  ]);

  /* ---------- 10 Marcus Bell: home injections dispensed monthly, trough and estradiol high ---------- */
  prog(10, "active", "cypionate", 160, "im", 7, d(-300),
    "Self-injects at home. Obesity and sleep apnea; weight loss plan with PCP. Trough above target: discuss lowering the dose.",
    { ancillary: "Anastrozole 0.5 mg twice weekly (stopped)" });
  labs(10, [
    [-312, "baseline", 198, 36, 24, 46.1, 15.4, 0.8],
    [-200, "trough", 655, 124, 49, 49.0, 16.6, 0.9],
    [-20, "trough", 702, 131, 58, 50.1, 17.0, 0.9],
  ]);
  dose(10, d(-54), "cypionate", 160, "nurse", { kind: "dispensed", days: 28, volume: 3.2, notes: "4 prefilled syringes, 0.8 mL each, with sharps container" });
  dose(10, d(-26), "cypionate", 160, "nurse", { kind: "dispensed", days: 28, volume: 3.2, notes: "4 prefilled syringes, 0.8 mL each" });
  visits(10, [[-20, 138, 88, 74, 251, 7, 7, 7, 6, 7, 7, "Elevated blood pressure"]]);

  /* ---------- 11 Derek Alvarez: started 11 weeks ago, first labs due soon, dose due today ---------- */
  prog(11, "active", "cypionate", 120, "im", 7, d(-80), "Fatigue, low libido and low mood; total T 241 and 259 ng/dL. First follow-up labs at 12 weeks.");
  labs(11, [
    [-95, "baseline", 241, 46, 17, 44.3, 14.9, 0.6, 4.0, 4.6],
    [-88, "baseline", 259, 49, 18, 44.5, 15.0, 0.6],
  ]);
  series(11, "cypionate", 120, 7, -77, -7, "nurse");

  /* ---------- Receipts (whole vials, sized to what was used plus a minimum left on hand) and one witnessed waste ---------- */
  insLedger.run(lotIds.cypNew, "wasted", -0.2, d(-12), null, null, U.nurse2, "Drawn up, not given; witnessed", U.nurse);
  lotMeta.cypNew.used += 0.2;
  for (const [key, m] of Object.entries(lotMeta)) {
    const vials = Math.max(1, Math.ceil((m.used + m.minOnHand) / m.vialMl - 1e-9));
    insLedger.run(lotIds[key], "received", vials * m.vialMl, m.receivedOn, null, null, null, `${vials} × ${m.vialMl} mL vials`, U.admin);
  }
};
