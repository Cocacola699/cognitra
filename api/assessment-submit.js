import { unsealSession } from "../lib/security.js";
import assessmentForms from "../data/assessment-forms.json" with { type: "json" };
import iqNorms from "../data/iq-norms.json" with { type: "json" };
import { calculateNormReferencedIQ } from "../lib/iq-scoring.js";
import { consumeAssessmentSession } from "../lib/session-registry.js";
import { estimateExperimentalIQ } from "../lib/experimental-iq.js";
import { formatAIFeedback } from "../lib/feedback-format.js";

function formatDuration(ms) {
  const seconds = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  return minutes ? `${minutes}m ${seconds % 60}s` : `${seconds}s`;
}

function finiteClamped(value, min, max, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
}

function fallbackFeedback() {
  return "This report describes only your answers on this particular practice set. Review the worked explanations and practise the question types you found difficult. A short, unvalidated practice set cannot establish general cognitive ability, IQ, or a population ranking.";
}

async function createAIFeedback(summary) {
  if (!process.env.GROQ_API_KEY || !process.env.GROQ_MODEL) return fallbackFeedback();
  try {
    const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env.GROQ_API_KEY}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model: process.env.GROQ_MODEL,
        temperature: 0.2,
        max_tokens: 450,
        messages: [
          {
            role: "system",
            content: "Write cautious educational feedback about one short, unvalidated practice quiz. Use only the supplied raw counts and domain results. Do not estimate IQ, intelligence, giftedness, percentile, population rank, diagnosis, cognitive trait, or ability level. Do not infer that a domain strength or weakness is stable from a few questions. Explain that domain counts may be small. Give up to three practical study suggestions. Do not treat response time as processing speed or ability. Never claim the quiz is reliable, valid, normed, clinical, or official. Keep the tone clear, kind, specific, and concise. Use plain text only: no Markdown, asterisks, heading markers, numbered lists or hyphen bullets. Use short labeled lines and bullets with the • character."
          },
          { role: "user", content: JSON.stringify(summary) }
        ]
      })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) return fallbackFeedback();
    return formatAIFeedback(data.choices?.[0]?.message?.content) || fallbackFeedback();
  } catch {
    return fallbackFeedback();
  }
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store, max-age=0");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
  try {
    const { sessionToken, answers, timings = {}, totalTimeMs = 0, timingMeta = {} } = req.body || {};
    if (typeof sessionToken !== "string" || !answers || typeof answers !== "object" || Array.isArray(answers)) {
      return res.status(400).json({ error: "A valid assessment session and answer map are required." });
    }

    const session = unsealSession(sessionToken);
    const questions = session.questions;
    if (!Array.isArray(questions) || !questions.length || questions.length > (["standardized", "experimental_iq"].includes(session.mode) ? 100 : 20)) return res.status(400).json({ error: "Invalid assessment session contents." });
    const allowedIds = new Set(questions.map(q => q.id));
    for (const key of Object.keys(answers)) {
      if (!allowedIds.has(key)) return res.status(400).json({ error: "The submission contains an unknown question ID." });
    }

    if (["standardized", "experimental_iq"].includes(session.mode) && Object.keys(answers).length !== questions.length) {
      return res.status(400).json({ error: "This assessment mode requires one response for every item." });
    }
    if (session.mode === "experimental_iq" && (questions.length !== 40 || session.iqEstimatorVersion !== "cognitra-3pl-eap-prototype-v1")) {
      return res.status(400).json({ error: "The experimental IQ session version or item count is invalid." });
    }

    let correct = 0;
    let answered = 0;
    const domainCounts = {};
    const timing = [];
    const review = questions.map(q => {
      const selected = Object.prototype.hasOwnProperty.call(answers, q.id) ? answers[q.id] : null;
      if (selected !== null && (!Number.isInteger(selected) || selected < 0 || selected >= q.options.length)) {
        throw new Error("An answer contains an invalid option index.");
      }
      const isCorrect = selected !== null && selected === q.correct_index;
      if (selected !== null) answered++;
      if (isCorrect) correct++;
      const domain = q.domain || "Other";
      if (!domainCounts[domain]) domainCounts[domain] = { correct: 0, total: 0 };
      domainCounts[domain].total++;
      if (isCorrect) domainCounts[domain].correct++;

      const raw = timings && typeof timings === "object" ? timings[q.id] : null;
      const timeMs = finiteClamped(raw?.time_ms, 0, 30 * 60 * 1000, 0);
      const visits = Math.round(finiteClamped(raw?.visits, 0, 100, 0));
      timing.push({ questionId: q.id, domain, timeMs, visits, isCorrect });
      return {
        questionId: q.id,
        prompt: q.prompt,
        domain,
        difficulty: q.difficulty || "unrated",
        selected_text: selected === null ? null : q.options[selected],
        correct_text: q.options[q.correct_index],
        is_correct: isCorrect,
        rationale: q.rationale || "",
        time_ms: timeMs
      };
    });

    const total = questions.length;
    const safeTotalTime = finiteClamped(totalTimeMs, 0, 4 * 60 * 60 * 1000, 0);
    const sumQuestionTime = timing.reduce((sum, item) => sum + item.timeMs, 0);
    const timingDifference = Math.abs(sumQuestionTime - safeTotalTime);
    const timingConsistent = sumQuestionTime === 0
      ? safeTotalTime === 0
      : timingDifference <= Math.max(2500, safeTotalTime * 0.15);
    const visibleChangeCount = Math.round(finiteClamped(timingMeta.visibilityChanges, 0, 10000, 0));
    const timingQuality = timingConsistent && sumQuestionTime > 0 ? "internally_consistent_client_recording" : "incomplete_or_inconsistent_client_recording";
    const averageQuestionTimeMs = timing.filter(x => x.timeMs > 0).length
      ? Math.round(sumQuestionTime / timing.filter(x => x.timeMs > 0).length)
      : 0;

    const domains = Object.fromEntries(Object.entries(domainCounts).map(([name, value]) => [name, {
      correct: value.correct,
      total: value.total,
      accuracy: Math.round((value.correct / value.total) * 100),
      caution: value.total < 3 ? "Very small question count; descriptive only." : "Descriptive performance on this practice set only."
    }]));

    const iq = session.mode === "standardized"
      ? calculateNormReferencedIQ({
          rawScore: correct,
          ageMonths: session.ageMonths,
          formId: session.formId,
          formVersion: session.formVersion,
          normSetId: session.normSetId,
          questionIds: questions.map(q => q.id),
          questionVersions: questions.map(q => q.itemVersion),
          questionFingerprints: questions.map(q => q.itemFingerprint)
        }, { assessmentForms, iqNorms })
      : session.mode === "experimental_iq"
        ? estimateExperimentalIQ({ questions, answers, confidenceLevel: 0.95 })
        : { status: "not_available", score: null, reason: "This was a practice session, not an experimental IQ form or a published standardized form." };

    if (session.mode === "experimental_iq" && iq.status === "experimental") {
      iq.ageBand = session.ageBand;
      iq.ageMonths = session.ageMonths;
    }

    const aiFeedback = session.mode === "standardized"
      ? "AI did not generate, adjust, or interpret this norm-referenced score. The score conversion is based on the published form and norm table shown above. Consult the associated technical manual and a qualified professional for interpretation."
      : await createAIFeedback({
          rawScore: `${correct}/${total}`,
          answered,
          unanswered: total - answered,
          accuracy: Math.round((correct / total) * 100),
          domains,
          timing: "Client-recorded activity time; not a validated measure of processing speed and not used in scoring."
        });

    if (session.mode === "standardized") {
      if (iq.status !== "scored") return res.status(409).json({ error: `Norm-referenced scoring was blocked: ${iq.reason || "the score prerequisites were not met"}` });
      await consumeAssessmentSession({ sessionId: session.sessionId, formId: session.formId, formVersion: session.formVersion });
    }

    return res.status(200).json({
      sessionId: session.sessionId,
      mode: session.mode || "practice",
      score: { correct, total, answered, unanswered: total - answered, accuracy: Math.round((correct / total) * 100) },
      correct,
      total,
      answered,
      accuracy: Math.round((correct / total) * 100),
      domains,
      review: ["standardized", "experimental_iq"].includes(session.mode) ? [] : review,
      itemReviewAvailable: !["standardized", "experimental_iq"].includes(session.mode),
      timing,
      totalTimeMs: safeTotalTime,
      timeTakenLabel: formatDuration(safeTotalTime),
      averageQuestionTimeMs,
      timingQuality,
      timingMeta: { visibilityChanges: visibleChangeCount, source: "browser performance clock; self-reported by client" },
      aiFeedback,
      iq,
      interpretation: iq.status === "scored"
        ? "A norm-referenced score was produced using the specified published form and age-matched norm set. See the form and norm details, confidence interval, and technical manual before interpreting it."
        : iq.status === "experimental"
          ? "An experimental IQ-style estimate was calculated using an unvalidated 3PL-EAP prototype, provisional item parameters and an imposed prior. It is not age-normed, not clinically validated, and not a genuine IQ score. The model range is conditional on assumptions, not an empirical confidence interval."
          : "Raw performance on an unvalidated practice set only. No IQ score, percentile, population comparison, diagnosis, or validated cognitive ability estimate is produced.",
      validity: iq.status === "scored"
        ? { status: "norm_referenced_form_score", scoreType: "professionally_approved_norm_conversion", normReferenced: true, psychometricallyCalibrated: true }
        : iq.status === "experimental"
          ? { status: "experimental_unvalidated_iq_style_estimate", scoreType: "provisional_3pl_eap_model", normReferenced: false, psychometricallyCalibrated: false, clinicalUse: false, highStakesUse: false }
          : { status: "unvalidated_practice", scoreType: "raw_correct_count_and_within_set_accuracy", normReferenced: false, psychometricallyCalibrated: false }
    });
  } catch (error) {
    return res.status(400).json({ error: error.message || "Could not score assessment." });
  }
}
