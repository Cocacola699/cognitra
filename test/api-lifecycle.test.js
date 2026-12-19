import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import vm from "node:vm";
import assessmentStartHandler from "../api/assessment-start.js";
import assessmentSubmitHandler from "../api/assessment-submit.js";
import creatorAuthHandler from "../api/creator-auth.js";
import { sealSession, verifyCreatorToken } from "../lib/security.js";
import { formatAIFeedback } from "../lib/feedback-format.js";

const secret = "api-lifecycle-test-secret-at-least-32-characters";
function response() {
  return { statusCode: 200, headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } };
}
function takeEnv(t, values) {
  const old = { ...process.env };
  Object.assign(process.env, values);
  t.after(() => { for (const key of Object.keys(process.env)) if (!(key in old)) delete process.env[key]; Object.assign(process.env, old); });
}
function eligibleItems() {
  const domains = ["Fluid reasoning", "Knowledge", "Quantitative reasoning", "Visual-spatial processing", "Working memory"];
  const result = [];
  for (const domain of domains) {
    for (const [difficulty, n] of [["easy", 2], ["medium", 4], ["hard", 2]]) {
      for (let i = 0; i < n; i++) {
        const id = `${domain}-${difficulty}-${i}`;
        result.push({ id, domain, age_band: "13–17 years", difficulty, prompt: `Reviewed item ${id} asks a reasoning question?`, options: ["Option Alpha", "Option Bravo", "Option Charlie", "Option Delta"], correct_index: 0, rationale: "The first option is correct.", construct: domain, bank_status: "approved_practice", psychometric_status: "unvalidated", content_review: { human_reviewed: true } });
      }
    }
  }
  return result;
}
function stubBank(t, items) {
  const previous = globalThis.fetch;
  process.env.GITHUB_TOKEN = "test"; process.env.GITHUB_OWNER = "owner"; process.env.GITHUB_REPO = "repo"; process.env.GITHUB_BRANCH = "main"; process.env.GITHUB_BANK_PATH = "data/question-bank.json";
  globalThis.fetch = async () => new Response(JSON.stringify({ sha: "bank-sha", content: Buffer.from(JSON.stringify({ schema_version: 2, items })).toString("base64") }), { status: 200 });
  t.after(() => { globalThis.fetch = previous; });
}

test("creator authentication rejects invalid passwords and issues verifiable short-lived tokens", t => {
  takeEnv(t, { CREATOR_PASSWORD: "creator-pass", CREATOR_SESSION_SECRET: secret });
  const bad = response(); creatorAuthHandler({ method: "POST", body: { password: "wrong" } }, bad);
  assert.equal(bad.statusCode, 401);
  const good = response(); creatorAuthHandler({ method: "POST", body: { password: "creator-pass" } }, good);
  assert.equal(good.statusCode, 200); assert.equal(verifyCreatorToken(good.body.token), true);
  const method = response(); creatorAuthHandler({ method: "GET", headers: {}, body: {} }, method);
  assert.equal(method.statusCode, 405);
});

test("practice assessment start fails safely when the generation key is absent", async t => {
  takeEnv(t, { CREATOR_SESSION_SECRET: secret, GROQ_MODEL: "model", GROQ_API_KEY: "key" });
  stubBank(t, []);
  // A matching cache path is not present; storage returns 404 and no generation key is consumed here.
  const previous = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    if (options.method === "PUT") return new Response(JSON.stringify({ commit: { sha: "saved" } }), { status: 200 });
    const path = new URL(url).pathname;
    if (path.endsWith("question-bank.json")) return new Response(JSON.stringify({ sha: "bank", content: Buffer.from(JSON.stringify({ schema_version: 2, items: [] })).toString("base64") }), { status: 200 });
    return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
  };
  // This request cannot fill from the empty bank; Groq is deliberately not called by this test.
  process.env.GROQ_API_KEY = "";
  const res = response();
  await assessmentStartHandler({ method: "POST", headers: {}, body: { age: 14, ageMonths: 0, ageBand: "13–17 years", domain: "Fluid reasoning", count: 5, mode: "practice" } }, res);
  assert.equal(res.statusCode, 503);
  assert.match(res.body.error, /temporarily unavailable/i);
  globalThis.fetch = previous;
});

