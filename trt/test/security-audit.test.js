"use strict";
/*
 * Regression tests for the pre-launch security audit. One test (or group) per finding.
 */
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const http = require("node:http");
const { start } = require("./helpers");
const mailer = require("../src/mailer");
const auth = require("../src/auth");
const portal = require("../src/routes/portal");
const { csvField } = require("../src/routes/rx");

let t;
const sent = [];
const PW = "Portal-Pass-2026!";
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
const sqlTime = (offsetSec) => new Date(Date.now() + offsetSec * 1000).toISOString().replace("T", " ").slice(0, 19);

before(async () => {
  t = await start();
  mailer.setTestTransport((m) => { sent.push(m); });
});
after(async () => { mailer.setTestTransport(null); await t.stop(); });

/** Raw request with a chosen Host header (fetch won't let us spoof it). */
function rawPost(path, form, headers = {}) {
  const body = new URLSearchParams(form).toString();
  const u = new URL(t.base);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: u.hostname, port: u.port, path, method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "content-length": Buffer.byteLength(body), ...headers } }, (res) => {
      let text = ""; res.on("data", (d) => { text += d; }); res.on("end", () => resolve({ status: res.statusCode, text, headers: res.headers }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

function portalAccount(pid, email, active = 1) {
  t.db.prepare("DELETE FROM portal_accounts WHERE patient_id = ?").run(pid);
  return Number(t.db.prepare("INSERT INTO portal_accounts (patient_id, email, password_hash, active) VALUES (?, ?, ?, ?)")
    .run(pid, email, auth.hashPassword(PW), active).lastInsertRowid);
}
function portalToken(pid, kind) {
  const token = crypto.randomBytes(32).toString("base64url");
  t.db.prepare("INSERT INTO portal_tokens (token_hash, kind, patient_id, expires_at) VALUES (?, ?, ?, ?)").run(sha(token), kind, pid, sqlTime(3600));
  return token;
}
const dobOf = (pid) => t.db.prepare("SELECT dob FROM patients WHERE id = ?").get(pid).dob;
const setupForm = (pid, email) => ({ dob: dobOf(pid), email, password: PW, confirm: PW, agree: "1" });

function withEnv(vars, fn) {
  const old = {};
  for (const k of Object.keys(vars)) { old[k] = process.env[k]; if (vars[k] === undefined) delete process.env[k]; else process.env[k] = vars[k]; }
  return Promise.resolve().then(fn).finally(() => { for (const k of Object.keys(old)) { if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k]; } });
}

/* 1. Portal password-reset poisoning: the emailed link must not be built from the Host header of an anonymous request. */
test("portal forgot-password: reset link never uses a spoofed Host header", async () => {
  const pid = t.ctx.patients[5];
  portalAccount(pid, "reset-victim@example.com");
  portal.resetPortalRateLimit();

  // Production with no configured site address: nothing is emailed (and no token is created).
  await withEnv({ NODE_ENV: "production", EHR_PUBLIC_URL: undefined, RENDER_EXTERNAL_URL: undefined }, async () => {
    sent.length = 0;
    const r = await rawPost("/portal/forgot", { email: "reset-victim@example.com" }, { host: "evil.example" });
    assert.equal(r.status, 200);
    assert.equal(sent.length, 0, "no reset email built from the attacker's Host");
    assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM portal_tokens WHERE patient_id = ? AND kind = 'reset'").get(pid).n, 0);
  });

  // Render (RENDER_EXTERNAL_URL) or EHR_PUBLIC_URL configured: the link uses it, whatever Host was sent.
  await withEnv({ EHR_PUBLIC_URL: undefined, RENDER_EXTERNAL_URL: "https://clinic.example.com" }, async () => {
    sent.length = 0;
    const r = await rawPost("/portal/forgot", { email: "reset-victim@example.com" }, { host: "evil.example" });
    assert.equal(r.status, 200);
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /https:\/\/clinic\.example\.com\/portal\/reset\/[A-Za-z0-9_-]+/);
    assert.doesNotMatch(sent[0].text + sent[0].html, /evil\.example/);
  });
});

/* 2. Portal invitation email: the staff "send" action must email our own link, not whatever URL was posted. */
test("portal invite send: the emailed link is rebuilt from the token, not the posted URL", async () => {
  const pid = t.ctx.patients[6];
  t.db.prepare("UPDATE patients SET email = 'invitee@example.com' WHERE id = ?").run(pid);
  const fd = await t.login("frontdesk");
  const r = await fd.post(`/ehr/patients/${pid}/portal/invite`);
  const link = r.text.match(/value="(http[^"]+\/portal\/invite\/([A-Za-z0-9_-]+))"/);
  assert.ok(link);
  sent.length = 0;
  const s = await fd.post(`/ehr/patients/${pid}/portal/invite/send`, { link: `https://evil.example/portal/invite/${link[2]}`, via: "email" });
  assert.equal(s.status, 302);
  assert.equal(sent.length, 1);
  assert.doesNotMatch(sent[0].text + sent[0].html, /evil\.example/);
  assert.ok(sent[0].text.includes(`${new URL(link[1]).origin}/portal/invite/${link[2]}`));
});

