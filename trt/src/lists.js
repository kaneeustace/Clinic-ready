"use strict";
/*
 * Clinic-managed pick lists (table clinic_lists): rooms and locations.
 * Managed by administrators under Administration → Clinic lists (routes/clinic.js). Used as dropdown options
 * (with "Other") on the schedule.
 */
const KINDS = { room: "Rooms and locations" };
const DEFAULTS = {
  room: ["Exam room 1", "Exam room 2", "Injection room", "Lab draw"],
};

/** Active labels for a kind, in order. Seeds sensible defaults the first time a kind is used. */
function getList(db, kind) {
  if (!KINDS[kind]) return [];
  let rows;
  try { rows = db.prepare("SELECT label FROM clinic_lists WHERE kind = ? AND active = 1 ORDER BY sort, label").all(kind); } catch { return []; }
  if (!rows.length && !db.prepare("SELECT 1 FROM clinic_lists WHERE kind = ?").get(kind)) {
    const ins = db.prepare("INSERT OR IGNORE INTO clinic_lists (kind, label, sort) VALUES (?, ?, ?)");
    DEFAULTS[kind].forEach((l, i) => ins.run(kind, l, i));
    rows = db.prepare("SELECT label FROM clinic_lists WHERE kind = ? AND active = 1 ORDER BY sort, label").all(kind);
  }
  return rows.map((r) => r.label);
}

module.exports = { KINDS, DEFAULTS, getList };
