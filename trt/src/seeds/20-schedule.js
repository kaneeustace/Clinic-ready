"use strict";
/*
 * Demo schedule (SYNTHETIC ONLY): last week, today and the rest of this week.
 * The provider sees follow-ups and consults; the nurses run injections and lab draws.
 * Past visits are completed (with the odd no-show); today's earlier slots are completed and later ones scheduled.
 * Runs inside seed()'s transaction.
 */
const { today, addDays, nowLocal } = require("../views");

// Nurse patients who are not getting clinic injections: Devon (evaluating), Elliot (stopped), Rowan (pellets).
const NO_INJECTIONS = new Set([4, 7, 8]);

const pad = (n) => String(n).padStart(2, "0");
const plus = (hhmm, min) => { const [h, m] = hhmm.split(":").map(Number); const t = h * 60 + m + min; return `${pad(Math.floor(t / 60))}:${pad(t % 60)}`; };

module.exports = function seedSchedule(db, ctx) {
  const P = ctx.patients;
  const U = ctx.users;
  const clinOf = ctx.clinicianOf || [];
  const t = today();
  const now = nowLocal().replace(" ", "T").slice(0, 16);
  const ins = db.prepare(`INSERT INTO appointments (patient_id, clinician_id, start_at, end_at, type, modality, status, location, notes, created_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const book = (pi, clinKey, day, start, minutes, type, { modality = "in_person", status = null, location = null, notes = null } = {}) => {
    if (P[pi] == null || !U[clinKey]) return null;
    const s = `${day}T${start}`;
    const st = status || (s < now ? "completed" : "scheduled");
    return Number(ins.run(P[pi], U[clinKey], s, `${day}T${plus(start, minutes)}`, type, modality, st, location, notes, U.frontdesk).lastInsertRowid);
  };

  // Last week and the rest of this week (weekdays): a steady pattern of injections, labs and follow-ups.
  const slots = ["08:30", "09:00", "09:30", "10:00", "11:00", "13:00", "14:00", "15:00"];
  const perDay = process.env.EHR_DEMO === "1" ? 6 : 3; // tests keep a lighter week
  let k = 0;
  for (let d = -7; d <= 6; d++) {
    if (d === 0) continue; // today is booked by hand below
    const day = addDays(t, d);
    const dow = new Date(day + "T12:00:00Z").getUTCDay();
    if (dow === 0 || dow === 6) continue;
    for (let s = 0; s < perDay; s++) {
      const pi = k % P.length;
      const clin = clinOf[pi] || "nurse";
      const start = slots[(s + d + 7) % slots.length];
      const isProvider = clin === "provider";
      const type = isProvider ? (k % 7 === 3 ? "consult" : "follow_up") : (k % 5 === 2 || NO_INJECTIONS.has(pi) ? "lab_draw" : "injection");
      const minutes = isProvider ? 30 : type === "lab_draw" ? 15 : 20;
      const status = d < 0 ? (k % 13 === 7 ? "no_show" : "completed") : "scheduled";
      book(pi, clin, day, start, minutes, type, { modality: isProvider && k % 3 === 0 ? "telehealth" : "in_person", status,
        location: isProvider ? "Exam 1" : "Injection room" });
      k++;
    }
  }

  // Today: a full morning, whatever day the demo is opened.
  const day = t;
  const today_ = [
    // [patient index, clinician, start, minutes, type, options]
    [0, "nurse", "08:30", 20, "injection", { location: "Injection room" }],
    [1, "nurse", "09:00", 20, "injection", { location: "Injection room" }],
    [5, "nurse", "09:30", 15, "lab_draw", { location: "Lab", notes: "Fasting labs: CBC, total T, estradiol, PSA" }],
    [11, "nurse", "10:30", 20, "injection", { location: "Injection room" }],
    [2, "nurse2", "08:45", 20, "injection", { location: "Injection room" }],
    [7, "nurse2", "10:00", 15, "lab_draw", { location: "Lab" }],
    [9, "provider", "09:00", 30, "follow_up", { location: "Exam 1" }],
    [4, "provider", "10:00", 45, "consult", { location: "Exam 1", notes: "New patient consult; baseline labs drawn last week" }],
    [3, "provider", "11:00", 30, "follow_up", { location: "Exam 1", notes: "Hematocrit recheck on hold" }],
    [6, "provider", "13:30", 30, "follow_up", { modality: "telehealth", notes: "Discuss urology referral" }],
    [10, "provider", "14:30", 30, "follow_up", { location: "Exam 1" }],
  ];
  for (const [pi, clin, start, min, type, opt] of today_) book(pi, clin, day, start, min, type, opt);

  // Later this week: a pellet insertion and a couple of extra lab draws (also on weekends, so the demo always has a week).
  book(8, "provider", addDays(t, 2), "15:00", 45, "pellet", { location: "Procedure room", notes: "Pellet reinsertion" });
  book(9, "nurse", addDays(t, 1), "08:30", 15, "lab_draw", { location: "Lab" });
  book(4, "nurse2", addDays(t, 3), "08:30", 15, "lab_draw", { location: "Lab", notes: "Repeat morning testosterone" });
};
