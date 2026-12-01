"use strict";
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { start } = require("./helpers");
const readiness = require("../src/readiness");

let t;
before(async () => { t = await start(); });
after(async () => { await t.stop(); });

test("launch readiness page: admins only, lists required checks and reminders", async () => {
  const fd = await t.login("frontdesk");
  assert.equal((await fd.get("/ehr/admin/readiness")).status, 403);
  const admin = await t.login("admin");
  const r = await admin.get("/ehr/admin/readiness");
  assert.equal(r.status, 200);
  assert.match(r.text, /Database is on a persistent disk/);
  assert.match(r.text, /Business associate agreement/);
  assert.match(r.text, /required items? to finish before go-live/);
  assert.match((await admin.get("/ehr/admin")).text, /\/ehr\/admin\/readiness/);
});

test("readiness checks react to the environment", () => {
  const env = { NODE_ENV: "production", TRUST_PROXY: "1", EHR_PUBLIC_URL: "https://clinic.example.com", EHR_REQUIRE_MFA: "1" };
  const byKey = (e) => Object.fromEntries(readiness.checks(t.db, e).map((c) => [c.key, c]));
  let c = byKey(env);
  assert.equal(c.production.ok, true);
  assert.equal(c.public_url.ok, true);
  assert.equal(c.mfa_required.ok, true);
  assert.equal(c.demo_off.ok, true);
  assert.equal(c.storage.ok, false, "in-memory test DB is not persistent");
  c = byKey({ ...env, EHR_DEMO: "1", NODE_ENV: "development", EHR_PUBLIC_URL: "" });
  assert.equal(c.demo_off.ok, false);
  assert.equal(c.production.ok, false);
  assert.equal(c.public_url.ok, false);
  assert.ok(readiness.blockers(t.db, env).every((b) => b.level === "required"));
});
