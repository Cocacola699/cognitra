import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import generateHandler from "../api/generate-questions.js";
import reviewHandler from "../api/question-review.js";
import { mutateGitHubJson } from "../lib/github-bank.js";
import { buildPracticeCacheDocument, PRACTICE_CACHE_TTL_MS, practiceCacheConfig, validatePracticeCache } from "../lib/practice-cache.js";
import { sealSession } from "../lib/security.js";
import { unsealPrivatePayload } from "../lib/security.js";
import assessmentStartHandler from "../api/assessment-start.js";
import { generationConfig, validateGeneratedItems, validateGenerationInput } from "../lib/creator-generation.js";

const secret = "test-secret-that-is-long-enough-for-test-only";
function token() {
  const data = Buffer.from(JSON.stringify({ role: "creator", exp: Date.now() + 60_000 })).toString("base64url");
  return `${data}.${crypto.createHmac("sha256", secret).update(data).digest("base64url")}`;
}
function response() {
  return { statusCode: 200, headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } };
}
function sampleItems() {
  return [0, 1, 2].map(i => ({ prompt: `Original reasoning question number ${i + 1}?`, options: [`choice ${i}-a`, `choice ${i}-b`, `choice ${i}-c`, `choice ${i}-d`], correct_index: i % 4, rationale: `Because option ${i} is correct.`, difficulty: ["easy", "medium", "hard"][i], construct: "Pattern reasoning" }));
}

test("creator input rejects unsupported values and keeps deterministic configuration secrets out", () => {
  assert.throws(() => validateGenerationInput({ domain: "made up", ageBand: "13–17 years", difficulty: "Mostly easy", count: 3 }));
  const input = validateGenerationInput({ domain: "Fluid reasoning", ageBand: "13–17 years", difficulty: "Mostly easy", count: 3, instructions: "use patterns" });
  const one = generationConfig(input, "test-model");
  const two = generationConfig(input, "test-model");
  assert.equal(one.configHash, two.configHash);
  assert.equal(JSON.stringify(one).includes("use patterns"), false);
  assert.notEqual(one.configHash, generationConfig({ ...input, instructions: "use numbers" }, "test-model").configHash);
});

test("generated set enforces exact count, distinct options and unique prompts", () => {
  const input = { domain: "Fluid reasoning", ageBand: "13–17 years", count: 3 };
  assert.equal(validateGeneratedItems(sampleItems(), input).length, 3);
  assert.throws(() => validateGeneratedItems(sampleItems().slice(0, 2), input), /exactly 3/);
  const duplicate = sampleItems(); duplicate[1].prompt = duplicate[0].prompt;
  assert.throws(() => validateGeneratedItems(duplicate, input), /duplicate prompts/);
  const options = sampleItems(); options[0].options[1] = options[0].options[0];
  assert.throws(() => validateGeneratedItems(options, input), /invalid/);
});

test("GitHub JSON mutation retries a SHA conflict and preserves existing items", async t => {
  const originalFetch = globalThis.fetch;
  const oldEnv = { ...process.env };
  process.env.CREATOR_SESSION_SECRET = secret; process.env.GITHUB_TOKEN = "test-token"; process.env.GITHUB_OWNER = "owner"; process.env.GITHUB_REPO = "repo"; process.env.GITHUB_BRANCH = "main";
  const existing = { schema_version: 1, items: [{ id: "preserve-me", prompt: "Existing prompt" }] };
  let writes = 0;
  globalThis.fetch = async (url, options = {}) => {
    if (options.method === "PUT" && writes++ === 0) return new Response(JSON.stringify({ message: "sha does not match" }), { status: 409 });
    if (options.method === "PUT") return new Response(JSON.stringify({ commit: { sha: "saved" } }), { status: 200 });
    return new Response(JSON.stringify({ sha: "current-sha", content: Buffer.from(JSON.stringify(existing)).toString("base64") }), { status: 200 });
  };
  t.after(() => { globalThis.fetch = originalFetch; for (const key of Object.keys(process.env)) if (!(key in oldEnv)) delete process.env[key]; Object.assign(process.env, oldEnv); });
  const result = await mutateGitHubJson("data/question-bank.json", bank => { bank.items.push({ id: "new-item" }); return bank; }, "test write");
  assert.equal(writes, 2); assert.deepEqual(result.document.items.map(item => item.id), ["preserve-me", "new-item"]);
});

