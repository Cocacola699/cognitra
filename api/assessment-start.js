import crypto from "node:crypto";
import { AGE_BANDS, DOMAINS, bandForAge, normalizeDifficulty, isEligiblePracticeItem, selectBalancedItems, shuffleOptionsKeepingKey } from "../lib/assessment-engine.js";
import { mutateGitHubJson, readGitHubJson, questionBankPath } from "../lib/github-bank.js";
import { sealSession } from "../lib/security.js";
import { buildPracticeCacheDocument, PRACTICE_CACHE_TTL_MS, PRACTICE_DIFFICULTY, practiceCacheConfig, validatePracticeCache } from "../lib/practice-cache.js";
import { validateGeneratedItems } from "../lib/creator-generation.js";
import assessmentForms from "../data/assessment-forms.json" with { type: "json" };
import iqNorms from "../data/iq-norms.json" with { type: "json" };
import { fingerprintStandardizedItem, validateNormSetForForm } from "../lib/iq-scoring.js";
import { registerAssessmentSession } from "../lib/session-registry.js";
import { EXPERIMENTAL_DOMAINS, EXPERIMENTAL_ITEM_COUNT } from "../lib/experimental-iq.js";


function secureShuffle(items) {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

function selectExperimentalIQItems(items) {
  const quotas = { easy: 2, medium: 4, hard: 2 };
  const eligible = items.filter(q => isEligiblePracticeItem(q, q.age_band, ""));
  const pilotItems = eligible.filter(q => q.irt_calibration?.status === "pilot_estimated");
  const provisionalItems = eligible.filter(q => !q.irt_calibration);

  const canFill = pool => EXPERIMENTAL_DOMAINS.every(domain => {
    const domainItems = pool.filter(q => q.domain === domain);
    return Object.entries(quotas).every(([difficulty, needed]) =>
      domainItems.filter(q => normalizeDifficulty(q.difficulty) === difficulty).length >= needed
    );
  });

  // Never mix pilot-estimated parameters and editorial placeholders in one form.
  const usingPilotParameters = canFill(pilotItems);
  const selectedPool = usingPilotParameters ? pilotItems : provisionalItems;
  const parameterSource = usingPilotParameters ? "pilot-estimated 2PL parameters" : "provisional editorial difficulty mapping";
  const available = Object.fromEntries(EXPERIMENTAL_DOMAINS.map(domain => {
    const domainItems = selectedPool.filter(q => q.domain === domain);
    return [domain, {
      easy: domainItems.filter(q => normalizeDifficulty(q.difficulty) === "easy").length,
      medium: domainItems.filter(q => normalizeDifficulty(q.difficulty) === "medium").length,
      hard: domainItems.filter(q => normalizeDifficulty(q.difficulty) === "hard").length
    }];
  }));
  const selected = [];
  for (const domain of EXPERIMENTAL_DOMAINS) {
    const domainItems = selectedPool.filter(q => q.domain === domain);
    for (const [difficulty, needed] of Object.entries(quotas)) {
      const bucket = secureShuffle(domainItems.filter(q => normalizeDifficulty(q.difficulty) === difficulty));
      if (bucket.length < needed) {
        const inventory = EXPERIMENTAL_DOMAINS.map(name => {
          const counts = available[name];
          return `${name}: ${counts.easy} easy, ${counts.medium} medium, ${counts.hard} hard`;
        }).join("; ");
        const error = new Error(`The 40-question experimental form is not available yet. It requires 2 easy, 4 medium and 2 hard questions in each domain. Available in the ${parameterSource} pool: ${inventory}. Add and review more questions, or choose practice mode.`);
        error.statusCode = 409;
        throw error;
      }
      selected.push(...bucket.slice(0, needed));
    }
  }
  if (selected.length !== EXPERIMENTAL_ITEM_COUNT || new Set(selected.map(q => q.id)).size !== EXPERIMENTAL_ITEM_COUNT) {
    const error = new Error("The experimental IQ form could not assemble 40 unique questions across all five domains.");
    error.statusCode = 409;
    throw error;
  }
  return secureShuffle(selected).map(q => shuffleOptionsKeepingKey(q));
}

function eligibleStandardizedItem(q, ageBand, formId) {
  return Boolean(
    q && q.bank_status === "approved_practice" && q.psychometric_status === "calibrated" &&
    q.calibration?.status === "validated" && Array.isArray(q.calibration?.form_ids) && q.calibration.form_ids.includes(formId) &&
    q.content_review?.human_reviewed === true && q.age_band === ageBand &&
    typeof q.id === "string" && q.id.length > 0 && typeof q.prompt === "string" && q.prompt.trim().length >= 8 &&
    Array.isArray(q.options) && q.options.length === 4 && q.options.every(x => typeof x === "string" && x.trim().length > 0) &&
    new Set(q.options.map(x => x.trim().toLowerCase())).size === 4 && Number.isInteger(q.correct_index) &&
    q.correct_index >= 0 && q.correct_index < 4 && DOMAINS.includes(q.domain)
  );
}

async function practiceSetForConfig({ age, ageBand, domain, count, bankItems }) {
  const model = process.env.GROQ_MODEL || "unconfigured";
  const cacheKey = practiceCacheConfig({ age, ageBand, domain, count, model });
  const cachePath = `data/question-sets/${cacheKey.hash}.json`;
  const now = Date.now();
  const cached = await readGitHubJson(cachePath);
  if (cached.document.items.length) {
    const cache = validatePracticeCache(cached.document, cacheKey, now);
    if (cache && !cache.expired) {
      return { items: cache.items, cache: { status: "hit", expiresAt: cache.expiresAt, source: cached.document.source || "ai_generated" } };
    }
  }

  let items;
  let source;
  const eligible = bankItems.filter(q => isEligiblePracticeItem(q, ageBand, domain));
  if (eligible.length >= count) {
    items = selectBalancedItems(eligible, count, domain);
    source = "reviewed_bank";
  } else {
    if (!process.env.GROQ_API_KEY || !process.env.GROQ_MODEL) {
      const error = new Error("Practice questions are temporarily unavailable. Please contact Cognitra support.");
      error.statusCode = 503;
      throw error;
    }
    const domainPrompt = domain || `All five domains (${DOMAINS.join(", ")}), distributed as evenly as possible`;
    const validationInput = { domain, ageBand, count };
    let lastValidationError;
    let partialItems = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      const requestedCount = partialItems ? count - partialItems.length : count;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 25000);
      let response;
      try {
        response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
          method: "POST", signal: controller.signal,
          headers: { Authorization: `Bearer ${process.env.GROQ_API_KEY}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            model: process.env.GROQ_MODEL, temperature: attempt ? 0.2 : 0.5, max_tokens: 7000,
            response_format: { type: "json_object" },
            messages: [
              { role: "system", content: `Create original, age-appropriate cognitive practice questions for Cognitra. These are unvalidated educational practice only, never IQ or diagnostic items. Return exactly the requested number as JSON {"items":[]}. Each item must have domain (one exact string: ${DOMAINS.join(" | ")}), prompt (string), options (exactly four distinct short strings), correct_index (JSON integer 0, 1, 2, or 3), rationale (one concise sentence), construct (short string), difficulty (easy, medium, or hard), and age_band (exactly ${JSON.stringify(ageBand)}). Never omit domain or age_band. No combined domain labels. Keep prompts, options and rationales concise so every requested item fits. Spread domains and difficulty evenly. Avoid culturally specific knowledge unless Knowledge is selected. Never copy proprietary items. JSON only.` },
              { role: "user", content: `${partialItems ? `The previous response contained ${partialItems.length} usable slots out of ${count}; now generate only the remaining ${requestedCount} additional questions. ` : `Generate exactly ${requestedCount} items. `}Age ${age}, age band ${JSON.stringify(ageBand)}, domain selection: ${domainPrompt}. Difficulty: ${PRACTICE_DIFFICULTY}.${attempt && lastValidationError ? ` Previous validation issue: ${lastValidationError.message}. Correct it.` : ""}` }
            ]
          })
        });
      } finally { clearTimeout(timer); }
      if (!response.ok) {
        const error = new Error("Practice question generation is temporarily unavailable. Please try again later.");
        error.statusCode = 503;
        throw error;
      }
      const data = await response.json();
      let result;
      try { result = JSON.parse(data.choices?.[0]?.message?.content || "{}"); }
      catch { lastValidationError = new Error("the response was not valid JSON"); continue; }
      if (!partialItems && Array.isArray(result.items) && result.items.length > 0 && result.items.length < count) {
        partialItems = result.items;
        lastValidationError = new Error(`only ${partialItems.length} of ${count} questions were returned`);
        continue;
      }
      try {
        if (partialItems) {
          const additional = validateGeneratedItems(result.items, { ...validationInput, count: requestedCount });
          items = validateGeneratedItems([...partialItems, ...additional], validationInput);
        } else {
          items = validateGeneratedItems(result.items, validationInput);
        }
        lastValidationError = null;
        break;
      } catch (error) { lastValidationError = error; }
    }
    if (!items) throw new Error(`Practice questions could not be validated after one retry (${lastValidationError?.message || "invalid response"}). Please try again.`);
    source = "ai_generated";
  }

  const expiresAt = now + PRACTICE_CACHE_TTL_MS;
  const encryptedAnswers = sealSession({ v: 3, exp: expiresAt, questions: items.map(({ id, correct_index, rationale }) => ({ id, correct_index, rationale })) });
  const cacheDocument = { ...buildPracticeCacheDocument({ config: cacheKey.config, hash: cacheKey.hash, items, now, encryptedAnswers }), source };
  await mutateGitHubJson(cachePath, () => cacheDocument, "Cache shared Cognitra practice question set");
  return { items, cache: { status: "miss", expiresAt: cacheDocument.expires_at, source } };
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store, max-age=0");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
  if (!process.env.CREATOR_SESSION_SECRET || process.env.CREATOR_SESSION_SECRET.length < 32) {
    return res.status(503).json({ error: "Assessment sessions are temporarily unavailable. Please contact Cognitra support." });
  }
  try {
    const { age, ageMonths, ageBand, domain = "", count = 10, mode = "practice" } = req.body || {};
    const years = Number(age);
    const completedMonths = Number.isInteger(Number(ageMonths)) ? Number(ageMonths) : 0;
    const exactAgeMonths = years * 12 + completedMonths;
    const requestedCount = Number(count);
    if (!Number.isInteger(years) || years < 3 || years > 120 || completedMonths < 0 || completedMonths > 11 ||
        !AGE_BANDS.includes(ageBand) || bandForAge(years) !== ageBand) {
      return res.status(400).json({ error: "Enter a valid age and select its matching age band." });
    }
    if (domain && !DOMAINS.includes(domain)) return res.status(400).json({ error: "Unsupported cognitive domain." });
    if (!["practice", "standardized", "experimental_iq"].includes(mode)) return res.status(400).json({ error: "Unsupported assessment mode." });

    const { document } = await readGitHubJson(questionBankPath());
    let chosen = [];
    let form = null;
    let normSetId = null;
    let questionSetCache = null;

    if (mode === "experimental_iq") {
      if (domain) return res.status(400).json({ error: "Experimental IQ mode must include all five cognitive domains; a single-domain filter is not allowed." });
      if (requestedCount && requestedCount !== EXPERIMENTAL_ITEM_COUNT) return res.status(400).json({ error: `Experimental IQ mode uses a fixed ${EXPERIMENTAL_ITEM_COUNT}-question form for consistent coverage.` });
      const eligible = document.items.filter(q => q.age_band === ageBand && isEligiblePracticeItem(q, ageBand, ""));
      try {
        chosen = selectExperimentalIQItems(eligible);
      } catch (selectionError) {
        return res.status(selectionError.statusCode || 409).json({ error: selectionError.message });
      }
    } else if (mode === "standardized") {
      form = (assessmentForms.forms || []).find(item => item.status === "published" && exactAgeMonths >= item.age_months_min && exactAgeMonths <= item.age_months_max) || null;
      if (!form) return res.status(409).json({ error: "The Cognitra IQ mechanism is installed, but there is no professionally validated, published form for this age yet. Standardized scoring is locked until a fixed form and its age norms are approved." });
      normSetId = form.norm_set_id;
      const questionIds = form.item_ids;
      if (!Array.isArray(questionIds) || questionIds.length < 10 || questionIds.length > 100 || new Set(questionIds).size !== questionIds.length) {
        return res.status(409).json({ error: "The published form has an invalid or duplicate item list." });
      }
      const bankById = new Map(document.items.map(item => [item.id, item]));
      chosen = questionIds.map(id => bankById.get(id));
      const questionVersions = chosen.map(q => Number(q?.item_version) || 1);
      const questionFingerprints = chosen.map(q => q ? fingerprintStandardizedItem(q) : "");
      const readiness = validateNormSetForForm({ form, normSetId, ageMonths: exactAgeMonths, questionIds, questionVersions, questionFingerprints }, iqNorms);
      if (!readiness.ok) return res.status(409).json({ error: `The standardized form is not ready: ${readiness.reason}` });
      if (chosen.some(q => !eligibleStandardizedItem(q, ageBand, form.id))) {
        return res.status(409).json({ error: "One or more frozen form items are missing, changed, or not individually calibrated for this standardized form." });
      }
      chosen = chosen.map((q, index) => ({ ...q, itemFingerprint: questionFingerprints[index] }));
      if (domain) return res.status(400).json({ error: "A standardized form cannot be filtered to a single domain; its approved blueprint must be administered intact." });
    } else {
      if (![5, 10, 15, 20].includes(requestedCount)) return res.status(400).json({ error: "Choose 5, 10, 15 or 20 questions." });
      const practice = await practiceSetForConfig({ age: years, ageBand, domain, count: requestedCount, bankItems: document.items });
      questionSetCache = practice.cache;
      chosen = secureShuffle(practice.items).map(q => shuffleOptionsKeepingKey(q));
      if (chosen.length !== requestedCount) throw new Error("The practice blueprint could not fill the requested number of questions.");
    }

    const sessionId = crypto.randomUUID();
    const issuedAt = Date.now();
    const sessionPayload = {
      v: 3,
      sessionId,
      issuedAt,
      exp: issuedAt + 60 * 60 * 1000,
      mode,
      iqEstimatorVersion: mode === "experimental_iq" ? "cognitra-3pl-eap-prototype-v1" : null,
      ageBand,
      ageMonths: exactAgeMonths,
      requestedDomain: domain || "All domains",
      formId: form?.id || null,
      formVersion: form?.version || null,
      administrationVersion: form?.administration_version || null,
      normSetId,
      questionSetCache,
      itemIds: chosen.map(q => q.id),
      bankUpdatedAt: document.updated_at || null,
      questions: chosen.map(q => ({
        id: q.id,
        itemVersion: Number(q.item_version) || 1,
        domain: q.domain,
        difficulty: q.difficulty || "unrated",
        construct: q.construct || q.domain,
        prompt: q.prompt,
        stimulus: q.stimulus || "",
        options: q.options,
        correct_index: q.correct_index,
        rationale: q.rationale || "",
        itemFingerprint: q.itemFingerprint || null,
        irt_calibration: q.irt_calibration || null
      }))
    };

    if (mode === "standardized") {
      await registerAssessmentSession({ sessionId, formId: form.id, formVersion: form.version, expiresAt: sessionPayload.exp });
    }
    const safeQuestions = sessionPayload.questions.map(({ correct_index, rationale, itemFingerprint, irt_calibration, ...q }) => q);
    return res.status(200).json({
      sessionId,
      sessionToken: sealSession(sessionPayload),
      mode,
      iqEstimatorVersion: mode === "experimental_iq" ? "cognitra-3pl-eap-prototype-v1" : null,
      ageBand,
      count: chosen.length,
      questionSetCache,
      form: form ? { id: form.id, version: form.version, title: form.title || form.id } : null,
      questions: safeQuestions,
      blueprint: {
        requestedDomain: mode === "standardized" ? "Published full form" : mode === "experimental_iq" ? "All five domains · 40-item experimental form" : domain || "All domains",
        domainCounts: chosen.reduce((acc, q) => { acc[q.domain] = (acc[q.domain] || 0) + 1; return acc; }, {}),
        difficultyCounts: chosen.reduce((acc, q) => { const key = String(q.difficulty || "unrated").toLowerCase(); acc[key] = (acc[key] || 0) + 1; return acc; }, {})
      },
      notice: mode === "standardized"
        ? "Published fixed form. Follow the approved administration instructions and norm population restrictions."
        : mode === "experimental_iq"
          ? "40-item experimental IQ-style prototype. The number is based on provisional item parameters and a conventional prior, not empirical age norms. It is not a genuine or validated IQ score."
          : "Practice questions are unvalidated and may be shared for up to one week with users who choose the same configuration. Raw performance only; no IQ score or percentile is calculated."
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({ error: error.message || "Could not start the assessment." });
  }
}
