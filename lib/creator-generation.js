import crypto from "node:crypto";
import { AGE_BANDS, DOMAINS, normalizeDifficulty } from "./assessment-engine.js";

export const GENERATION_PROMPT_VERSION = "creator-draft-v1";

export function validateGenerationInput(input) {
  const { domain, ageBand, difficulty, count, instructions = "" } = input || {};
  if (!DOMAINS.includes(domain) || !AGE_BANDS.includes(ageBand) ||
      !["Balanced easy, medium and hard", "Progressive difficulty", "Mostly easy", "Mostly medium", "Mostly hard"].includes(difficulty) ||
      !Number.isInteger(count) || count < 3 || count > 20 || typeof instructions !== "string" || instructions.length > 3000) {
    throw new Error("Choose a supported domain, age band, difficulty, 3–20 questions, and instructions under 3,000 characters.");
  }
  return { domain, ageBand, difficulty, count, instructions };
}

export function generationConfig(input, model) {
  const instructionsHash = crypto.createHash("sha256").update(input.instructions).digest("hex");
  const config = { domain: input.domain, ageBand: input.ageBand, difficulty: input.difficulty, count: input.count, instructionsHash, promptVersion: GENERATION_PROMPT_VERSION, model };
  const configHash = crypto.createHash("sha256").update(JSON.stringify(config)).digest("hex");
  return { config, configHash };
}

export function validateGeneratedItems(items, input) {
  if (!Array.isArray(items) || items.length !== input.count) throw new Error(`The model must return exactly ${input.count} questions.`);
  const prompts = new Set();
  return items.map((item, index) => {
    const itemDomainIsValid = input.domain
      ? item?.domain === input.domain || typeof item?.domain !== "string"
      : DOMAINS.includes(item?.domain);
    if (!item || typeof item.prompt !== "string" || item.prompt.trim().length < 8 ||
        typeof item.rationale !== "string" || !item.rationale.trim() ||
        !itemDomainIsValid || (item.age_band && item.age_band !== input.ageBand) ||
        !Array.isArray(item.options) || item.options.length !== 4 ||
        item.options.some(option => typeof option !== "string" || !option.trim()) ||
        new Set(item.options.map(option => option.trim().toLocaleLowerCase())).size !== 4 ||
        !Number.isInteger(item.correct_index) || item.correct_index < 0 || item.correct_index > 3 ||
        !["easy", "medium", "hard"].includes(normalizeDifficulty(item.difficulty))) {
      throw new Error(`Generated question ${index + 1} has an invalid prompt, options, answer key, explanation, or difficulty.`);
    }
    const promptKey = item.prompt.trim().toLocaleLowerCase().replace(/\s+/g, " ");
    if (prompts.has(promptKey)) throw new Error("The generated set contains duplicate prompts.");
    prompts.add(promptKey);
    return {
      id: crypto.randomUUID(), domain: input.domain || item.domain, age_band: input.ageBand,
      difficulty: normalizeDifficulty(item.difficulty), prompt: item.prompt.trim(),
      stimulus: typeof item.stimulus === "string" ? item.stimulus.trim() : "",
      options: item.options.map(option => option.trim()), correct_index: item.correct_index,
      rationale: item.rationale.trim(), construct: typeof item.construct === "string" ? item.construct.trim().slice(0, 200) : input.domain,
      review_flags: Array.isArray(item.review_flags) ? item.review_flags.filter(flag => typeof flag === "string").slice(0, 10) : [],
      bank_status: "draft", psychometric_status: "unvalidated", generated_at: new Date().toISOString()
    };
  });
}

export function promptKey(prompt) {
  return String(prompt || "").trim().toLocaleLowerCase().replace(/\s+/g, " ");
}