test("public practice cache is shared by configuration for exactly one week and keeps keys encrypted", t => {
  const oldSecret = process.env.CREATOR_SESSION_SECRET;
  process.env.CREATOR_SESSION_SECRET = secret;
  t.after(() => { if (oldSecret === undefined) delete process.env.CREATOR_SESSION_SECRET; else process.env.CREATOR_SESSION_SECRET = oldSecret; });
  const now = Date.now();
  const key = practiceCacheConfig({ age: 14, ageBand: "13–17 years", domain: "Fluid reasoning", count: 3, model: "test-model" });
  assert.equal(key.hash, practiceCacheConfig({ age: 14, ageBand: "13–17 years", domain: "Fluid reasoning", count: 3, model: "test-model" }).hash);
  assert.notEqual(key.hash, practiceCacheConfig({ age: 14, ageBand: "13–17 years", domain: "Knowledge", count: 3, model: "test-model" }).hash);
  const items = sampleItems().map((item, i) => ({ ...item, id: `q-${i}`, domain: "Fluid reasoning", age_band: "13–17 years" }));
  const expiresAt = now + PRACTICE_CACHE_TTL_MS;
  const ciphertext = sealSession({ v: 3, exp: expiresAt, questions: items.map(({ id, correct_index, rationale }) => ({ id, correct_index, rationale })) });
  const doc = buildPracticeCacheDocument({ config: key.config, hash: key.hash, items, now, encryptedAnswers: ciphertext });
  assert.equal(JSON.stringify(doc).includes('"correct_index"'), false);
  assert.equal(JSON.stringify(doc).includes("Because option"), false);
  const hit = validatePracticeCache(doc, key, now + 1);
  assert.equal(hit.items.length, 3); assert.equal(hit.items[0].correct_index, items[0].correct_index); assert.equal(hit.expiresAt, doc.expires_at);
  assert.equal(validatePracticeCache(doc, key, expiresAt).expired, true);
});

