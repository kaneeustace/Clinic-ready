# ChartReady: behavioral health EHR

ChartReady is a hosted EHR for outpatient and IOP behavioral health clinics, sold as a monthly subscription.
Each customer clinic gets its own copy (server, disk and database), branded with the clinic's name and logo.

This repo has three parts:

1. **The EHR** in `ehr/`: a Node.js + SQLite app (no build step).
2. **The ChartReady sales site** at `/software` (features, pricing, security, "Book a demo" form → Administration → Sales leads).
   `EHR_SITE_MODE` picks what the site root shows: `product` (sales page, default), `clinic` (the sample clinic website below) or `ehr` (straight to sign-in, for customer clinics).
3. **A sample clinic website** (static HTML/CSS/JS in the repo root) that a clinic can adapt; its contact form feeds the EHR's intake requests.

**Selling it:** start with `ehr/docs/selling/` — the launch guide for each new clinic, and the sales kit in `ehr/docs/selling/kit/` (one-pager, security overview, demo script, onboarding guide, owner launch checklist and draft agreements for attorney review).

> ⚠️ **Demo/prototype. Do not enter real patient information yet.** The EHR follows HIPAA-minded practices: role-based access, audit logging, session timeouts, CSRF protection, no-store caching and e-signatures. Software alone doesn't make an organization HIPAA compliant, though. See [Before using real PHI](#before-using-real-phi).

## Quick start

```sh
cd ehr
npm install
npm run seed      # creates ehr/data/ehr.sqlite with demo staff + synthetic patients
npm start         # http://localhost:3000 (site)  ·  http://localhost:3000/ehr (EHR)
npm test          # 97 tests
```

Requires Node.js 22.5 or newer, which has SQLite built in. There's no build step, and the only dependency is Express.

Demo logins all use the password `Demo-Password-2026!`:

| Role | Email | Can |
|---|---|---|
| Admin | admin@example.com | Everything, plus user management, the audit log and the fee schedule |
| Clinician | therapist@example.com, counselor@example.com, prescriber@example.com | Charts, notes, treatment plans, measures, scheduling; view billing |
| Front desk | frontdesk@example.com | Patients (non-clinical), scheduling, website requests; view billing |
| Billing | billing@example.com | Patients (non-clinical), charges, payments, superbills |

## Deploy (always-on link)

**Render (can be done from a phone):**
1. Sign in at render.com with GitHub. Choose **New → Blueprint** and pick this repo and branch. Render reads `render.yaml`.
2. When asked, enter `EHR_ADMIN_EMAIL` (your email) and `EHR_ADMIN_PASSWORD`. The password needs 12+ characters and 3 of: lowercase, uppercase, number, symbol.
3. Deploy. Open `https://<your-app>.onrender.com/ehr` and sign in.
4. Create your staff accounts under **Admin → Users**. Then delete `EHR_ADMIN_PASSWORD` from the Render environment settings; it's only used on first boot.

The blueprint uses a paid instance with a 1 GB persistent disk (the free tier would erase the database on every restart). Production mode creates **no demo accounts or demo data**. To deploy a throwaway demo instead, add `EHR_DEMO=1`.

**Anywhere else:** use the root `Dockerfile` (mount a volume at `/var/data`). It's the same setup.

## Website

| File | Page |
|---|---|
| `index.html` | Home |
| `services.html` | Therapy, psychiatry, family, teens, groups, telehealth, conditions |
| `approach.html` | Our approach / about |
| `team.html` | Clinician profiles (placeholders) |
| `insurance.html` | Insurance, self-pay rates, Good Faith Estimate |
| `new-patients.html` | First-visit guide + FAQ |
| `contact.html` | Contact info and appointment request form (posts to `/api/appointment-requests`) |
| `crisis.html` | Crisis resources (988 etc.) |
| `privacy.html` | Website privacy, NPP summary, nondiscrimination, accessibility |

The crisis bar, header and footer are copied into every page. If you change one, change it on every page.

## EHR features

- **Patients & chart:** search, demographics, contacts, insurance, allergies, medications, ICD-10 problem list (with common behavioral health codes), and duplicate detection.
- **Scheduling:** week and day calendars per clinician, conflict detection, recurring weekly series, check-in/complete/no-show/cancel with reasons, and telehealth links.
- **Clinical notes:** intake, progress (DAP/SOAP), psychiatry, contact, discharge and psychotherapy notes.
  - Psychotherapy notes are visible only to their author.
  - Notes have structured MSE and risk assessment, and are validated before signing.
  - Signing requires re-entering your password, and signed notes can't be changed; corrections go in addenda.
