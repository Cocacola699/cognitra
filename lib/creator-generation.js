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
    const domainText = typeof item?.domain === "string" ? item.domain.trim().toLocaleLowerCase() : "";
    const canonicalDomain = DOMAINS.find(domain => domain.toLocaleLowerCase() === domainText);
    const ageText = typeof item?.age_band === "string" ? item.age_band.trim().replace(/[‐‑‒–—]/g, "-").replace(/\s+/g, " ").toLocaleLowerCase() : "";
    const canonicalAgeBand = AGE_BANDS.find(ageBand => ageBand.replace(/[‐‑‒–—]/g, "-").replace(/\s+/g, " ").toLocaleLowerCase() === ageText);
    const options = Array.isArray(item?.options) ? item.options.map(option => typeof option === "string" ? option.trim() : typeof option === "number" && Number.isFinite(option) ? String(option) : "") : [];
    const correctIndex = Number.isInteger(item?.correct_index) ? item.correct_index : /^[0-3]$/.test(String(item?.correct_index)) ? Number(item.correct_index) : -1;
    const difficulty = normalizeDifficulty(item?.difficulty);
    const issues = [];
    if (typeof item?.prompt !== "string" || item.prompt.trim().length < 8) issues.push("prompt");
    if (typeof item?.rationale !== "string" || !item.rationale.trim()) issues.push("explanation");
    if (input.domain && canonicalDomain && canonicalDomain !== input.domain) issues.push("domain");
    if (!input.domain && !canonicalDomain) issues.push("domain");
    if (canonicalAgeBand && canonicalAgeBand !== input.ageBand) issues.push("age band");
    if (item?.age_band && !canonicalAgeBand) issues.push("age band");
    if (options.length !== 4 || options.some(option => !option) || new Set(options.map(option => option.toLocaleLowerCase())).size !== 4) issues.push("options");
    if (correctIndex < 0 || correctIndex > 3) issues.push("answer key");
    if (!["easy", "medium", "hard"].includes(difficulty)) issues.push("difficulty");
    if (issues.length) throw new Error(`Generated question ${index + 1} has invalid ${issues.join(", ")}.`);
    const promptKey = item.prompt.trim().toLocaleLowerCase().replace(/\s+/g, " ");
    if (prompts.has(promptKey)) throw new Error("The generated set contains duplicate prompts.");
    prompts.add(promptKey);
    return {
      id: item.id || crypto.randomUUID(), domain: input.domain || canonicalDomain, age_band: input.ageBand,
      difficulty, prompt: item.prompt.trim(),
      stimulus: typeof item.stimulus === "string" ? item.stimulus.trim() : "",
      options, correct_index: correctIndex,
      rationale: item.rationale.trim(), construct: typeof item.construct === "string" ? item.construct.trim().slice(0, 200) : input.domain,
      review_flags: Array.isArray(item.review_flags) ? item.review_flags.filter(flag => typeof flag === "string").slice(0, 10) : [],
      bank_status: "draft", psychometric_status: "unvalidated", generated_at: new Date().toISOString()
    };
  });
}

export function promptKey(prompt) {
  return String(prompt || "").trim().toLocaleLowerCase().replace(/\s+/g, " ");
}