test("assessment start serves one shared cached practice set to matching users", async t => {
  const originalFetch = globalThis.fetch;
  const oldEnv = { ...process.env };
  const files = new Map();
  let groqCalls = 0;
  Object.assign(process.env, { CREATOR_SESSION_SECRET: secret, GROQ_API_KEY: "test-key", GROQ_MODEL: "test-model", GITHUB_TOKEN: "test-token", GITHUB_OWNER: "owner", GITHUB_REPO: "repo", GITHUB_BRANCH: "main", GITHUB_BANK_PATH: "data/question-bank.json" });
  const generated = [0, 1, 2, 3, 4].map(i => ({ ...sampleItems()[i % 3], domain: "Fluid reasoning", age_band: "13–17 years", prompt: `Generated fluid reasoning question ${i + 1}?` }));
  globalThis.fetch = async (url, options = {}) => {
    if (String(url).startsWith("https://api.groq.com/")) {
      groqCalls++;
      if (groqCalls === 1) {
        const malformed = structuredClone(generated);
        malformed[0].options[1] = malformed[0].options[0];
        return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ items: malformed }) } }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ items: generated }) } }] }), { status: 200 });
    }
    const path = decodeURIComponent(new URL(url).pathname.split("/contents/")[1] || "");
    if (options.method === "PUT") {
      const payload = JSON.parse(options.body);
      files.set(path, { sha: crypto.randomUUID(), text: Buffer.from(payload.content, "base64").toString("utf8") });
      return new Response(JSON.stringify({ commit: { sha: "commit" } }), { status: 200 });
    }
    const file = files.get(path);
    if (!file) return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
    return new Response(JSON.stringify({ sha: file.sha, content: Buffer.from(file.text).toString("base64") }), { status: 200 });
  };
  t.after(() => { globalThis.fetch = originalFetch; for (const key of Object.keys(process.env)) if (!(key in oldEnv)) delete process.env[key]; Object.assign(process.env, oldEnv); });

  const req = { method: "POST", headers: {}, body: { age: 14, ageMonths: 0, ageBand: "13–17 years", domain: "Fluid reasoning", count: 5, mode: "practice" } };
  const first = response(); await assessmentStartHandler(req, first);
  assert.equal(first.statusCode, 200); assert.equal(first.body.questionSetCache.status, "miss"); assert.equal(groqCalls, 2);
  assert.equal(first.body.questions.length, 5);
  assert.ok(first.body.questions.every(question => !("correct_index" in question) && !("rationale" in question)));
  const cacheFile = [...files.entries()].find(([path]) => path.startsWith("data/question-sets/"));
  assert.ok(cacheFile);
  assert.ok(cacheFile[1].text.includes("answer_key_ciphertext"));
  assert.equal(cacheFile[1].text.includes('"correct_index"'), false);

  const second = response(); await assessmentStartHandler(req, second);
  assert.equal(second.statusCode, 200); assert.equal(second.body.questionSetCache.status, "hit"); assert.equal(groqCalls, 2);
  assert.deepEqual(second.body.questions.map(question => question.id).sort(), first.body.questions.map(question => question.id).sort());
});

test("missing assessment storage secrets return a clear service-unavailable response", async t => {
  const previous = process.env.CREATOR_SESSION_SECRET;
  process.env.CREATOR_SESSION_SECRET = "";
  t.after(() => { if (previous === undefined) delete process.env.CREATOR_SESSION_SECRET; else process.env.CREATOR_SESSION_SECRET = previous; });
  const res = response();
  await assessmentStartHandler({ method: "POST", headers: {}, body: {} }, res);
  assert.equal(res.statusCode, 503);
  assert.match(res.body.error, /temporarily unavailable/i);
  assert.equal(res.body.error.includes("GITHUB_TOKEN"), false);
});