/* 3. Portal links: a reset link can't re-open an account staff turned off, and links are burned when used/disabled. */
test("portal: turning access off burns open links, and a reset link can't re-enable a disabled account", async () => {
  const pid = t.ctx.patients[7];
  const acctId = portalAccount(pid, "disabled-client@example.com");
  const reset = portalToken(pid, "reset");
  const fd = await t.login("frontdesk");
  assert.equal((await fd.post(`/ehr/patients/${pid}/portal/access`, { active: "0" })).status, 302);
  // The open reset link stopped working.
  let r = await rawPost(`/portal/reset/${reset}`, setupForm(pid, "disabled-client@example.com"));
  assert.equal(r.status, 410);
  assert.equal(t.db.prepare("SELECT active FROM portal_accounts WHERE id = ?").get(acctId).active, 0);
  // Even a reset token that is still open (e.g. issued in a race) can't turn the account back on.
  const late = portalToken(pid, "reset");
  r = await rawPost(`/portal/reset/${late}`, setupForm(pid, "disabled-client@example.com"));
  assert.equal(r.status, 410);
  assert.equal(t.db.prepare("SELECT active FROM portal_accounts WHERE id = ?").get(acctId).active, 0);
  assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM portal_sessions WHERE account_id = ?").get(acctId).n, 0);
});

test("portal: finishing one link (invite) burns every other open invite/reset link for that client", async () => {
  const pid = t.ctx.patients[8];
  portalAccount(pid, "multi-link@example.com");
  const reset = portalToken(pid, "reset");
  const invite = portalToken(pid, "invite");
  const r = await rawPost(`/portal/invite/${invite}`, setupForm(pid, "multi-link@example.com"));
  assert.equal(r.status, 302);
  const again = await fetch(`${t.base}/portal/reset/${reset}`);
  assert.equal(again.status, 410);
});

/* 4. A charge can only be linked to a note on the same patient's chart. */
test("billing: another patient's note isn't listed on, or linkable to, a charge", async () => {
  const [pid, other] = t.ctx.patients;
  const noteId = Number(t.db.prepare(`INSERT INTO notes (patient_id, author_id, type, format, content, status, service_date, signed_at, signed_by)
    VALUES (?, ?, 'trt_visit', 'narrative', '{"assessment":"OTHER-PATIENT-NOTE"}', 'signed', date('now'), datetime('now'), ?)`)
    .run(other, t.ctx.users.nurse, t.ctx.users.nurse).lastInsertRowid);
  const billing = await t.login("billing");
  const form = await billing.get(`/ehr/patients/${pid}/charges/new`);
  assert.equal(form.status, 200);
  const sel = form.text.match(/<select name="note_id"[\s\S]*?<\/select>/);
  assert.ok(sel, "supporting-note dropdown present");
  assert.doesNotMatch(sel[0], new RegExp(`value="${noteId}"`));
  const r = await billing.post(`/ehr/patients/${pid}/charges`, { date_of_service: "2026-01-05", cpt_code: "99213", note_id: String(noteId) });
  assert.equal(r.status, 400);
  assert.match(r.text, /Choose a note that belongs to this patient/);
  assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM charges WHERE note_id = ?").get(noteId).n, 0);
});

/* 5. CSV exports neutralise formulas, including tab/CR-prefixed ones. */
test("CSV cells: formula prefixes (=, +, -, @, tab, CR) are neutralised and quoted", () => {
  assert.equal(csvField("=HYPERLINK(\"x\")"), `"'=HYPERLINK(""x"")"`);
  assert.equal(csvField("\t=1+1"), `"'\t=1+1"`);
  assert.equal(csvField("\r=1+1"), `"'\r=1+1"`);
  assert.equal(csvField("@SUM(A1)"), `"'@SUM(A1)"`);
  assert.equal(csvField("a\rb"), `"a\rb"`);
  assert.equal(csvField("plain"), "plain");
  assert.equal(csvField(null), "");
});

/* 6. Mail: no CR/LF (SMTP command / header injection) or multiple recipients in the To address. */
test("mailer rejects recipient addresses that could inject SMTP commands or extra recipients", async () => {
  sent.length = 0;
  await assert.rejects(mailer.sendMail({ to: "a@example.com\r\nRCPT TO:<x@evil.example>", subject: "s", text: "t", html: "h" }), /Invalid recipient/);
  await assert.rejects(mailer.sendMail({ to: "a@example.com, b@evil.example", subject: "s", text: "t", html: "h" }), /Invalid recipient/);
  assert.equal(sent.length, 0);
  await mailer.sendMail({ to: "ok@example.com", subject: "s", text: "t", html: "h" });
  await mailer.sendMail({ to: "Sales <sales@example.com>", subject: "s", text: "t", html: "h" });
  assert.equal(sent.length, 2);
});

/* 7. The sales "book a demo" form is mounted before the global same-origin check; it must still refuse cross-site posts. */
test("POST /software/demo refuses cross-origin form posts", async () => {
  const r = await rawPost("/software/demo", { name: "Spam", email: "spam@example.com" }, { origin: "https://evil.example" });
  assert.equal(r.status, 403);
  assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM sales_leads WHERE email = 'spam@example.com'").get().n, 0);
});

/* 8. Staff sign-in: failed attempts are throttled per IP (password spraying across accounts / unknown emails). */
test("staff login: an IP with many failed sign-ins is throttled, even for a correct password", async () => {
  auth.resetLoginRateLimit();
  try {
    const c = t.client();
    for (let i = 0; i < 20; i++) {
      const r = await c.post("/ehr/login", { email: `nobody${i}@example.com`, password: "Wrong-Password-1!" });
      assert.equal(r.status, 401);
    }
    const blocked = await c.post("/ehr/login", { email: "admin@example.com", password: "Test-Password-123!" });
    assert.equal(blocked.status, 429);
    assert.match(blocked.text, /Too many failed sign-in attempts/);
    assert.ok(t.db.prepare("SELECT 1 FROM audit_log WHERE action = 'login_throttled'").get());
  } finally {
    auth.resetLoginRateLimit();
  }
  // After the window (reset here) sign-in works again.
  await t.login("admin");
});
