# ChartReady TRT 20-Minute Demo Script

Use the public demo clinic, **Summit Men's Health** (fictional staff and patients). It resets to fresh data on
restart, and today's schedule and due dates are always built around the current date.

## Before the call (10 minutes)

- Open the demo and sign in as **provider@example.com** (password `Demo-Password-2026!`). Keep a second window signed in as **nurse@example.com**.
- Ask beforehand: how many prescribers, injections per week, cash-pay or insurance, how they track stock today, what EHR they use.
- Have the sales page open for pricing.

## 1. Morning dashboard (2 minutes)

- Tiles: doses due or late, labs overdue, lab alerts, stock low or expiring, unbilled charges.
- **Needs review:** Harper Johansson (PSA rose 2.1 in a year), Riley Nguyen (hematocrit 55.2%), Quinn Patel (labs overdue).
- Talking point: "This is the list your MA keeps on a whiteboard today."

## 2. A stable patient's TRT tab (3 minutes)

- Open **Jordan Rivera** → TRT tab. Regimen (cypionate 140 mg weekly), last dose, next dose due today, labs due date.
- Trend charts: testosterone inside the 450–600 band, hematocrit and PSA with alert lines, symptom scores rising since he started.
- Dose log: lot, volume, site rotation, who gave it.

## 3. Give today's injection (3 minutes)

- As the nurse: **Record a dose** for Jordan. Pick the lot, dose and site. Show the next due date move forward and the lot's on-hand amount drop on the Stock page.
- Optional: write the injection note from the appointment.

## 4. A safety hold (3 minutes)

- **Riley Nguyen**: hematocrit 55.2%, regimen paused, lab review note with the phlebotomy referral.
- **Harper Johansson**: PSA trend, urology referral, contact note confirming the appointment.
- Point out the thresholds live under **TRT settings** and the medical director can change them.

## 5. Stock (2 minutes)

- **Stock**: three open lots. One cypionate lot expires this month (flagged), the enanthate vial is under 2 mL (flagged).
- Waste needs a witness; nothing can be edited or deleted; **Download record (CSV)** for an inspection.

## 6. Check-in (2 minutes)

- On a phone, open the check-in page (or show the lobby poster QR). Walk through details, consent and the symptom scores.
- Back in the EHR: **Check-ins** shows Jordan and Avery already checked in this morning, with their scores.

## 7. Billing (2 minutes)

- **Billing**: unbilled doses become 96372 plus J1071 (units = mg) in one click. Show a superbill.

## 8. Close (2 minutes)

- Pricing: Solo $149, Clinic $349 (up to 5 staff), Multi-site from $699. Month to month, BAA included.
- Next step: an onboarding call and importing their patients and open stock.

## Common objections and honest answers

- **"Can it e-prescribe testosterone?"** Not yet. EPCS is on the roadmap through a certified partner. Today prescriptions are written and signed in the chart and printed, or recorded from their existing e-prescribing tool.
- **"Do labs come in automatically?"** Not yet. Entering a draw takes under a minute. Quest and LabCorp interfaces are on the roadmap.
- **"We sell memberships."** Card-on-file memberships are on the roadmap. Today payments are recorded against the patient's ledger.
- **"Does it submit claims?"** No. It builds the charges and superbills; their biller or clearinghouse submits them.
- **"Do you do telehealth?"** Appointments carry a link to the video service they already use; built-in video is on the roadmap.
- **"Is it HIPAA compliant?"** It has the technical safeguards (see `security-overview.md`) and we sign a BAA. HIPAA compliance also depends on the clinic's own policies and training.
