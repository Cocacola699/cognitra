import { creatorTokenFromRequest, sealPrivatePayload, unsealPrivatePayload, verifyCreatorToken } from "../lib/security.js";
import { mutateGitHubJson, questionBankPath, readGitHubJson } from "../lib/github-bank.js";
import { generationConfig, GENERATION_PROMPT_VERSION, promptKey, validateGeneratedItems, validateGenerationInput } from "../lib/creator-generation.js";

const warning = "Generated questions are unvalidated drafts. Human content review does not establish psychometric validity.";
const cacheDirectory = process.env.GITHUB_QUESTION_SET_PATH || "data/question-sets";

function cachePath(hash) { return `${cacheDirectory}/${hash}.json`; }

function validCache(document, configHash, config, count) {
  if (document.items.length === 0) return false;
  if (document.schema_version !== 2 || document.config_hash !== configHash ||
      JSON.stringify(document.config) !== JSON.stringify(config) || document.prompt_version !== GENERATION_PROMPT_VERSION ||
      document.model !== config.model || document.items.length !== count) {
    throw new Error("The saved question set is corrupt or does not match this request. It was not reused.");
  }
  if (document.items.some(item => Object.hasOwn(item, "correct_index") || Object.hasOwn(item, "rationale"))) {
    throw new Error("The saved question set contains unprotected answers and cannot be reused.");
  }
  const answers = unsealPrivatePayload(document.answer_key_ciphertext);
  if (!Array.isArray(answers) || answers.length !== count) throw new Error("The saved question set answer key is invalid.");
  const answerById = new Map(answers.map(answer => [answer.id, answer]));
  const items = document.items.map(item => {
    const answer = answerById.get(item.id);
    if (!answer) throw new Error("The saved question set answer key is incomplete.");
    return { ...item, correct_index: answer.correct_index, rationale: answer.rationale };
  });
  validateGeneratedItems(items, { domain: config.domain, ageBand: config.ageBand, count });
  return items;
}
export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store, max-age=0");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
  if (!verifyCreatorToken(creatorTokenFromRequest(req))) return res.status(401).json({ error: "Creator session invalid or expired." });
  if (!process.env.GROQ_API_KEY || !process.env.GROQ_MODEL) return res.status(503).json({ error: "Groq is not configured." });

  let input;
  try { input = validateGenerationInput(req.body); }
  catch (error) { return res.status(400).json({ error: error.message }); }

  const { config: baseConfig, configHash } = generationConfig(input, process.env.GROQ_MODEL);
  const config = { ...baseConfig };
  let items;
  let cacheHit = false;
  let persistenceDetails = { savedCount: 0, duplicateCount: 0 };
  try {
    const cached = await readGitHubJson(cachePath(configHash));
    if (cached.document.items.length) {
      items = validCache(cached.document, configHash, config, input.count);
      cacheHit = true;
    }

    if (!cacheHit) {
      const system = `You are Cognitra's item-writing assistant. Write original, culturally fair cognitive practice question drafts. Return JSON with an items array. Every item must have prompt, exactly four distinct options, correct_index (integer 0–3), rationale, construct, and difficulty (easy, medium, hard). Do not claim validation or norming. Never copy proprietary test items.`;
      const user = `Generate exactly ${input.count} items for domain ${input.domain}, age band ${input.ageBand}, with difficulty selection ${input.difficulty}. Creator instructions: ${input.instructions || "None"}. Return JSON only.`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 25000);
      let response;
      try {
        response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
          method: "POST", signal: controller.signal,
          headers: { Authorization: `Bearer ${process.env.GROQ_API_KEY}`, "Content-Type": "application/json" },
          body: JSON.stringify({ model: process.env.GROQ_MODEL, temperature: 0.6, max_tokens: 7000, response_format: { type: "json_object" }, messages: [{ role: "system", content: system }, { role: "user", content: user }] })
        });
      } finally { clearTimeout(timer); }
      if (!response.ok) return res.status(502).json({ error: "The question-generation service returned an error." });
      const data = await response.json();
      const result = JSON.parse(data.choices?.[0]?.message?.content || "{}");
      items = validateGeneratedItems(result.items, input);
      const answerKey = sealPrivatePayload(items.map(({ id, correct_index, rationale }) => ({ id, correct_index, rationale })));
      const cacheDocument = { schema_version: 2, config_hash: configHash, config, prompt_version: GENERATION_PROMPT_VERSION, model: process.env.GROQ_MODEL, created_at: new Date().toISOString(), answer_key_ciphertext: answerKey, items: items.map(({ correct_index, rationale, ...item }) => item) };
      await mutateGitHubJson(cachePath(configHash), () => cacheDocument, "Cache Cognitra creator question set");
    }

    const bankResult = await mutateGitHubJson(questionBankPath(), bank => {
      const existing = new Set(bank.items.map(item => item.id));
      const prompts = new Set(bank.items.map(item => promptKey(item.prompt)));
      let duplicateCount = 0;
      const additions = [];
      for (const item of items) {
        const key = promptKey(item.prompt);
        if (existing.has(item.id) || prompts.has(key)) { duplicateCount++; continue; }
        existing.add(item.id); prompts.add(key); additions.push(item);
      }
      bank.items.push(...additions);
      persistenceDetails = { savedCount: additions.length, duplicateCount };
      return additions.length ? bank : null;
    }, "Save generated Cognitra draft questions");

    return res.status(200).json({ status: "draft_for_review", cache: cacheHit ? "hit" : "miss", saved_count: persistenceDetails.savedCount, duplicate_count: persistenceDetails.duplicateCount, total_count: bankResult.document.items.length, items, warning });
  } catch (error) {
    return res.status(error.statusCode || 502).json({ error: error.name === "AbortError" ? "Question generation timed out. Please retry." : error.statusCode === 503 ? error.message : "Could not validate or save the generated question set. No success was reported." });
  }
}
