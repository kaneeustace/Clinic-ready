"use strict";
// Demo patient portal: Jordan Rivera (fictional) has an account and a short message thread with the nurse.
const { hashPassword } = require("../auth");

module.exports = function seedPortal(db, ctx) {
  if (process.env.EHR_DEMO !== "1") return;
  const P = ctx.patients;
  if (!P.length) return;
  const pid = P[0];
  db.prepare("INSERT INTO portal_accounts (patient_id, email, password_hash) VALUES (?, 'jordan.rivera@example.com', ?)").run(pid, hashPassword(ctx.password));
  const ins = db.prepare("INSERT INTO portal_messages (patient_id, thread_id, from_patient, staff_user_id, subject, body, created_at, read_at, handled_at) VALUES (?, ?, ?, ?, ?, ?, datetime('now', ?), ?, ?)");
  const ago = (h) => new Date(Date.now() - h * 3600e3).toISOString().replace("T", " ").slice(0, 19);
  const subject = "Moving my injection to the morning";
  const first = Number(ins.run(pid, null, 1, null, subject,
    "I'm travelling for work next week. Can I come in early on Monday for my shot instead of Tuesday afternoon?", "-26 hours", ago(25.5), ago(25)).lastInsertRowid);
  db.prepare("UPDATE portal_messages SET thread_id = ? WHERE id = ?").run(first, first);
  ins.run(pid, first, 0, ctx.users.nurse, `Re: ${subject}`,
    "Monday at 8:30 works, a day early is fine for your weekly dose. I've moved it and you'll get a reminder the day before.", "-25 hours", null, null);
  ins.run(pid, first, 1, null, `Re: ${subject}`, "Perfect, thank you. Are my labs due soon too?", "-2 hours", null, null);
};
