-- Clinic Ready EHR schema. Idempotent: safe to run on every start.
-- Conventions: ids are INTEGER PRIMARY KEY; timestamps are ISO-8601 UTC text
-- (datetime('now')); clinic-local dates are 'YYYY-MM-DD'; appointment times are
-- clinic-local 'YYYY-MM-DDTHH:MM'; money is integer cents.

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL,
  credentials TEXT,                         -- e.g. 'LCSW', 'MD', 'PMHNP-BC'
  role TEXT NOT NULL CHECK (role IN ('admin','clinician','frontdesk','billing')),
  npi TEXT,
  password_hash TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  failed_logins INTEGER NOT NULL DEFAULT 0,
  locked_until TEXT,
  last_login_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,                      -- sha256 of cookie value
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrf_token TEXT NOT NULL,
  flash TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY,
  ts TEXT NOT NULL DEFAULT (datetime('now')),
  user_id INTEGER REFERENCES users(id),
  action TEXT NOT NULL,                     -- e.g. 'view', 'create', 'update', 'sign', 'login', 'login_failed'
  entity_type TEXT,                         -- e.g. 'patient', 'note'
  entity_id INTEGER,
  patient_id INTEGER,
  ip TEXT,
  detail TEXT
);
CREATE INDEX IF NOT EXISTS idx_audit_patient ON audit_log(patient_id, ts);
CREATE INDEX IF NOT EXISTS idx_audit_user ON audit_log(user_id, ts);

