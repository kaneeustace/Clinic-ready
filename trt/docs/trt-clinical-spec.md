# TRT clinical rules: thresholds, schedules and references

This page lists every clinical rule the TRT module (`src/routes/trt.js`) uses to raise an alert or work out a due date, and where each default comes from.

**The clinic's medical director confirms these thresholds before go-live**, and again whenever the guidelines change. An administrator records the confirmed values on **TRT settings** (`/ehr/trt/settings`), and they are stored in the one-row `trt_settings` table. The defaults below are the schema defaults. The row is created on first use.

The module records data and flags it. **It never makes a dosing decision.** Each alert is a reminder for the prescriber, not an order. Notes record the prescriber's decision and the reason for it.

## Settings (editable)

| Setting | Default | Alert or effect | Basis |
|---|---|---|---|
| `hct_max`, the hematocrit alert level | 54 % | **Bad** flag ("review before the next dose") when the latest hematocrit is above it | Endocrine Society 2018: if hematocrit is above 54%, stop therapy until it falls to a safe level, then restart at a lower dose. AUA 2018: if hematocrit is 54% or higher, consider reducing the dose or withholding therapy, or refer to hematology. |
| `psa_max`, the PSA alert level | 4.0 ng/mL | **Bad** flag ("consider urology evaluation") when the latest PSA is above it | Endocrine Society 2018: refer to urology for a confirmed PSA above 4 ng/mL. |
| `psa_rise`, the PSA rise within 12 months | 1.4 ng/mL | **Bad** flag when the latest PSA minus the oldest PSA in the 12 months before it is more than this | Endocrine Society 2018: refer to urology for a confirmed rise of more than 1.4 ng/mL within 12 months of starting therapy. AUA 2018: re-check a PSA that rises and evaluate it. |
| `t_low`, `t_high`, the target total testosterone | 450–600 ng/dL | **Warn** flag when an on-treatment total T (not marked baseline, drawn on or after the start date) is outside the range | Endocrine Society 2018: aim for the mid-normal range of the lab's reference range. AUA 2018: aim for 450–600 ng/dL. The clinic chose the AUA range as the default; the medical director can change it under TRT settings. |
| `first_labs_days`, the first follow-up labs | 90 days | Labs are due this many days after the start date until a non-baseline draw exists | Endocrine Society 2018: check at 3–6 months after starting, then yearly. AUA 2018: check total testosterone every 6–12 months while on therapy. |
| `labs_every_days`, the repeat interval | 180 days | After the latest non-baseline draw, labs are due again after this many days | Same as above. Many clinics check every 6 months. The guideline minimum is yearly. |

Check the current defaults in `src/schema.sql` (`CREATE TABLE trt_settings`). If the schema changes, update this table to match.

## Fixed rules (code)

| Rule | Tone | Where |
|---|---|---|
| Labs overdue: the next labs due date is before today | bad (`labs_overdue`) | `flagsFor` |
| Labs due within 14 days | warn (`labs_due`) | `flagsFor`, `dashboardData.labsDue` |
| No baseline labs: active therapy has no draw on or before the start date and none marked baseline | warn (`baseline`) | `flagsFor`. The guidelines ask for two morning total T measurements before diagnosis. |
| Next dose due: the last non-voided dose plus `frequency_days`, or plus `days_supply` for a dispensed supply | due or late on the dashboard | `nextDoseDue` |
| Low stock: an open lot with 2 mL or less on hand | stock alert | `lowStock` |
| Expiring stock: an open lot that expires within 30 days, or has already expired | stock alert. An expired lot cannot be used for a dose. | `lowStock`, dose validation |
| BP shown in red at 140/90 or higher on the visit-check table | display only | chart tab |
| Symptom scores range from 0 (worst) to 10 (best): energy, libido, mood, sleep, erections, focus | none, trends only | `SYMPTOMS` |

Flag tones work like this. **Bad** flags count on the chart banner pill, in "Needs review" and in the dashboard tiles. Hematocrit, PSA and PSA-rise are the "lab alerts". **Warn** flags show on the TRT tab and the roster.

## Controlled-substance stock

Testosterone is a Schedule III controlled substance (21 U.S.C. 812; 21 CFR 1308.13).
- The stock record (`trt_ledger`) is append-only. Every dose, dispensed supply, waste and count correction is a ledger row.
- A waste needs a second staff member as a witness. Only an administrator can make a count correction, and a reason is required.
- The CSV export supports the records and the biennial inventory that 21 CFR 1304 requires.

State rules may be stricter. The clinic is responsible for meeting them.

## Ancillary prescription templates (`src/routes/rx.js`)

These are starting points only. The prescriber reviews and edits every field before signing.
- Anastrozole 0.5 mg twice weekly.
- hCG 500 units SC twice weekly.
- Enclomiphene 12.5 mg daily. It is not FDA-approved, so it is compounded.
- Clomiphene 50 mg every other day.

Each of these uses is off-label in men. None of them is federally controlled, but some states schedule hCG.

The Endocrine Society and AUA guidelines do not recommend aromatase inhibitors as routine treatment for hypogonadism. AUA 2018 does support hCG and SERMs (clomiphene) for men who want to preserve fertility. The medical director decides which templates the clinic uses.

## References

1. Bhasin S, Brito JP, Cunningham GR, et al. *Testosterone Therapy in Men With Hypogonadism: An Endocrine Society Clinical Practice Guideline.* J Clin Endocrinol Metab. 2018;103(5):1715–1744. doi:10.1210/jc.2018-00229
2. Mulhall JP, Trost LW, Brannigan RE, et al. *Evaluation and Management of Testosterone Deficiency: AUA Guideline.* J Urol. 2018;200(2):423–432. doi:10.1016/j.juro.2018.03.115. Amended 2024; check the current version.
3. 21 CFR Part 1304: records and reports of registrants. 21 CFR 1306.22: refills of Schedule III–V prescriptions.

## Sign-off

| | |
|---|---|
| Medical director | ______________________ |
| Date confirmed | ______________________ |
| Values entered on TRT settings by | ______________________ |
