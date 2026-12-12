"use strict";
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { start } = require("./helpers");
const ai = require("../src/ai-review");
const { pageCount } = require("../src/routes/scan");

let t, lastReq = null;
const PDF = Buffer.from("%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n");
const dataUrl = (buf, mime = "application/pdf") => `data:${mime};base64,${buf.toString("base64")}`;

before(async () => {
  t = await start();
  ai.setClient({ beta: { messages: { create: async (body) => {
    lastReq = body;
    return { stop_reason: "end_turn", model: "claude-test", content: [{ type: "text", text: JSON.stringify({
      summary: "Missing the injection lot and site.",
      findings: [{ severity: "high", category: "Other", issue: "No lot number for the 96372/J1071 claim.", suggestion: "Record the lot, dose and site.", quote: "" }],
    }) }] };
  } } } });
});
after(async () => { ai.setClient(null); await t.stop(); });

test("upload a PDF: sent to the AI as a document, findings shown, nothing stored", async () => {
  const c = await t.login("nurse");
  const form = await c.get("/ehr/scan");
  assert.equal(form.status, 200);
  assert.match(form.text, /Note scanner/);
  for (const x of ["TRT intake", "TRT visit", "Visit note", "Injection note", "Lab review", "Contact note", "Stop therapy / discharge"]) assert.match(form.text, new RegExp(`<option value="${x}"`), x);
  assert.doesNotMatch(form.text, /AHCCCS|psychotherapy|group|90837/i);
  const before = t.db.prepare("SELECT COUNT(*) AS n FROM notes").get().n;
  const r = await c.post("/ehr/scan", { pdf_data: dataUrl(PDF), payer: "medicare", note_type: "Injection note", context: "Billed 96372 and J1071" });
  assert.equal(r.status, 200, r.text.slice(0, 400));
  assert.match(r.text, /Missing the injection lot and site/);
  assert.match(r.text, /No lot number for the 96372\/J1071 claim/);
  assert.match(r.text, /1 page/);
  const doc = lastReq.messages[0].content[0];
  assert.equal(doc.type, "document");
  assert.equal(doc.source.media_type, "application/pdf");
  assert.equal(Buffer.from(doc.source.data, "base64").toString("latin1", 0, 5), "%PDF-");
  assert.match(lastReq.messages[0].content[1].text, /Medicare/);
  assert.match(lastReq.messages[0].content[1].text, /The clinician says the note type is: Injection note\./);
  assert.match(lastReq.messages[0].content[1].text, /Billed 96372 and J1071/);
  assert.match(lastReq.system, /testosterone replacement therapy/);
  assert.doesNotMatch(lastReq.system, /AHCCCS|AMPM|psychotherapy/);
  assert.match(lastReq.system, /PDF document/);
  assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM notes").get().n, before);
  const a = t.db.prepare("SELECT detail FROM audit_log WHERE action = 'scan_pdf' ORDER BY id DESC LIMIT 1").get();
  assert.match(a.detail, /medicare; 1 pages/);
  // An unknown payer (e.g. the removed AHCCCS option) falls back to commercial.
  await c.post("/ehr/scan", { pdf_data: dataUrl(PDF), payer: "ahcccs" });
  assert.match(lastReq.messages[0].content[1].text, /commercial insurance plan/);
});

test("large PDFs go through the upload limit; non-PDFs and oversize files are refused", async () => {
  const c = await t.login("nurse");
  const big = Buffer.concat([PDF, Buffer.alloc(3 * 1024 * 1024, 32)]);
  assert.equal((await c.post("/ehr/scan", { pdf_data: dataUrl(big), payer: "commercial" })).status, 200);
  const notPdf = await c.post("/ehr/scan", { pdf_data: dataUrl(Buffer.from("<html>hi</html>")), payer: "commercial" });
  assert.equal(notPdf.status, 400);
  assert.match(notPdf.text, /isn&#39;t a PDF|isn't a PDF/);
  const huge = Buffer.concat([PDF, Buffer.alloc(10.5 * 1024 * 1024, 32)]);
  const r = await c.post("/ehr/scan", { pdf_data: dataUrl(huge), payer: "commercial" });
  assert.equal(r.status, 400);
  assert.match(r.text, /too large/);
  assert.equal((await c.post("/ehr/scan", { payer: "commercial" })).status, 400);
});

test("only clinical staff can scan; AI errors are explained", async () => {
  const fd = await t.login("frontdesk");
  assert.equal((await fd.get("/ehr/scan")).status, 403);
  ai.setClient({ beta: { messages: { create: async () => { const e = new Error("Your credit balance is too low"); e.status = 400; throw e; } } } });
  const c = await t.login("nurse");
  const r = await c.post("/ehr/scan", { pdf_data: dataUrl(PDF), payer: "commercial" });
  assert.equal(r.status, 502);
  assert.match(r.text, /no API credits/);
  assert.equal(pageCount(Buffer.from("/Type /Pages /Type /Page /Type /Page")), 2);
});
