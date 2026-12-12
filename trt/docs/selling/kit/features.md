# ChartReady TRT Features

What the software does today, by area. Anything under "Not available today" must not be promised. Check the demo
before quoting a detail you're unsure of.

## Patients and the chart

- Demographics, insurance, emergency contact, allergies, medications and a problem list with ICD-10 quick picks for men's health (E29.1, R68.82, N52.9, E66.9, G47.33, D75.1 and others).
- Chart banner with allergies, active diagnoses and the TRT status (next dose due, alerts).
- Patient pictures (insurance cards, ID).

## TRT: regimen, doses and labs

- One regimen per patient: medication (cypionate, enanthate, undecanoate, pellets, gel and others), dose, route, interval, ancillary medications, prescriber, start date, goals, status (evaluating, active, paused, stopped) and the reason for stopping.
- Dose log: given in clinic or dispensed for home, with lot, dose in mg, volume, site, who gave it and days supplied. Voids need a reason.
- Next dose due and next labs due are calculated from the regimen and the last dose or draw.
- Labs: total and free testosterone, estradiol, hematocrit, hemoglobin, PSA, LH and FSH, with the draw timing (baseline, trough, other).
- Alerts (defaults, all changeable under TRT settings): hematocrit above 54%, PSA above 4 ng/mL, PSA rise of more than 1.4 ng/mL in 12 months, trough total testosterone outside 450–600 ng/dL, labs overdue, no baseline labs before starting.
- Estradiol is tracked and trended; it has no alert threshold today.
- Trend charts for labs and the six symptom scores (energy, libido, mood, sleep, erections, focus).
- TRT patient list: everyone on therapy, sorted by what needs attention.

## Controlled-substance stock (Schedule III)

- Receive lots with product, NDC, lot number, expiry, concentration, supplier and invoice.
- Ledger entries for every receipt, dose, dispense, waste (second staff member as witness), adjustment and void. Entries can't be edited or deleted. On-hand amounts are the sum of the ledger.
- Low (2 mL or less) and expiring (within 30 days) lots on the dashboard. Ledger download as CSV.

## Dashboard

- Today's appointments, doses due or late, labs overdue and due soon, lab alerts, stock low or expiring, unsigned notes and unbilled charges.
- Needs-review list of patients with a hematocrit, PSA or overdue-labs alert.

## Scheduling

- Day and week views by staff member, appointment types (consult, new patient, follow-up, injection, lab draw, pellet, other) with colors, rooms, telehealth links, repeating appointments and status (checked in, completed, no-show, cancelled).

## Notes

- Seven note types: TRT intake, TRT visit, visit (ED, weight, other problems), injection, lab review, contact, stop therapy / discharge.
- Latest labs fill in automatically; required fields are checked before signing; signing needs the clinician's password; signed notes change only by addendum.
- A signed TRT visit note can update the symptom scores and vitals on the TRT tab.

## Check-in

- Link by text or email before the visit, or the lobby iPad (kiosk mode that resets itself).
- Patients confirm contact details, photograph a new insurance card, sign consent and answer the 0–10 symptom questions. Returning patients can check in with one tap.
- Nothing changes in the chart until staff review it. Staff see the change in symptom scores since the last visit.

## Patient portal

- Appointments, messages with the care team, visit notes and results, record download. Patients join by invitation from their chart.

## Prescriptions

- Written and signed in the chart and printed for a wet signature, or recorded from your e-prescribing system. Schedule III refill limits are enforced. Prescriber DEA number and licence on file.

## Billing

- Fee schedule with TRT codes (E/M visits, 96372, J1071, J3121, J3145, S0189, 11980, venipuncture and common labs). Placeholder fees: replace with your own.
- Unbilled doses: doses in the log without a charge are listed, and one click creates 96372 plus the drug code with units in mg.
- Charges, payments, adjustments, denials with reason codes, patient ledger and printable superbills with NPI and tax ID.

## Website requests

- A consult request form for your website feeds a Requests inbox for the front desk.

## FHIR API

- FHIR R4 (US Core) read API with SMART on FHIR sign-in and scoped access. See `docs/fhir-api.md`.

## Administration and security

- Roles: administrator, clinician, front desk, billing. Two-factor sign-in, automatic sign-out, lockout after failed sign-ins.
- Tamper-evident audit log, access reports per patient, record copies and an accounting of disclosures.
- Encrypted backups with restore checks; full export.

## Phone and tablet

- Installs to the home screen on iPhone and Android. Nothing is stored on the device.

## Hosting

- Each clinic gets its own server, disk and database. Updates roll out automatically.

## Not available today

- EPCS (electronic prescribing of controlled substances) or any electronic prescribing to pharmacies.
- Memberships with card-on-file or recurring billing.
- Lab interfaces (Quest, LabCorp): results are entered by hand.
- Online self-booking.
- Built-in video visits (a telehealth appointment carries a link to your own video service).
- Electronic claims (837/835) and eligibility checks.
- Estradiol alerts.
