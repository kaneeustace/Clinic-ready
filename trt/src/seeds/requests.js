"use strict";
// Extra synthetic website consult requests (various ages and statuses) for the Requests inbox demo. Fictional.
const { REQUEST_SERVICE } = require("../seed");

module.exports = function seedRequests(db) {
  const ins = db.prepare(`INSERT INTO appointment_requests (first_name, last_name, preferred_name, dob, phone, email, contact_method,
    ok_voicemail, care_for, service, visit_preference, insurance, reason, referral_source, status, staff_notes, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now', ?), datetime('now', ?))`);
  const service = REQUEST_SERVICE || "not_sure";
  const rows = [
    ["Jordan", "Demo", null, "1979-03-12", "(555) 010-2003", "jordan.demo@example.com", "text", "yes", "myself", service, "in_person",
      "Demo Health PPO", "On testosterone from another clinic and moving to the area. Would like to transfer care.", "search", "contacted",
      "Left voicemail; asked him to bring his last two lab reports.", "-3 days"],
    ["Morgan", "Placeholder", "Mo", "1968-11-02", "(555) 010-2004", null, "phone", "no", "myself", service, "either",
      "", "Erectile problems and low energy. Not sure if it's testosterone.", "doctor", "new", null, "-5 hours"],
    ["Quinn", "Synthetic", null, null, "(555) 010-2006", "quinn@example.com", "email", "no", "myself", service, "either",
      "", "Asked about pricing only.", "social_media", "closed", "Sent self-pay prices; not booking at this time.", "-21 days"],
  ];
  for (const r of rows) { const age = r.pop(); ins.run(...r, age, age); }
};