- **Treatment plans:** problems, goals, objectives and interventions, with draft → active → superseded/completed and review dates.
- **Patient pictures:** a Pictures tab on every chart for a profile photo (shown in the chart banner for identification), photo ID, insurance cards and other images. Pictures are resized and stripped of location data in the browser, stored in the encrypted-backup database, served only to signed-in staff, and every view/upload/delete is audited.
- **Prescriptions:** PMHNPs and other nurse practitioners, MDs, DOs, PAs and APRNs can prescribe automatically based on their credentials; an administrator can switch anyone on or off (Administration → Users → Prescribing: DEA number with check-digit validation, expiry, state license). Each chart has a Prescriptions tab: write from scratch or from a template (testosterone cypionate/enanthate/gel, injection supplies), sign with your password, then print for a hand signature (quantity and refills written in words; reprints are marked COPY), fax, phone in, or record it as entered in an outside e-prescribing system. Built-in federal rules: no refills for C-II, at most 5 refills within 6 months for C-III–V, DEA number required for controlled substances, C-II can't be faxed or phoned in, PDMP check confirmation for controlled substances. Allergy and duplicate checks, renew/discontinue/void (never deleted), signed prescriptions go on the medication list, and a prescription log with a controlled-only filter and CSV. Electronic sending of controlled substances (EPCS) is not included.
- **Launch readiness** (Administration → Launch readiness): checks persistent storage, encrypted backups, data-encryption key, production/HTTPS settings, public URL, demo mode off, intact audit log, required two-factor, clinic details, staff, fee schedule and prescriber DEA numbers, and lists the agreements only the clinic can confirm (BAAs, attorney review, risk assessment). The server log repeats any blockers at startup.
- **Patient portal (`/portal`):** clients get an account only from a staff invitation (chart → Portal tab: copy the link, show a QR code, or email/text it). Setting up confirms the client's date of birth. Clients see upcoming appointments and check in with one tap, message their care team, read their record (allergies, medications, health concerns, screening scores and labs, treatment plan goals, signed visit notes), download it as FHIR, and connect health apps through SMART on FHIR (their own record only). Staff answer from the chart or the Messages inbox (with an unanswered count in the sidebar). Emails and texts never contain clinical details. Psychotherapy notes are never shown; showing signed notes can be turned off in Clinic settings → Programs. Separate accounts and sessions from staff, lockout after 5 failed sign-ins, password reset by email. Parent/guardian (proxy) access isn't supported yet.
- **FHIR R4 API (read-only), built to US Core 6.1, SMART App Launch and Bulk Data:** `/fhir`. Backend services sign in with a client secret or a signed JWT (private_key_jwt); SMART apps use authorization code + PKCE with a staff consent screen, patient/ and user/ scopes, and OpenID `id_token`s. Patient, Practitioner, Organization, Encounter, Appointment, Condition, AllergyIntolerance, MedicationRequest, MedicationStatement, Observation (labs, vitals, screening scores, LOINC), Coverage, DocumentReference (signed notes), CarePlan, Goal, CareTeam, `Patient/$everything` and bulk `$export` (NDJSON). Psychotherapy notes are never shared; 42 CFR Part 2 data only when allowed; every call audited. Administrators register clients under Administration → API access (FHIR). See `ehr/docs/fhir-api.md`.
- **Hormone therapy (TRT), optional:** turned on in Clinic settings → Programs. Adds a Hormone therapy chart tab (regimen, prescriber, labs table, doses given in clinic or dispensed with lot and injection site, vitals and a 0–10 symptom check), a client list with next dose / labs due and alerts, and a Schedule III stock record (lots received, every dose deducted, witnessed waste, admin-only count corrections, void returns stock, CSV export). Alert defaults follow the Endocrine Society 2018 guideline (hematocrit > 54%, PSA > 4 or a rise > 1.4 ng/mL in 12 months, testosterone target 400–700 ng/dL, labs 90 days after starting then every 180) and are editable by an administrator. Alerts are reminders, not orders.
- **Level of care & census:** each chart has a Level of care tab (current level with ASAM level and program, step-up/step-down history with reasons, discharge, and payer authorizations with days/sessions used, next utilization review and expiry alerts). The current level shows in the chart banner. The Census page shows who is at each level on any date, admissions/discharges, and reviews due; the dashboard lists reviews due in the next 3 days. A signed ASAM assessment that recommends a different level is flagged.
- **End-of-day note emails:** each clinician gets an email before they leave (default 4:30 PM, Monday–Friday) with how many sessions still need a note, drafts to sign, co-signatures owed and how many are overdue, plus a sign-in link. No patient information is included. Staff can turn it off on their Account page; admins set it up and send tests at Administration → End-of-day note emails. Configure with `EHR_MAIL_PROVIDER` (`resend` or `smtp`), `EHR_MAIL_FROM`, `RESEND_API_KEY` or `EHR_SMTP_*`, `EHR_DIGEST_TIME`, `EHR_DIGEST_DAYS`.
- **iPhone / Android app:** the EHR installs to the home screen as an app (Safari → Share → Add to Home Screen; Chrome → Install app). It opens full-screen with its own icon and updates automatically. The service worker caches no patient information, only an offline page.
- **Note scanner (PDF):** upload a PDF note (from another system, or scanned/handwritten) and pick the payer (commercial, Medicare, Medicaid, AHCCCS); the AI returns the same compliance findings as the in-EHR check. The PDF is sent to the AI and discarded, never stored. Needs AI review turned on.
- **Selling to other clinics:** Administration → Clinic settings sets each clinic's name, logo, address, NPI, tax ID and brand color (used across the app, printouts, superbills and emails); the first-run setup asks for the clinic name; `/ops/status` (token-protected, counts only) and Administration → Customers let you watch every clinic you host. See `ehr/docs/selling/launch-a-clinic.md` and `deploy/new-clinic.render.yaml`.
- **Client check-in on their phone:** clients check in at `/checkin` (last name + date of birth for today's appointment) or from a link staff send from the appointment page. Steps: confirm or update contact details (held for staff review), new insurance with card photos, PHQ-9/GAD-7 when not done in 14 days (a positive self-harm item shows crisis resources and alerts staff), and a typed consent signature. The appointment is marked checked in; staff see it on the dashboard and under Schedule → Check-ins. Returning clients (checked in within 30 days, `EHR_CHECKIN_REPEAT_DAYS`) get a one-tap "Welcome back" check-in; the Check-ins page shows a roster card per group session ("3 of 5 here"). Links go out automatically before each appointment (`EHR_CHECKIN_LEAD_MINUTES`, default 60) by email or by text through Twilio (`TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM`), using the client's preferred contact method. A front-desk iPad becomes a kiosk under Check-ins → Set up a kiosk; it resets itself between clients.
- **Lobby QR poster and onboarding:** Check-ins → Print lobby QR poster (QR code to the check-in page, generated in-house). New clinics see a self-updating "Get your clinic ready" checklist on the admin dashboard.
- **Measurement-based care:**
  - PHQ-9 and GAD-7 with exact scoring and severity bands.
  - Trend charts with response/remission indicators.
  - PHQ-9 item-9 safety flags show on the chart header and the dashboard.
- **Billing:**
  - Fee schedule (CPT), charges from completed visits, and a work queue of visits that haven't been charged.
  - Claim status workflow, payments and adjustments, and a patient ledger with a running balance.
  - Printable superbills.
- **Website intake:**
  - The contact form posts to `/api/appointment-requests`, which has a honeypot and a rate limit.
  - Staff work the requests from an inbox, can see duplicate matches, and can convert a request to a patient in one click.
- **Admin & security:**
  - Users and roles, password policy and lockout, and password resets.
  - Audit log viewer with CSV export.
  - Per-patient access reports (an accounting of disclosures).
  - Idle session timeout (30 min) and CSRF tokens.
  - Strict CSP and security headers, plus `Cache-Control: no-store` on all EHR pages.

### Code layout

```
ehr/
  server.js            entry point (PORT, EHR_DB_PATH, EHR_TZ, TRUST_PROXY, NODE_ENV)
  src/app.js           express app, security headers, site + EHR + API mounting
  src/schema.sql       database schema
  src/auth.js          scrypt passwords, sessions, CSRF, login/logout, requirePerm
  src/permissions.js   role → permission map
  src/audit.js         audit(req, action, entity, id, patientId)
  src/views.js         escaping html`` templates, layout, chart header, formatters
  src/routes/*.js      feature modules (patients, schedule, notes, clinical, billing, requests, admin, dashboard)
  src/seeds/*.js       synthetic demo data per module
  public/              EHR CSS/JS
  test/                node:test suites (npm test)
```

### Configuration

| Env var | Default | Purpose |
|---|---|---|
| `PORT` | 3000 | HTTP port |
| `EHR_DB_PATH` | `ehr/data/ehr.sqlite` | Database file |
| `EHR_TZ` | `America/New_York` | Clinic time zone for dates and schedules |
| `EHR_IDLE_MINUTES` | 30 | Idle sign-out |
| `NODE_ENV=production` | | Secure cookies + HSTS |
| `TRUST_PROXY` | | Set (e.g. `1`) behind a reverse proxy so client IPs and HTTPS are detected |

## Before using real PHI

These are organizational and infrastructure steps, not code:

- [ ] Host on HIPAA-eligible infrastructure under a signed **BAA**, with encryption at rest (encrypted disk or volume) and TLS everywhere.
- [ ] Run behind HTTPS with `NODE_ENV=production` and `TRUST_PROXY` set. Back up the database encrypted, and test restores.
- [ ] Complete a HIPAA **security risk assessment** and written policies: access, workforce training, incident response, retention.
- [ ] Add **multi-factor authentication** for staff, which isn't built in yet.
- [ ] Have counsel review consent forms, the NPP, 42 CFR Part 2 handling (substance use records) and minors' consent rules for your state.
- [ ] Have someone outside the team do a security review and a penetration test.
- [ ] For claims, connect a clearinghouse (837/835) or export superbills. Electronic claims aren't included.
- [ ] Remove the demo banner and seed accounts.

## Website launch checklist

- [ ] Replace every `[placeholder]`, `$[amount]`, the address, the phone number `(555) 010-0123` and `hello@example.com`.
- [ ] Replace the sample clinician profiles in `team.html` with real bios and photos.
- [ ] Replace the homepage stats with real figures, or remove them.
- [ ] Have legal/compliance counsel review `privacy.html` and the Good Faith Estimate language.
- [ ] Add your county crisis line on `crisis.html`.
- [ ] Don't add tracking pixels to pages with health-related forms (see HHS guidance on online tracking).
