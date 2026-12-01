# ChartReady TRT build contract (temporary)

Written by Step 0. The parallel work packages (WP-A to WP-F) build against these values. The final integration pass deletes this file.

## Fixed values

### Appointment types
`consult, new_patient, follow_up, injection, lab_draw, pellet, other`

They are set in `src/schema.sql` (`appointments.type` CHECK), `routes/schedule.js TYPES`, `appt-colors.js DEFAULTS` and `seed.js`. The seed books `follow_up` slots for the provider and `injection` slots for the nurses.

### Note types (key, format)
| Key | Format | Label (Step 0) |
|---|---|---|
| `trt_intake` | `intake` | TRT intake |
| `trt_visit` | `soap` | TRT visit |
| `visit` | `soap` | Visit note (ED, weight, other problems) |
| `injection` | `narrative` | Injection note |
| `lab_review` | `narrative` | Lab review |
| `contact` | `narrative` | Contact note |
| `discharge` | `narrative` | Stop therapy / discharge |

- Schema: `notes.type` CHECK has exactly these keys. `notes.format` CHECK is `('intake','soap','narrative')`, default `'soap'`.
- `routes/notes.js` holds placeholder templates for all seven types, built from plain textarea/text fields. WP-B replaces them with the full templates.
- Values already set in notes.js:
  - `CLONE_TYPES = trt_visit, visit, trt_intake, discharge`
  - `COMPLIANCE_TYPES = trt_visit, visit, trt_intake, injection`
  - `APPT_DEFAULT_TYPE`: consult and new_patient → trt_intake; follow_up → trt_visit; injection → injection; lab_draw → lab_review; pellet → visit
  - default new-note type is `trt_visit`
- `fhir/resources.js NOTE_LOINC` covers all seven types, and `NEVER_SHARED_NOTES = []`.

### Demo users (`seed.js USERS`, `test/helpers.js login(key)`)
| Key | Email | Name | Role | Credentials |
|---|---|---|---|---|
| `admin` | admin@example.com | Alex Admin | admin | none |
| `provider` | provider@example.com | Pat Provider | clinician | FNP-C (prescriber, auto-enabled) |
| `physician` | physician@example.com | Dana Physician | clinician | MD (prescriber, medical director) |
| `nurse` | nurse@example.com | Taylor Nurse | clinician | RN (not a prescriber) |
| `nurse2` | nurse2@example.com | Casey Nurse | clinician | LPN |
| `frontdesk` | frontdesk@example.com | Frankie Frontdesk | frontdesk | none |
| `billing` | billing@example.com | Bailey Biller | billing | none |

- Patient-to-clinician mapping (old → new): therapist → nurse, therapist2 → nurse2, prescriber → provider.
- `seeds/85-rx.js` gives the `provider` the demo DEA and licence. `seeds/80-trt.js` uses the `provider`.
- Tests were updated with sed: `login("therapist2"|"therapist"|"prescriber")`, `users.*`, emails, "Taylor Nurse, RN", "Pat Provider, FNP-C".

### Schema after Step 0 (frozen; ask the integrator for changes)
- **Dropped tables:** treatment_plans, treatment_goals, assessments, plan_problems, plan_goals, plan_objectives, plan_interventions, plan_signatures, plan_reviews, plan_review_items, note_objectives, loc_episodes, loc_authorizations.
- **`checkins.trt_visit_id`:** `INTEGER REFERENCES trt_visits(id) ON DELETE SET NULL`. It replaces `phq9_id` and `gad7_id`.
- **New `trt_visits` columns:**
  - `erectile INTEGER`, `focus INTEGER` (0-10);
  - `source TEXT NOT NULL DEFAULT 'staff' CHECK (source IN ('staff','checkin','note'))`;
  - `note_id INTEGER REFERENCES notes(id) ON DELETE SET NULL`.
