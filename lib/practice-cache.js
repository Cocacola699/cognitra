import crypto from "node:crypto";
import { validateGeneratedItems } from "./creator-generation.js";
import { unsealSession } from "./security.js";

export const PRACTICE_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const PRACTICE_CACHE_PROMPT_VERSION = "cognitra-practice-v3";
export const PRACTICE_DIFFICULTY = "Balanced easy, medium and hard";

export function practiceCacheConfig({ age, ageBand, domain = "", count, model }) {
  const config = { age, ageBand, domain, difficulty: PRACTICE_DIFFICULTY, count, prompt_version: PRACTICE_CACHE_PROMPT_VERSION, model };
  const hash = crypto.createHash("sha256").update(JSON.stringify(config)).digest("hex");
  return { config, hash };
}

export function validatePracticeCache(document, { config, hash }, now = Date.now()) {
  if (!document || !Array.isArray(document.items) || !document.items.length) return null;
  if (document.schema_version !== 2 || document.config_hash !== hash ||
      JSON.stringify(document.config) !== JSON.stringify(config) || document.prompt_version !== PRACTICE_CACHE_PROMPT_VERSION ||
      document.model !== config.model || document.items.length !== config.count || typeof document.expires_at !== "string") {
    throw new Error("The saved practice question set is invalid and cannot be reused.");
  }
  const createdAt = Date.parse(document.created_at);
  const expiresAt = Date.parse(document.expires_at);
  if (!Number.isFinite(createdAt) || !Number.isFinite(expiresAt) || expiresAt !== createdAt + PRACTICE_CACHE_TTL_MS) {
    throw new Error("The saved practice question set has invalid expiry metadata.");
  }
  if (now >= expiresAt) return { expired: true, expiresAt: document.expires_at };
  const answerPayload = unsealSession(document.answer_key_ciphertext).questions;
  const publicItems = document.items;
  if (!Array.isArray(answerPayload) || answerPayload.length !== publicItems.length) throw new Error("The saved practice answer key is incomplete.");
  const answers = new Map(answerPayload.map(answer => [answer.id, answer]));
  const restored = publicItems.map(item => {
    const answer = answers.get(item.id);
    if (!answer || !Number.isInteger(answer.correct_index) || answer.correct_index < 0 || answer.correct_index > 3 || typeof answer.rationale !== "string") {
      throw new Error("The saved practice answer key is invalid.");
    }
    return { ...item, correct_index: answer.correct_index, rationale: answer.rationale };
  });
  const validated = validateGeneratedItems(restored, { domain: config.domain, ageBand: config.ageBand, count: config.count });
  // Validation normalises a clone. Keep the cached IDs and exact authored content.
  if (validated.some((item, index) => item.prompt !== publicItems[index].prompt || item.domain !== publicItems[index].domain)) {
    throw new Error("The saved practice question set failed content validation.");
  }
  return { expired: false, expiresAt: document.expires_at, items: restored };
}

export function buildPracticeCacheDocument({ config, hash, items, now = Date.now(), encryptedAnswers }) {
  const createdAt = new Date(now).toISOString();
  const expiresAt = new Date(now + PRACTICE_CACHE_TTL_MS).toISOString();
  return {
    schema_version: 2,
    config_hash: hash,
    config,
    prompt_version: PRACTICE_CACHE_PROMPT_VERSION,
    model: config.model,
    created_at: createdAt,
    expires_at: expiresAt,
    answer_key_ciphertext: encryptedAnswers,
    items: items.map(({ correct_index, rationale, ...item }) => ({ ...item, psychometric_status: "unvalidated", bank_status: "draft" }))
  };
}
