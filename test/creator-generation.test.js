import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import generateHandler from "../api/generate-questions.js";
import reviewHandler from "../api/question-review.js";
import { mutateGitHubJson } from "../lib/github-bank.js";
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
  process.env.GITHUB_TOKEN = "test-token"; process.env.GITHUB_OWNER = "owner"; process.env.GITHUB_REPO = "repo"; process.env.GITHUB_BRANCH = "main";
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
  const bank = JSON.parse(files.get("data/question-bank.json").text);
  assert.equal(bank.items.length, 3); assert.ok(bank.items.every(item => item.bank_status === "draft" && item.psychometric_status === "unvalidated"));

  const second = response(); await generateHandler(req(), second);
  assert.equal(second.statusCode, 200); assert.equal(second.body.cache, "hit"); assert.equal(second.body.saved_count, 0); assert.equal(second.body.duplicate_count, 3); assert.equal(groqCalls, 1);
  assert.equal(writes.get("data/question-bank.json"), 1);
  assert.deepEqual(second.body.items.map(item => item.id), first.body.items.map(item => item.id));

  const cachePath = [...files.keys()].find(path => path.startsWith("data/question-sets/"));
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
