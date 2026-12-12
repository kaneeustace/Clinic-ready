"use strict";
// Demo clinic identity (fictional): shows what a customer's branded copy looks like.
module.exports = function seedClinic(db) {
  if (process.env.EHR_DEMO !== "1") return; // tests keep the default identity
  db.prepare(`UPDATE clinic_settings SET name = 'Summit Men''s Health', tagline = 'Demo clinic · fictional data',
    address1 = '7200 E Example Rd, Suite 110', city = 'Scottsdale', state = 'AZ', zip = '85251', phone = '(480) 555-0142',
    npi = '1234567893', tax_id = '86-0000000', color = 'blue' WHERE id = 1`).run();
};
