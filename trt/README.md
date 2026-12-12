# ChartReady TRT

The EHR for testosterone replacement therapy (TRT) and men's health clinics. One Node.js app serves:

- the **EHR** at `/ehr`: patients, schedule, TRT dosing and labs, controlled-substance stock, notes, check-in, portal, billing;
- the **sales site** at `/software` (what `/` shows by default);
- patient **check-in** at `/checkin`, the **patient portal**, and a read-only **FHIR R4 API** at `/fhir` (see `docs/fhir-api.md`).

> **Do not enter real patient information** until the [Before using real PHI](#before-using-real-phi) checklist is done.
> Software alone does not make a clinic HIPAA compliant.

## What it does

- **Dose log and injection schedule.** Injections, pellet insertions and take-home supplies are logged with lot, dose, volume and site. The next due date follows from the regimen; the dashboard lists doses due today and late.
- **Lab monitoring.** Total and free testosterone, estradiol, hematocrit, hemoglobin, PSA, LH and FSH, with trend charts. Alerts for hematocrit over 54%, PSA over 4 and a PSA rise of more than 1.4 ng/mL in 12 months; trough testosterone is checked against a 450–600 ng/dL target. All thresholds are clinic settings (`docs/trt-clinical-spec.md`).
- **Schedule III ledger and stock.** Lots with NDC, lot number and expiry; every receipt, dose, dispense, witnessed waste, adjustment and void is a ledger entry. Low and expiring lots show on the dashboard; the ledger exports as CSV.
- **TRT notes.** TRT intake, TRT visit, visit (ED, weight, other problems), injection, lab review, contact and stop-therapy notes. Signed notes change only by addendum.
- **Check-in** on the patient's phone or a lobby iPad, with 0–10 symptom scores saved to the chart.
- **Patient portal**, **billing** (96372 plus the testosterone J-code from unbilled doses, superbills) and **prescriptions** written and printed in the chart.

Not built yet: EPCS e-prescribing, card-on-file memberships, lab interfaces, online booking, built-in telehealth, electronic claims.

## Run it locally

Requires Node.js 22.5 or newer (SQLite is built in). There is no build step.

```sh
cd trt
npm install
npm run seed      # creates trt/data/ehr.sqlite with demo staff and the Summit Men's Health demo panel
npm start         # http://localhost:3000/software (sales site) · http://localhost:3000/ehr (EHR)
```

Or start a throwaway demo that seeds itself on boot: `EHR_DEMO=1 npm start`. Set `EHR_DEMO=1` when you run
`npm run seed` as well to get the full TRT demo data (doses, labs, stock, check-ins, portal account); without it the
seed creates only the base data the tests use.

Demo logins all use the password `Demo-Password-2026!` (shown on the sign-in page in demo mode):

| Email | Who | Role |
|---|---|---|
| admin@example.com | Alex Admin | Administrator |
| provider@example.com | Pat Provider, FNP-C | Prescriber |
| physician@example.com | Dana Physician, MD | Prescriber, medical director |
| nurse@example.com | Taylor Nurse, RN | Clinician (injections, labs) |
| nurse2@example.com | Casey Nurse, LPN | Clinician (injections, labs) |
| frontdesk@example.com | Frankie Frontdesk | Front desk |
| billing@example.com | Bailey Biller | Billing |

The demo patient portal account is `jordan.rivera@example.com` with the same password. All demo people and data are fictional.

## Test

```sh
cd trt
npm test                                           # whole suite
node --no-warnings --test test/product.test.js     # one file
```

Tests use an in-memory database seeded without `EHR_DEMO`, so they never touch `data/`.

## Deploy

### Render

The repo-root `render.yaml` defines two ChartReady TRT services (next to the original clinic-ready ones):

- **chartready-trt**: starter plan with a 1 GB disk at `/var/data` for the database and backups. `/` shows the sales site (`EHR_SITE_MODE=product`).
- **chartready-trt-demo**: free plan with `EHR_DEMO=1`. No disk: it resets to fresh demo data on every restart.

1. In Render: **New → Blueprint**, pick this repository and branch.
2. Enter the `sync: false` values when asked. At minimum `EHR_ADMIN_EMAIL` and `EHR_ADMIN_PASSWORD` (12+ characters, 3 of lowercase, uppercase, number, symbol) and `EHR_BACKUP_KEY`.
3. Deploy, open `https://<service>.onrender.com/ehr`, sign in, and fill in **Administration → Clinic settings**.
4. Add staff under **Administration → Users**, then delete `EHR_ADMIN_PASSWORD` from the environment (it is used only on first boot).
5. When the demo service is up, set `EHR_DEMO_URL` on the main service to its `/ehr/login` address so the sales page links to it.

Production mode creates no demo accounts or data.

### Docker (any host)

```sh
docker build -t chartready-trt trt/
docker run -p 3000:3000 -v chartready-trt-data:/var/data \
  -e EHR_ADMIN_EMAIL=you@clinic.com -e EHR_ADMIN_PASSWORD='a-strong-passphrase' -e EHR_BACKUP_KEY=... chartready-trt
```

The image is `node:22-slim`, runs as the unprivileged `node` user, exposes port 3000 and has a health check on
`/healthz`. Mount a persistent, encrypted volume at `/var/data` (writable by uid 1000).

## Environment variables

| Variable | What it does |
|---|---|
| `PORT` | Port to listen on (default 3000). |
| `NODE_ENV` | `production` on real deployments (secure cookies, no demo data). |
| `TRUST_PROXY` | Set to `1` behind a proxy or load balancer (Render, Fly, nginx). |
| `EHR_DB_PATH` | SQLite file (default `trt/data/ehr.sqlite`; `/var/data/ehr.sqlite` on Render and Docker). |
| `EHR_TZ` | Clinic time zone (e.g. `America/Phoenix`). |
| `EHR_DEMO` | `1` = demo mode: seeds fictional staff and patients on an empty database and shows the demo logins. Never with real data. |
| `EHR_DEMO_PASSWORD` | Password for the demo accounts (default `Demo-Password-2026!`). |
| `EHR_SITE_MODE` | What `/` shows: `product` (sales site, default) or `ehr` (EHR sign-in, for customer clinics). |
| `EHR_SALES_EMAIL` | Where "Book a demo" requests are emailed (needs email set up). |
| `EHR_DEMO_URL` | Public demo sign-in link shown on the sales site (hidden until set). |
| `EHR_CLINIC_NAME` | Clinic name before it is set in Clinic settings. |
| `EHR_ADMIN_EMAIL`, `EHR_ADMIN_PASSWORD`, `EHR_ADMIN_NAME` | First administrator, created on first boot of an empty database. |
| `EHR_ADMIN_RESET` | One-time administrator password reset on boot (see `scripts/reset-admin.js`). |
| `EHR_DATA_KEY` | 32-byte key that encrypts two-factor secrets in the database. Keep a copy. |
| `EHR_BACKUP_KEY` | 32-byte key for encrypted backups. **Backups are off without it.** Keep a copy off the server. |
| `EHR_BACKUP_DIR`, `EHR_BACKUP_INTERVAL_HOURS`, `EHR_BACKUP_RETENTION` | Where, how often and how many backups to keep. |
| `EHR_REQUIRE_MFA` | Require two-factor sign-in for all staff. |
| `EHR_IDLE_MINUTES` | Automatic sign-out after inactivity. |
| `EHR_SIGN_HOURS` | Hours a clinician has to sign a note before it shows as overdue. |
| `EHR_PUBLIC_URL` | Site address used in emailed and texted links. |
| `EHR_MAIL_PROVIDER`, `EHR_MAIL_FROM`, `RESEND_API_KEY`, `EHR_SMTP_HOST`, `EHR_SMTP_PORT`, `EHR_SMTP_USER`, `EHR_SMTP_PASS` | Email (Resend or SMTP) for check-in links, demo requests and the end-of-day digest. |
| `EHR_DIGEST`, `EHR_DIGEST_TIME`, `EHR_DIGEST_DAYS` | End-of-day open-notes email (counts only, no patient information). |
| `EHR_CHECKIN_AUTO`, `EHR_CHECKIN_LEAD_MINUTES`, `EHR_CHECKIN_REPEAT_DAYS` | Automatic check-in links before appointments, and one-tap check-in for returning patients. |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM` | Texted check-in links (sign Twilio's BAA). |
| `EHR_AI_REVIEW`, `ANTHROPIC_API_KEY`, `ANTHROPIC_WORKSPACE_ID`, `EHR_AI_MODEL` | Optional AI note review. Turn on only under a BAA with Anthropic. |
| `EHR_OPS_TOKEN`, `EHR_FLEET` | Operator status endpoint (`/ops/status`) and the customer list under Administration → Customers. |
| `EHR_REQUIRE_DISK` | Refuse to start in production unless the database is on a persistent disk. |
| `EHR_RUN_AS` | Start as root to fix disk permissions, then drop to this user (not needed with the trt Dockerfile). |

## Before using real PHI

Organizational and infrastructure steps; the code cannot do these for you.

- [ ] Sign a **BAA** with your hosting provider (e.g. a HIPAA-enabled Render workspace) and with every vendor that touches PHI (email or SMS provider if links go to patients, Anthropic if AI review is on). Sign a BAA with each clinic you serve.
- [ ] Host on HIPAA-eligible infrastructure with **encryption at rest** (encrypted disk or volume) and **HTTPS** everywhere. Run with `NODE_ENV=production` and `TRUST_PROXY` set.
- [ ] Set `EHR_BACKUP_KEY` and `EHR_DATA_KEY`, keep copies in a password manager, keep **off-site** backup copies, and **test a restore** (`npm run backup:verify`, `npm run backup:restore`).
- [ ] Turn on **two-factor sign-in** for every staff account (`EHR_REQUIRE_MFA=1`), and remove the first-boot `EHR_ADMIN_PASSWORD`.
- [ ] Never run a real clinic with `EHR_DEMO=1`, and start from an empty database (no demo accounts or data).
- [ ] Complete a HIPAA **security risk assessment** and written policies (access, workforce training, incident response, retention). Templates are in `docs/hipaa/`.
- [ ] **Controlled substances:** check DEA registration for every site that stores testosterone, your state's rules for in-office dispensing and inventory records, and that the clinic's biennial inventory and record retention match the ledger. Prescriptions are printed for wet signature; there is no EPCS yet.
- [ ] Review the default **clinical thresholds** (hematocrit, PSA, testosterone target, lab intervals) with the medical director and set them under TRT settings.
- [ ] Have counsel review consent forms, the Notice of Privacy Practices and your patient-facing texts.
- [ ] Get an outside **security review and penetration test**.
- [ ] Obtain an **AMA license** if you distribute CPT codes, and replace the placeholder fee schedule with the clinic's own prices.
- [ ] Claims: connect a clearinghouse or send superbills to your biller. Electronic claims are not included.