- **`db.js`:** `REBUILDS = []` (the mechanism is kept). `ADD_COLUMNS.treatment_plans` and `migrateLegacyGoals` are gone.
- **Deferred columns, still present.** The final pass drops them, so do not add new reads of them:
  - `patients.ahcccs_id`;
  - `users.supervisor_id`, `requires_cosign`, `education_level`;
  - `notes.cosign_required`, `cosign_due_at`, `cosigned_by`, `cosigned_at`, `risk_level`;
  - `clinic_settings.trt_enabled`.

### trt.js
- `trtEnabled()` returns `true`. WP-C removes `trtEnabled`, `setTrtEnabled` and `requireEnabled`, plus their call sites in clinic.js and rx.js.
- The NAV and chart tab no longer have a `feature` gate (`featureOn` was deleted from views.js).
- Exports WP-C adds: `SYMPTOMS`, `program`, `labsFor`, `lastDose`, `lowStock(db, t)`, `dashboardData(db, user, t)`. Until they land, query the `trt_*` tables directly.

### Product
- `PRODUCT = { name: "ChartReady TRT", tagline: "EHR for TRT and men's health clinics" }`.
- `package.json` and `package-lock.json` names are `chartready-trt`.

## Step 0 stubs left for packages to delete
These are local stubs that stopped the crashes. The owning package removes them together with their callers.
- **`routes/billing.js` (WP-E):**
  - `isAhcccs = () => false`;
  - `educationModifier = () => null`;
  - `ahcccsDocumentationErrors = () => []`;
  - a local `unitsFor15`.
- **`routes/patients.js` (WP-D):** `isAhcccs` and `isAhcccsPlan` return false.
- **`routes/notes.js` (WP-B):**
  - `isAhcccs` returns false;
  - `activePlan`, `noteObjectives`, `objectiveValues`, `readObjectives` and `saveObjectives` are no-ops that run no SQL;
  - `PLAN_LINKED_TYPES = []`, `PLAN_REQUIRED_TYPES = []`;
  - `screenerSummary()` returns `[]`;
  - the BH constants (MSE, ASAM, housing, ROI, the risk kinds) and the co-sign code are still there as dead code;
  - `INTAKE_AHCCCS` and `encounterHead`/`encounterTail` are already deleted.
- **`ai-review.js` (WP-B):**
  - `buildContext` sets `plan = null` and `ah = { fields: { ahcccs: false } }`;
  - `ahcccsContext` is deleted;
  - `ahcccsChecks` and the BH rules are still there;
  - `unitsFor15` is local.
- **`supervision.js` (WP-A):** `requiresCosign()` returns `false`. The old body is kept as `requiresCosignBH` so it is easy to delete.
- **`routes/checkin.js` (WP-D):**
  - `STEPS = quick, contact, insurance, card-back, consent, done`;
  - `dueScreens()` returns `{}`;
  - the review page shows a "Symptom check" placeholder card;
  - the group roster code is still there.
- **`routes/dashboard.js` (WP-A):** the loc, PHQ/C-SSRS flag, plan-review and UR cards are gone. The hero, tiles, onboarding, check-ins, workboard and today's schedule remain.
- **`routes/requests.js` (WP-D):** the stylesheet link now points to `/ehr/static/ehr.css`.

## app.js
- `MODULES` no longer includes clinical, plans or loc.
- `SITE_ROOT`, the `/assets` static route, the `/:page` route and `EHR_SITE_MODE=clinic` are removed. `/` redirects to `/software`, or to `/ehr` when `EHR_SITE_MODE=ehr`.
- The site 404 is a small inline page.
- The favicon is `public/img/favicon.svg`, served at `/ehr/static/img/favicon.svg`.

## Frozen after Step 0 (integrator only)
`src/schema.sql`, `src/db.js`, `src/app.js`, `src/product.js`, `test/helpers.js`, `package.json`, `package-lock.json`, `src/auth.js`.

## Exit-bar results (Step 0)
- `node --no-warnings -e "require('./src/app')"` loads.
- `npm test` runs to completion: **297 tests, 215 pass, 82 fail.** The failures are listed below.
- With `EHR_DEMO=1`, the server returns 200 for `/healthz` and `/software`. Signed in as admin, every NAV link and every chart tab for seeded patients 1 and 10 returns 200.
- The same check passed for provider, physician, nurse, nurse2, frontdesk and billing: every visible NAV link and chart tab returned 200, with 403 only on pages the role is not allowed to open, and no 5xx.
- New-note forms for all seven types render. Every type can be created and signed.