CREATE TABLE IF NOT EXISTS patients (
  id INTEGER PRIMARY KEY,
  mrn TEXT NOT NULL UNIQUE,
  first_name TEXT NOT NULL,
  last_name TEXT NOT NULL,
  preferred_name TEXT,
  dob TEXT NOT NULL,
  sex_at_birth TEXT,
  gender_identity TEXT,
  pronouns TEXT,
  phone TEXT,
  email TEXT,
  address_line1 TEXT,
  address_line2 TEXT,
  city TEXT,
  state TEXT,
  zip TEXT,
  preferred_contact TEXT CHECK (preferred_contact IN ('phone','text','email') OR preferred_contact IS NULL),
  ok_voicemail INTEGER NOT NULL DEFAULT 0,
  emergency_name TEXT,
  emergency_relation TEXT,
  emergency_phone TEXT,
  primary_clinician_id INTEGER REFERENCES users(id),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive','discharged')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_patients_name ON patients(last_name, first_name);

CREATE TABLE IF NOT EXISTS insurance_policies (
  id INTEGER PRIMARY KEY,
  patient_id INTEGER NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  priority TEXT NOT NULL DEFAULT 'primary' CHECK (priority IN ('primary','secondary')),
  payer_name TEXT NOT NULL,
  member_id TEXT,
  group_number TEXT,
  subscriber_name TEXT,
  subscriber_relation TEXT,
  copay_cents INTEGER,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS allergies (
  id INTEGER PRIMARY KEY,
  patient_id INTEGER NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  substance TEXT NOT NULL,
  reaction TEXT,
  severity TEXT CHECK (severity IN ('mild','moderate','severe') OR severity IS NULL),
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS medications (
  id INTEGER PRIMARY KEY,
  patient_id INTEGER NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  dose TEXT,
  route TEXT,
  frequency TEXT,
  prescriber TEXT,
  start_date TEXT,
  end_date TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  notes TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS diagnoses (
  id INTEGER PRIMARY KEY,
  patient_id INTEGER NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  icd10_code TEXT NOT NULL,
  description TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','resolved')),
  is_primary INTEGER NOT NULL DEFAULT 0,
  onset_date TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS appointments (
  id INTEGER PRIMARY KEY,
  patient_id INTEGER NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  clinician_id INTEGER NOT NULL REFERENCES users(id),
  start_at TEXT NOT NULL,                   -- clinic-local 'YYYY-MM-DDTHH:MM'
  end_at TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('consult','new_patient','follow_up','injection','lab_draw','pellet','other')),
  modality TEXT NOT NULL DEFAULT 'in_person' CHECK (modality IN ('in_person','telehealth')),
  status TEXT NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled','checked_in','completed','no_show','cancelled','late_cancel')),
  location TEXT,
  telehealth_url TEXT,
  notes TEXT,                               -- scheduling notes only, not clinical
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_appt_start ON appointments(start_at);
CREATE INDEX IF NOT EXISTS idx_appt_patient ON appointments(patient_id, start_at);
CREATE INDEX IF NOT EXISTS idx_appt_clinician ON appointments(clinician_id, start_at);

CREATE TABLE IF NOT EXISTS notes (
  id INTEGER PRIMARY KEY,
  patient_id INTEGER NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  appointment_id INTEGER REFERENCES appointments(id) ON DELETE SET NULL,
  author_id INTEGER NOT NULL REFERENCES users(id),
  type TEXT NOT NULL CHECK (type IN ('trt_intake','trt_visit','visit','injection','lab_review','contact','discharge')),
  format TEXT NOT NULL DEFAULT 'soap' CHECK (format IN ('intake','soap','narrative')),
  content TEXT NOT NULL DEFAULT '{}',       -- JSON object of section -> text
  risk_level TEXT CHECK (risk_level IN ('none','low','moderate','high') OR risk_level IS NULL),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','signed')),
  service_date TEXT,
  signed_at TEXT,
  signed_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_notes_patient ON notes(patient_id, created_at);

CREATE TABLE IF NOT EXISTS note_addenda (
  id INTEGER PRIMARY KEY,
  note_id INTEGER NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  author_id INTEGER NOT NULL REFERENCES users(id),
  content TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS fee_schedule (
  cpt_code TEXT PRIMARY KEY,
  description TEXT NOT NULL,
  fee_cents INTEGER NOT NULL,
  active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS charges (
  id INTEGER PRIMARY KEY,
  patient_id INTEGER NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  appointment_id INTEGER REFERENCES appointments(id) ON DELETE SET NULL,
  date_of_service TEXT NOT NULL,
  cpt_code TEXT NOT NULL,
  modifier TEXT,
  units INTEGER NOT NULL DEFAULT 1,
  fee_cents INTEGER NOT NULL,
  diagnosis_codes TEXT,                     -- comma-separated ICD-10
  rendering_provider_id INTEGER REFERENCES users(id),
  bill_to TEXT NOT NULL DEFAULT 'insurance' CHECK (bill_to IN ('insurance','patient')),
  status TEXT NOT NULL DEFAULT 'unbilled' CHECK (status IN ('unbilled','billed','paid','denied','void')),
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_charges_patient ON charges(patient_id, date_of_service);

CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY,
  patient_id INTEGER NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  amount_cents INTEGER NOT NULL,
  method TEXT NOT NULL CHECK (method IN ('card','cash','check','ach','insurance','insurance_eft','insurance_check','adjustment')),
  reference TEXT,
  received_on TEXT NOT NULL,
  note TEXT,
  entered_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS appointment_requests (
  id INTEGER PRIMARY KEY,
  first_name TEXT NOT NULL,
  last_name TEXT NOT NULL,
  preferred_name TEXT,
  dob TEXT,
  phone TEXT,
  email TEXT,
  contact_method TEXT,
  ok_voicemail TEXT,
  care_for TEXT,
  service TEXT,
  visit_preference TEXT,
  insurance TEXT,
  reason TEXT,
  referral_source TEXT,
  status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','contacted','scheduled','closed')),
  patient_id INTEGER REFERENCES patients(id) ON DELETE SET NULL,
  handled_by INTEGER REFERENCES users(id),
  staff_notes TEXT,
  ip TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- ---------------------------------------------------------------------------
-- HIPAA hardening (see docs/hipaa/). users/sessions/audit_log columns are added in db.js migrate().
-- ---------------------------------------------------------------------------
-- Accounting of disclosures (45 CFR 164.528) and release tracking.
CREATE TABLE IF NOT EXISTS disclosures (
  id INTEGER PRIMARY KEY,
  patient_id INTEGER NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  disclosed_on TEXT NOT NULL,               -- 'YYYY-MM-DD'
  recipient TEXT NOT NULL,                  -- name / organization / address
  purpose TEXT NOT NULL,
  description TEXT NOT NULL,                -- what information was disclosed
  basis TEXT NOT NULL CHECK (basis IN ('authorization','patient_request','required_by_law','public_health','health_oversight','judicial','law_enforcement','treatment','payment','operations','other')),
  authorization_note_id INTEGER REFERENCES notes(id),  -- linked release-of-information consent
  includes_part2 INTEGER NOT NULL DEFAULT 0,          -- substance use disorder records (42 CFR Part 2)
  method TEXT,                              -- fax, mail, portal, secure email, in person
  entered_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_disclosures_patient ON disclosures(patient_id, disclosed_on);

-- Security events surfaced to administrators (failed-login bursts, unusual access, break-glass, etc.).
CREATE TABLE IF NOT EXISTS security_alerts (
  id INTEGER PRIMARY KEY,
  ts TEXT NOT NULL DEFAULT (datetime('now')),
  kind TEXT NOT NULL,                       -- e.g. 'failed_logins', 'bulk_access', 'after_hours', 'audit_chain_broken', 'backup_failed'
  severity TEXT NOT NULL DEFAULT 'medium' CHECK (severity IN ('low','medium','high')),
  user_id INTEGER REFERENCES users(id),
  patient_id INTEGER REFERENCES patients(id) ON DELETE SET NULL,
  detail TEXT,                              -- no PHI
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','acknowledged','resolved')),
  resolved_by INTEGER REFERENCES users(id),
  resolved_at TEXT,
  resolution_note TEXT
);
CREATE INDEX IF NOT EXISTS idx_security_alerts_status ON security_alerts(status, ts);

-- Patient pictures: profile photo, photo ID, insurance cards, other. Stored in the database so they are covered
-- by access control, the audit log and encrypted backups. Images are re-encoded client-side (EXIF stripped).
CREATE TABLE IF NOT EXISTS patient_images (
  id INTEGER PRIMARY KEY,
  patient_id INTEGER NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  category TEXT NOT NULL DEFAULT 'other' CHECK (category IN ('profile','photo_id','insurance_front','insurance_back','other')),
  caption TEXT,
  mime TEXT NOT NULL CHECK (mime IN ('image/jpeg','image/png','image/webp')),
  data BLOB NOT NULL,
  bytes INTEGER NOT NULL,
  is_profile INTEGER NOT NULL DEFAULT 0,
  uploaded_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_patient_images_patient ON patient_images(patient_id, created_at);

-- End-of-day outstanding-notes emails (src/digest.js). One row per user per day; runs record the scheduler.
CREATE TABLE IF NOT EXISTS digest_log (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  run_date TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('sent','nothing','failed')),
  detail TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (user_id, run_date)
);
CREATE TABLE IF NOT EXISTS digest_runs (
  run_date TEXT PRIMARY KEY,
  started_at TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at TEXT,
  sent INTEGER, skipped INTEGER, failed INTEGER
);

-- Clinic (practice) identity and branding. Exactly one row (id = 1). See src/clinic.js.
CREATE TABLE IF NOT EXISTS clinic_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  name TEXT NOT NULL,
  tagline TEXT,
  address1 TEXT, address2 TEXT, city TEXT, state TEXT, zip TEXT,
  phone TEXT, fax TEXT, email TEXT, website TEXT,
  npi TEXT, tax_id TEXT, taxonomy TEXT,
  color TEXT NOT NULL DEFAULT 'blue',
  logo BLOB, logo_mime TEXT,
  updated_by INTEGER REFERENCES users(id),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Calendar color for each appointment type (Administration → Appointment colors). Missing rows use defaults.
CREATE TABLE IF NOT EXISTS appointment_type_colors (
  type TEXT PRIMARY KEY,
  color TEXT NOT NULL CHECK (color GLOB '#[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- One row per server start. If the count resets after a deploy, the database didn't survive (disk not kept).
CREATE TABLE IF NOT EXISTS server_starts (
  id INTEGER PRIMARY KEY,
  started_at TEXT NOT NULL DEFAULT (datetime('now')),
  version TEXT
);

-- Client self check-in on their phone (src/routes/checkin.js). One row per appointment.
CREATE TABLE IF NOT EXISTS checkins (
  id INTEGER PRIMARY KEY,
  appointment_id INTEGER NOT NULL UNIQUE REFERENCES appointments(id) ON DELETE CASCADE,
  patient_id INTEGER NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  token_hash TEXT UNIQUE,
  token_expires_at TEXT,
  source TEXT NOT NULL DEFAULT 'link' CHECK (source IN ('link','lobby')),
  step TEXT NOT NULL DEFAULT 'contact',
  started_at TEXT,
  completed_at TEXT,
  contact_changes TEXT,
  contact_applied INTEGER NOT NULL DEFAULT 0,
  insurance_changed INTEGER,
  insurance_payer TEXT,
  insurance_member_id TEXT,
  consent_name TEXT,
  consent_at TEXT,
  trt_visit_id INTEGER REFERENCES trt_visits(id) ON DELETE SET NULL,
  flagged INTEGER NOT NULL DEFAULT 0,
  quick INTEGER NOT NULL DEFAULT 0,
  link_sent_at TEXT,
  link_sent_via TEXT,
  reviewed_by INTEGER REFERENCES users(id),
  reviewed_at TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_checkins_patient ON checkins(patient_id, created_at);

-- Front-desk check-in kiosks (e.g. an iPad in the lobby). The device keeps a long-lived cookie; only its hash is stored.
CREATE TABLE IF NOT EXISTS checkin_kiosks (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_used_at TEXT,
  revoked_at TEXT
);

-- Sales leads from the ChartReady website's "Book a demo" form (src/routes/product.js). Not patient data.
CREATE TABLE IF NOT EXISTS sales_leads (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  phone TEXT,
  organization TEXT,
  role TEXT,
  clinicians TEXT,
  state TEXT,
  message TEXT,
  status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','contacted','demo_scheduled','won','lost')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT
);

-- ---------------------------------------------------------------------------------------------------------------
-- Hormone therapy (testosterone replacement, TRT). Turned on per clinic (clinic_settings.trt_enabled). routes/trt.js
-- ---------------------------------------------------------------------------------------------------------------
-- One program per client: the current regimen. Changes are audited; the dose log keeps what was actually given.
CREATE TABLE IF NOT EXISTS trt_programs (
  id INTEGER PRIMARY KEY,
  patient_id INTEGER NOT NULL UNIQUE REFERENCES patients(id),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('evaluating', 'active', 'paused', 'stopped')),
  medication TEXT NOT NULL,
  dose_mg REAL,
  route TEXT,
  frequency_days INTEGER,
  ancillary TEXT,
  prescriber_id INTEGER REFERENCES users(id),
  start_date TEXT,
  goals TEXT,
  stop_reason TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Lab results. Units: total T ng/dL, free T pg/mL, estradiol pg/mL, hematocrit %, hemoglobin g/dL, PSA ng/mL, LH/FSH mIU/mL.
CREATE TABLE IF NOT EXISTS trt_labs (
  id INTEGER PRIMARY KEY,
  patient_id INTEGER NOT NULL REFERENCES patients(id),
  drawn_on TEXT NOT NULL,
  timing TEXT,
  total_t REAL, free_t REAL, estradiol REAL, hematocrit REAL, hemoglobin REAL, psa REAL, lh REAL, fsh REAL,
  notes TEXT,
  entered_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_trt_labs_patient ON trt_labs(patient_id, drawn_on);

-- Controlled-substance stock (testosterone is Schedule III). One row per lot received.
CREATE TABLE IF NOT EXISTS trt_lots (
  id INTEGER PRIMARY KEY,
  product TEXT NOT NULL,
  ndc TEXT,
  lot_number TEXT NOT NULL,
  expiration TEXT NOT NULL,
  concentration_mg_ml REAL NOT NULL,
  supplier TEXT,
  invoice TEXT,
  received_on TEXT NOT NULL,
  received_by INTEGER REFERENCES users(id),
  closed_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Doses given in clinic or dispensed for home use. Never deleted: a mistake is voided with a reason.
CREATE TABLE IF NOT EXISTS trt_doses (
  id INTEGER PRIMARY KEY,
  patient_id INTEGER NOT NULL REFERENCES patients(id),
  given_on TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('administered', 'dispensed')),
  medication TEXT NOT NULL,
  lot_id INTEGER REFERENCES trt_lots(id),
  dose_mg REAL,
  volume_ml REAL,
  days_supply INTEGER,
  site TEXT,
  notes TEXT,
  given_by INTEGER REFERENCES users(id),
  voided_at TEXT, voided_by INTEGER REFERENCES users(id), void_reason TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_trt_doses_patient ON trt_doses(patient_id, given_on);

-- Running record for every lot: received, administered, dispensed, wasted (witnessed), adjusted. Append-only.
-- quantity_ml is signed: positive adds stock, negative removes it. On hand = SUM(quantity_ml) per lot.
CREATE TABLE IF NOT EXISTS trt_ledger (
  id INTEGER PRIMARY KEY,
  lot_id INTEGER NOT NULL REFERENCES trt_lots(id),
  event TEXT NOT NULL CHECK (event IN ('received', 'administered', 'dispensed', 'wasted', 'adjustment', 'void')),
  quantity_ml REAL NOT NULL,
  occurred_on TEXT NOT NULL,
  patient_id INTEGER REFERENCES patients(id),
  dose_id INTEGER REFERENCES trt_doses(id),
  witness_id INTEGER REFERENCES users(id),
  reason TEXT,
  user_id INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_trt_ledger_lot ON trt_ledger(lot_id);

-- Visit check: vitals and a simple 0-10 symptom check (not a licensed questionnaire).
CREATE TABLE IF NOT EXISTS trt_visits (
  id INTEGER PRIMARY KEY,
  patient_id INTEGER NOT NULL REFERENCES patients(id),
  visit_date TEXT NOT NULL,
  bp_sys INTEGER, bp_dia INTEGER, heart_rate INTEGER, weight_lb REAL,
  energy INTEGER, libido INTEGER, mood INTEGER, sleep INTEGER,
  erectile INTEGER, focus INTEGER,
  side_effects TEXT,
  source TEXT NOT NULL DEFAULT 'staff' CHECK (source IN ('staff','checkin','note')),
  note_id INTEGER REFERENCES notes(id) ON DELETE SET NULL,
  entered_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_trt_visits_patient ON trt_visits(patient_id, visit_date);

-- Alert thresholds and lab schedule, set by the clinic's medical director. One row.
CREATE TABLE IF NOT EXISTS trt_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  hct_max REAL NOT NULL DEFAULT 54,
  psa_max REAL NOT NULL DEFAULT 4,
  psa_rise REAL NOT NULL DEFAULT 1.4,
  t_low REAL NOT NULL DEFAULT 450,
  t_high REAL NOT NULL DEFAULT 600,
  first_labs_days INTEGER NOT NULL DEFAULT 90,
  labs_every_days INTEGER NOT NULL DEFAULT 180,
  updated_by INTEGER REFERENCES users(id),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- ---------------------------------------------------------------------------------------------------------------
-- Prescriptions (routes/rx.js). Written and signed by a prescriber (users.can_prescribe), printed for a wet signature,
-- faxed, phoned in, or recorded after entry in an outside e-prescribing system. Never deleted: voided or discontinued.
-- ---------------------------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS prescriptions (
  id INTEGER PRIMARY KEY,
  patient_id INTEGER NOT NULL REFERENCES patients(id),
  prescriber_id INTEGER NOT NULL REFERENCES users(id),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'discontinued', 'voided')),
  drug TEXT NOT NULL,
  strength TEXT,
  dosage_form TEXT,
  route TEXT,
  sig TEXT NOT NULL,
  quantity REAL NOT NULL,
  quantity_unit TEXT NOT NULL,
  days_supply INTEGER,
  refills INTEGER NOT NULL DEFAULT 0,
  schedule TEXT NOT NULL DEFAULT '' CHECK (schedule IN ('', 'II', 'III', 'IV', 'V')),
  daw INTEGER NOT NULL DEFAULT 0,
  diagnosis TEXT,
  pharmacy TEXT,
  pharmacy_phone TEXT,
  pharmacy_note TEXT,
  delivery TEXT NOT NULL CHECK (delivery IN ('print', 'fax', 'phone', 'external')),
  pdmp_checked INTEGER NOT NULL DEFAULT 0,
  written_on TEXT NOT NULL,
  signed_at TEXT NOT NULL DEFAULT (datetime('now')),
  prints INTEGER NOT NULL DEFAULT 0,
  medication_id INTEGER REFERENCES medications(id),
  renewed_from INTEGER REFERENCES prescriptions(id),
  ended_at TEXT, ended_by INTEGER REFERENCES users(id), end_reason TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_prescriptions_patient ON prescriptions(patient_id, written_on);
CREATE INDEX IF NOT EXISTS idx_prescriptions_prescriber ON prescriptions(prescriber_id, written_on);

-- ---------------------------------------------------------------------------------------------------------------
-- FHIR R4 API (routes/fhir.js). Read-only. Outside systems sign in as an API client (OAuth 2.0 client credentials).
-- ---------------------------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS fhir_clients (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  client_id TEXT NOT NULL UNIQUE,
  secret_hash TEXT NOT NULL,
  scopes TEXT NOT NULL DEFAULT 'system/*.read',
  include_part2 INTEGER NOT NULL DEFAULT 0,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_used_at TEXT,
  revoked_at TEXT
);
-- Access tokens (stored as sha256; the token itself is shown only to the client). One hour each.
CREATE TABLE IF NOT EXISTS fhir_tokens (
  token_hash TEXT PRIMARY KEY,
  client_ref INTEGER NOT NULL REFERENCES fhir_clients(id),
  scopes TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- SMART App Launch: one-time authorization codes (stored as sha256), valid 2 minutes.
CREATE TABLE IF NOT EXISTS fhir_auth_codes (
  code_hash TEXT PRIMARY KEY,
  client_ref INTEGER NOT NULL REFERENCES fhir_clients(id),
  user_id INTEGER REFERENCES users(id),             -- staff member who approved, or
  portal_account_id INTEGER REFERENCES portal_accounts(id), -- the client who approved (patient portal)
  patient_id INTEGER REFERENCES patients(id),
  scopes TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT,
  nonce TEXT,
  expires_at TEXT NOT NULL,
  used_at TEXT
);
-- Signing key for OpenID Connect id_tokens (private key encrypted at rest when EHR_DATA_KEY is set).
CREATE TABLE IF NOT EXISTS fhir_keys (
  kid TEXT PRIMARY KEY,
  private_pem TEXT NOT NULL,
  public_jwk TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- private_key_jwt assertion IDs already used (replay protection), kept until they expire.
CREATE TABLE IF NOT EXISTS fhir_jtis (
  jti TEXT PRIMARY KEY,
  expires_at TEXT NOT NULL
);
-- Bulk Data $export jobs and their NDJSON output (deleted 24 hours after completion).
CREATE TABLE IF NOT EXISTS fhir_exports (
  id TEXT PRIMARY KEY,
  client_ref INTEGER NOT NULL REFERENCES fhir_clients(id),
  status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done', 'error')),
  request_url TEXT NOT NULL,
  transaction_time TEXT NOT NULL,
  error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at TEXT
);
CREATE TABLE IF NOT EXISTS fhir_export_files (
  export_id TEXT NOT NULL REFERENCES fhir_exports(id) ON DELETE CASCADE,
  n INTEGER NOT NULL,
  type TEXT NOT NULL,
  count INTEGER NOT NULL,
  ndjson TEXT NOT NULL,
  PRIMARY KEY (export_id, n)
);

-- ---------------------------------------------------------------------------------------------------------------
-- Patient portal (routes/portal.js). Clients get an account only by staff invitation. Separate from staff users.
-- ---------------------------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS portal_accounts (
  id INTEGER PRIMARY KEY,
  patient_id INTEGER NOT NULL UNIQUE REFERENCES patients(id),
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  failed_logins INTEGER NOT NULL DEFAULT 0,
  locked_until TEXT,
  last_login_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS portal_sessions (
  id TEXT PRIMARY KEY,                       -- sha256 of the cookie value
  account_id INTEGER NOT NULL REFERENCES portal_accounts(id) ON DELETE CASCADE,
  csrf_token TEXT NOT NULL,
  flash TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL
);
-- One-time links: invitations from staff (7 days) and password resets (1 hour). Stored as sha256.
CREATE TABLE IF NOT EXISTS portal_tokens (
  token_hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('invite', 'reset')),
  patient_id INTEGER NOT NULL REFERENCES patients(id),
  created_by INTEGER REFERENCES users(id),
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- Secure messages between a client and the clinic. Notifications by email/text never include the message.
CREATE TABLE IF NOT EXISTS portal_messages (
  id INTEGER PRIMARY KEY,
  patient_id INTEGER NOT NULL REFERENCES patients(id),
  thread_id INTEGER,                         -- id of the first message in the conversation
  from_patient INTEGER NOT NULL,             -- 1 = client wrote it, 0 = staff
  staff_user_id INTEGER REFERENCES users(id),
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  read_at TEXT,                              -- read by the other side
  handled_at TEXT, handled_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_portal_messages_patient ON portal_messages(patient_id, created_at);

-- Saved pharmacies for prescriptions (routes/rx.js). Clinic-wide list.
CREATE TABLE IF NOT EXISTS pharmacies (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  address TEXT,
  phone TEXT,
  fax TEXT,
  ncpdp TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- Clinic-managed pick lists (src/lists.js): rooms/locations, programs/tracks, therapy groups.
CREATE TABLE IF NOT EXISTS clinic_lists (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('room', 'program', 'group')),
  label TEXT NOT NULL,
  sort INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (kind, label)
);