test("generation persists drafts, reuses a validated cache, and review requires attestation", async t => {
  const originalFetch = globalThis.fetch;
  const oldEnv = { ...process.env };
  const files = new Map();
  const writes = new Map();
  let groqCalls = 0;
  process.env.CREATOR_SESSION_SECRET = secret;
  process.env.GROQ_API_KEY = "test-key";
  process.env.GROQ_MODEL = "test-model";
  process.env.GITHUB_TOKEN = "test-token";
  process.env.GITHUB_OWNER = "owner";
  process.env.GITHUB_REPO = "repo";
  process.env.GITHUB_BRANCH = "main";
  process.env.GITHUB_BANK_PATH = "data/question-bank.json";

  globalThis.fetch = async (url, options = {}) => {
    if (String(url).startsWith("https://api.groq.com/")) {
      groqCalls++;
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ items: sampleItems() }) } }] }), { status: 200 });
    }
    const path = decodeURIComponent(new URL(url).pathname.split("/contents/")[1] || "");
    if (options.method === "PUT") {
      writes.set(path, (writes.get(path) || 0) + 1);
      const payload = JSON.parse(options.body);
      files.set(path, { sha: crypto.randomUUID(), text: Buffer.from(payload.content, "base64").toString("utf8") });
      return new Response(JSON.stringify({ commit: { sha: "commit" } }), { status: 200 });
    }
    const file = files.get(path);
    if (!file) return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
    return new Response(JSON.stringify({ sha: file.sha, content: Buffer.from(file.text).toString("base64") }), { status: 200 });
  };
  t.after(() => { globalThis.fetch = originalFetch; for (const key of Object.keys(process.env)) if (!(key in oldEnv)) delete process.env[key]; Object.assign(process.env, oldEnv); });

  const body = { domain: "Fluid reasoning", ageBand: "13–17 years", difficulty: "Balanced easy, medium and hard", count: 3, instructions: "use patterns" };
  const req = () => ({ method: "POST", headers: { authorization: `Bearer ${token()}` }, body });
  const unauthorized = response(); await generateHandler({ ...req(), headers: {} }, unauthorized);
  assert.equal(unauthorized.statusCode, 401);
  const first = response(); await generateHandler(req(), first);
  assert.equal(first.statusCode, 200); assert.equal(first.body.cache, "miss"); assert.equal(first.body.saved_count, 3); assert.equal(groqCalls, 1);
  const creatorCachePath = [...files.keys()].find(path => path.startsWith("data/question-sets/"));
  assert.ok(creatorCachePath); assert.equal(files.get(creatorCachePath).text.includes('"correct_index"'), false);
  const storedBank = JSON.parse(files.get("data/question-bank.json").text);
  assert.equal(storedBank.items.length, 3); assert.ok(storedBank.items.every(item => item.bank_status === "draft" && item.psychometric_status === "unvalidated"));
  assert.equal(files.get("data/question-bank.json").text.includes('"correct_index"'), false);
  const bankAnswers = unsealPrivatePayload(storedBank.answer_key_ciphertext);
  const bank = { ...storedBank, items: storedBank.items.map(item => ({ ...item, ...bankAnswers.find(answer => answer.id === item.id) })) };

  const second = response(); await generateHandler(req(), second);
  assert.equal(second.statusCode, 200); assert.equal(second.body.cache, "hit"); assert.equal(second.body.saved_count, 0); assert.equal(second.body.duplicate_count, 3); assert.equal(groqCalls, 1);
  assert.equal(writes.get("data/question-bank.json"), 1);
  assert.deepEqual(second.body.items.map(item => item.id), first.body.items.map(item => item.id));

  const cachePath = [...files.keys()].find(path => path.startsWith("data/question-sets/"));
  assert.equal(files.get(cachePath).text.includes('"correct_index"'), false);
  const savedCache = files.get(cachePath);
  const corrupt = JSON.parse(savedCache.text); corrupt.config_hash = "wrong";
  files.set(cachePath, { sha: savedCache.sha, text: JSON.stringify(corrupt) });
  const rejectedCache = response(); await generateHandler(req(), rejectedCache);
  assert.equal(rejectedCache.statusCode, 502); assert.equal(groqCalls, 1);
  files.set(cachePath, savedCache);

  const unattested = response(); await reviewHandler({ ...req(), body: { itemId: bank.items[0].id, action: "approve_practice" } }, unattested);
  assert.equal(unattested.statusCode, 400);
  const unknown = response(); await reviewHandler({ ...req(), body: { itemId: "missing", action: "retire" } }, unknown);
  assert.equal(unknown.statusCode, 404);
  const approved = response(); await reviewHandler({ ...req(), body: { itemId: bank.items[0].id, action: "approve_practice", reviewerAttestation: true, note: "Reviewed" } }, approved);
  assert.equal(approved.statusCode, 200); assert.equal(approved.body.psychometric_status, "unvalidated");
  const updated = JSON.parse(files.get("data/question-bank.json").text).items[0];
  assert.equal(updated.bank_status, "approved_practice"); assert.equal(updated.content_review.human_reviewed, true); assert.equal(updated.psychometric_status, "unvalidated");
  const retire = response(); await reviewHandler({ ...req(), body: { itemId: updated.id, action: "retire" } }, retire);
  assert.equal(retire.statusCode, 200); assert.equal(JSON.parse(files.get("data/question-bank.json").text).items[0].bank_status, "retired");
});