test("standardized mode remains locked and experimental mode exposes no answer keys", async t => {
  takeEnv(t, { CREATOR_SESSION_SECRET: secret });
  const items = eligibleItems();
  stubBank(t, items);
  const standardized = response();
  await assessmentStartHandler({ method: "POST", headers: {}, body: { age: 14, ageMonths: 0, ageBand: "13–17 years", domain: "", count: 10, mode: "standardized" } }, standardized);
  assert.equal(standardized.statusCode, 409);
  assert.match(standardized.body.error, /no professionally validated/i);

  const experimental = response();
  await assessmentStartHandler({ method: "POST", headers: {}, body: { age: 14, ageMonths: 0, ageBand: "13–17 years", domain: "", count: 40, mode: "experimental_iq" } }, experimental);
  assert.equal(experimental.statusCode, 200); assert.equal(experimental.body.questions.length, 40);
  assert.ok(experimental.body.questions.every(q => !Object.hasOwn(q, "correct_index") && !Object.hasOwn(q, "rationale")));
  assert.match(experimental.body.notice, /not a genuine or validated IQ score/i);

  stubBank(t, []);
  const unavailable = response();
  await assessmentStartHandler({ method: "POST", headers: {}, body: { age: 14, ageMonths: 0, ageBand: "13–17 years", domain: "", count: 40, mode: "experimental_iq" } }, unavailable);
  assert.equal(unavailable.statusCode, 409);
  assert.match(unavailable.body.error, /• Fluid reasoning: 0 easy, 0 medium, 0 hard/);
  assert.doesNotMatch(unavailable.body.error, /Available pool: \{/);
});

test("assessment submit scores only sealed answers and rejects tampered answer maps", async t => {
  takeEnv(t, { CREATOR_SESSION_SECRET: secret, GROQ_API_KEY: "", GROQ_MODEL: "" });
  const questions = [{ id: "q1", domain: "Fluid reasoning", difficulty: "easy", prompt: "Which option completes the pattern?", options: ["A", "B", "C", "D"], correct_index: 2, rationale: "C completes the sequence." }];
  const sessionToken = sealSession({ v: 3, sessionId: crypto.randomUUID(), exp: Date.now() + 60_000, mode: "practice", ageBand: "13–17 years", questions });
  const good = response();
  await assessmentSubmitHandler({ method: "POST", headers: {}, body: { sessionToken, answers: { q1: 2 }, timings: {}, score: { correct: 99, total: 99 } } }, good);
  assert.equal(good.statusCode, 200); assert.equal(good.body.score.correct, 1); assert.equal(good.body.score.total, 1);
  const unknown = response();
  await assessmentSubmitHandler({ method: "POST", headers: {}, body: { sessionToken, answers: { attacker: 2 } } }, unknown);
  assert.equal(unknown.statusCode, 400);
  const invalidOption = response();
  await assessmentSubmitHandler({ method: "POST", headers: {}, body: { sessionToken, answers: { q1: 9 } } }, invalidOption);
  assert.equal(invalidOption.statusCode, 400);
});

test("frontend inline JavaScript parses", () => {
  const html = fs.readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const script = html.match(/<script>([\s\S]*?)<\/script>/i)?.[1];
  assert.ok(script, "expected an inline application script");
  assert.doesNotThrow(() => new vm.Script(script, { filename: "index.html inline script" }));
  assert.match(html, /id="assessmentBandNotice"/);
  assert.doesNotMatch(html, /id="assessmentBand"/);
  assert.match(html, /id="assessmentAgeNotice"/);
  assert.doesNotMatch(html, /This practice mode is currently available/);
  assert.match(html, /assessment-guidance\{position:sticky/);
  assert.match(html, /@media\(max-width:760px\)\{#assessmentSetup>\.assessment-guidance\{position:static\}\}/);
  assert.match(script, /const band=bandForAge\(age\)/);
});

test("AI feedback removes Markdown markers and preserves readable list structure", () => {
  const source = "**Practice Quiz Feedback** - **Overall**: You scored 2/10. - **Domain Breakdown** - *Fluid reasoning*: 0/2. --- ### Practical Study Suggestions 1. **Increase practice** – Try more items.";
  const formatted = formatAIFeedback(source);
  assert.match(formatted, /Practice Quiz Feedback/);
  assert.match(formatted, /• Overall:/);
  assert.match(formatted, /• Fluid reasoning:/);
  assert.match(formatted, /Practical Study Suggestions/);
  assert.match(formatted, /• Increase practice/);
  assert.doesNotMatch(formatted, /\*\*|\*|###|---|\b1\./);
  assert.equal(formatAIFeedback("<img src=x onerror=alert(1)>"), "<img src=x onerror=alert(1)>");
});

test("assessment submit returns normalized AI feedback text", async t => {
  takeEnv(t, { CREATOR_SESSION_SECRET: secret, GROQ_API_KEY: "test-key", GROQ_MODEL: "test-model" });
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ choices: [{ message: { content: "**Quiz summary** - **Overall**: 1/1 correct. --- ### Study ideas 1. **Review patterns**." } }] }), { status: 200 });
  t.after(() => { globalThis.fetch = previousFetch; });
  const questions = [{ id: "feedback-q", domain: "Fluid reasoning", difficulty: "easy", prompt: "Which option completes the pattern?", options: ["A", "B", "C", "D"], correct_index: 2, rationale: "C completes the sequence." }];
  const sessionToken = sealSession({ v: 3, sessionId: crypto.randomUUID(), exp: Date.now() + 60_000, mode: "practice", ageBand: "13–17 years", questions });
  const res = response();
  await assessmentSubmitHandler({ method: "POST", headers: {}, body: { sessionToken, answers: { "feedback-q": 2 }, timings: {} } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.aiFeedback, "Quiz summary\n• Overall: 1/1 correct.\nStudy ideas\n• Review patterns.");
});