## Failing-test baseline (Step 0)
Every failure is in a test that the plan assigns to a package for rewriting or deletion. Almost all come from the **test's own fixtures**, which still insert into dropped tables (`treatment_plans`, `assessments`, `loc_episodes`) or use BH note types (`progress`, `psychotherapy`, `roi`, `asam`), now refused by the notes CHECK. The rest assert BH or AHCCCS behaviour that was removed. App code has no remaining references to the dropped tables.

- **WP-A:** dropdowns-staff (co-sign assertion), workboard (rewrite)
- **WP-B:** notes, note-types, dropdowns-notes, wave2-notes, compliance, records
- **WP-C:** trt (off-by-default and Programs toggle tests), wave2-trt-loc (becomes wave2-trt)
- **WP-D:** checkin, patients (overview fixture), portal (my-record fixture), dropdowns-patients (AHCCCS payer hint), diagnoses-ui (F-code seed dx, plan dx)
- **WP-E:** billing (90837 suggestion), dropdowns-billing (AHCCCS POS rule), fhir (screening Observations), fhir-smart (psychotherapy fixture)
- **Cross-package:** security-audit (psychotherapy fixture), which goes to WP-B or the integrator

- `billing.test.js` charge form prefills from the appointment and creates a charge from the fee sche — The input did not match the regular expression /<option value="90837" selected>/. Input:
- `checkin.test.js` lobby lookup: wrong details fail; right details start a check-in without exposin — 'no such table: assessments'
- `checkin.test.js` full flow: contact change, new insurance with card photos, PHQ-9 safety item, GA — 'no such table: assessments'
- `checkin.test.js` security: bad or expired tokens, lobby rate limit, staff-only pages — 'no such table: assessments'
- `checkin.test.js` returning client: one-tap check-in skips contact, insurance and consent signed i — 'no such table: assessments'
- `checkin.test.js` returning client can still choose to update contact details and insurance — 'no such table: assessments'
- `checkin.test.js` group roster: one card per group session with how many are here — 'no such table: assessments'
- `compliance.test.js` rule checks: CPT time mismatch, missing times, telehealth modifier, vague wordin — 'no such table: treatment_plans'
- `compliance.test.js` button runs rule checks without AI configured and is audited — 'no such table: treatment_plans'
- `compliance.test.js` AI findings are shown and no direct identifiers are sent — 'no such table: treatment_plans'
- `compliance.test.js` AI refusal and API errors degrade to rule checks — 'no such table: treatment_plans'
- `compliance.test.js` front desk and billing cannot run compliance checks — 'no such table: treatment_plans'
- `compliance.test.js` admin AI status card and connection test (no patient data sent) — 'no such table: treatment_plans'
- `diagnoses-ui.test.js` chart banner shows active diagnoses to clinical staff, not front desk or billing — The input did not match the regular expression /F43\.10/. Input:
- `diagnoses-ui.test.js` treatment plan diagnosis dropdown: add from problem list, add common code, prima — 'no such table: treatment_plans'
- `diagnoses-ui.test.js` front desk cannot change plan diagnoses — 'no such table: treatment_plans'
- `dropdowns-billing.test.js` new place-of-service codes are accepted; AHCCCS still rejects telehealth POS 02/ — Expected values to be strictly equal:
- `dropdowns-notes.test.js` MSE renders as dropdowns with an Other box — 'no such table: treatment_plans'
- `dropdowns-notes.test.js` MSE saves list picks and Other text as plain strings; edit form re-selects them — 'no such table: treatment_plans'
- `dropdowns-notes.test.js` contact note: who/how dropdowns store combined text in contact_with and sign — 'no such table: treatment_plans'
- `dropdowns-notes.test.js` discharge reason is a dropdown with Other, stored in discharge_reason — 'no such table: treatment_plans'
- `dropdowns-patients.test.js` insurance payer: dropdown of payers; listed and Other values save; Other blank i — The input did not match the regular expression /This looks like an AHCCCS health plan/. In
- `dropdowns-staff.test.js` LCSW added from the dropdown needs no co-sign and can supervise; LMSW needs co-s — Expected values to be strictly equal:
- `fhir-smart.test.js` US Core shapes: race/ethnicity, notes as DocumentReference (no psychotherapy), g — "CHECK constraint failed: type IN ('trt_intake','trt_visit','visit','injection','lab_revie
- `fhir.test.js` Observations: screening totals and TRT labs/vitals with LOINC; $everything — 'no such table: assessments'
- `note-types.test.js` new note types render their forms — 'no such table: treatment_plans'
- `note-types.test.js` group note: create, sign, view — 'no such table: treatment_plans'
- `note-types.test.js` safety plan requires core steps to sign — 'no such table: treatment_plans'
- `note-types.test.js` ASAM form: 4th edition default, both label sets, 4th-edition levels and verifica — 'no such table: treatment_plans'
- `note-types.test.js` ASAM: ratings validated, indicated level required, edition-specific levels — 'no such table: treatment_plans'
- `note-types.test.js` ASAM: differing adjusted level requires a reason; read view shows 4th-edition la — 'no such table: treatment_plans'
- `note-types.test.js` ASAM: 3rd-edition note signs with 3rd-edition levels — 'no such table: treatment_plans'
- `note-types.test.js` ASAM: legacy note (no edition, recommended_level) still renders with 3rd-edition — 'no such table: treatment_plans'
- `note-types.test.js` ROI: invalid option rejected; Part 2 notice when SUD records included — 'no such table: treatment_plans'
- `note-types.test.js` front desk cannot open new note types — 'no such table: treatment_plans'
- `notes.test.js` patient notes tab lists notes and is audited — 'no such table: treatment_plans'
- `notes.test.js` new form prefills from an appointment and rejects another patient's appointment — 'no such table: treatment_plans'
- `notes.test.js` every note type renders its form — 'no such table: treatment_plans'
- `notes.test.js` validation errors re-render with 400 — 'no such table: treatment_plans'
- `notes.test.js` create, edit, sign flow; signed note is immutable — 'no such table: treatment_plans'
- `notes.test.js` only the author may edit, sign or delete a draft — 'no such table: treatment_plans'
- `notes.test.js` addenda on signed notes only, by any clinician — 'no such table: treatment_plans'
- `notes.test.js` psychotherapy notes are private to the author — 'no such table: treatment_plans'
- `notes.test.js` frontdesk and billing have no clinical access — 'no such table: treatment_plans'
- `notes.test.js` seeded notes exist with signed and draft notes — 'no such table: treatment_plans'
- `notes.test.js` audit detail contains no note content — 'no such table: treatment_plans'
- `patients.test.js` overview shows clinical data to clinicians and audits the view — "CHECK constraint failed: type IN ('trt_intake','trt_visit','visit','injection','lab_revie
- `portal.test.js` my record: allergies, medications, results, notes (never psychotherapy), downloa — "CHECK constraint failed: type IN ('trt_intake','trt_visit','visit','injection','lab_revie
- `records.test.js` record copy excludes psychotherapy notes and drafts; includes signed notes, adde — "CHECK constraint failed: type IN ('trt_intake','trt_visit','visit','injection','lab_revie
- `records.test.js` psychotherapy notes are excluded even for their author, and section selection is — "CHECK constraint failed: type IN ('trt_intake','trt_visit','visit','injection','lab_revie
- `records.test.js` password is required to generate a copy — "CHECK constraint failed: type IN ('trt_intake','trt_visit','visit','injection','lab_revie
- `records.test.js` JSON download has attachment headers and excludes psychotherapy/drafts — "CHECK constraint failed: type IN ('trt_intake','trt_visit','visit','injection','lab_revie
- `records.test.js` Part 2 notice appears when SUD content is included — "CHECK constraint failed: type IN ('trt_intake','trt_visit','visit','injection','lab_revie
- `records.test.js` released-to-patient export is logged as a patient_request disclosure — "CHECK constraint failed: type IN ('trt_intake','trt_visit','visit','injection','lab_revie
- `records.test.js` authorization basis requires a valid ROI; expired, revoked, unsigned and other-p — "CHECK constraint failed: type IN ('trt_intake','trt_visit','visit','injection','lab_revie
- `records.test.js` disclosure field validation — "CHECK constraint failed: type IN ('trt_intake','trt_visit','visit','injection','lab_revie
- `records.test.js` accounting excludes TPO / patient request / authorization; full log lists them;  — "CHECK constraint failed: type IN ('trt_intake','trt_visit','visit','injection','lab_revie
- `records.test.js` permissions: frontdesk blocked; billing read-only; clinicians and admin can reco — "CHECK constraint failed: type IN ('trt_intake','trt_visit','visit','injection','lab_revie
- `records.test.js` overview shows Records & disclosures card to clinical users only — "CHECK constraint failed: type IN ('trt_intake','trt_visit','visit','injection','lab_revie
- `security-audit.test.js` billing: other clinicians' psychotherapy notes aren't listed on, or linkable to, — "CHECK constraint failed: type IN ('trt_intake','trt_visit','visit','injection','lab_revie
- `trt.test.js` off by default: no tab, no nav, pages explain how to turn it on — The input was expected to not match the regular expression /Hormone therapy/. Input:
- `trt.test.js` admin turns it on in Clinic settings; tab and nav appear; front desk can't open  — The expression evaluated to a falsy value:
- `wave2-notes.test.js` discharge 'Status at discharge' is a dropdown with Other; signing still requires — 'no such table: treatment_plans'
- `wave2-notes.test.js` CALOCUS level is a select storing the value and displaying the label — 'no such table: treatment_plans'
- `wave2-notes.test.js` ROI purpose is a dropdown with Other — 'no such table: treatment_plans'
- `wave2-notes.test.js` safety plan 'Copy given to client' is a dropdown; old free text stays visible — 'no such table: treatment_plans'
- `wave2-notes.test.js` preferred language is a dropdown with Other — 'no such table: treatment_plans'
- `wave2-notes.test.js` group name uses the clinic's group list with Other — 'no such table: treatment_plans'
- `wave2-notes.test.js` progress notes (DAP and SOAP) have an optional MSE section before interventions — 'no such table: treatment_plans'
- `wave2-notes.test.js` intake MSE stays required for AHCCCS psychiatry; progress MSE never required for — 'no such table: treatment_plans'
- `wave2-trt-loc.test.js` TRT frequency dropdown: listed value, Other whole number, invalid Other refused — 'no such table: loc_episodes'
- `wave2-trt-loc.test.js` TRT ancillary meds: checkboxes with doses plus Other, stored as text, pre-checke — 'no such table: loc_episodes'
- `wave2-trt-loc.test.js` TRT stop reason: dropdown with Other, required when stopped — 'no such table: loc_episodes'
- `wave2-trt-loc.test.js` TRT side effects: checkboxes + notes joined into side_effects; pre-checked on er — 'no such table: loc_episodes'
- `wave2-trt-loc.test.js` TRT void reason: dropdown with Other, required; supplier datalist lists supplier — 'no such table: loc_episodes'
- `wave2-trt-loc.test.js` LOC payer: client's policies first (primary pre-filled), standard payers, Other; — 'no such table: loc_episodes'
- `wave2-trt-loc.test.js` LOC program dropdown from clinic programs list with Other — 'no such table: loc_episodes'
- `wave2-trt-loc.test.js` LOC reviewer datalist: distinct reviewers saved for that payer — 'no such table: loc_episodes'
- `workboard.test.js` supervisee note: draft in progress, then waiting on supervisor, then done after  — 'no such table: treatment_plans'
- `workboard.test.js` independently licensed clinicians don't need a co-signature — 'no such table: treatment_plans'
- `workboard.test.js` sessions without a note are To do with a 24-hour countdown; overdue items raise  — 'no such table: treatment_plans'
- `workboard.test.js` admin sets supervisor and co-signature requirement — 'no such table: treatment_plans'
