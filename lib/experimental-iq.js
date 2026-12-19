import crypto from "node:crypto";

/**
 * Cognitra Experimental IQ-style estimator.
 *
 * This is a research prototype, NOT a norm-referenced IQ test.
 * The item difficulty mappings below are editorial placeholders, not calibrated
 * IRT parameters. The N(0,1) prior is a conventional scale anchor, not an
 * Indian population norm. The resulting number must always be labelled
 * experimental and must never be used for diagnosis, eligibility, or official
 * decisions.
 */

export const EXPERIMENTAL_MODEL_VERSION = "cognitra-3pl-eap-prototype-v1";
export const EXPERIMENTAL_ITEM_COUNT = 40;
export const EXPERIMENTAL_DOMAINS = [
  "Fluid reasoning",
  "Knowledge",
  "Quantitative reasoning",
  "Visual-spatial processing",
  "Working memory"
];

// These are starting assumptions for prototyping only. They are NOT calibrated.
const PROVISIONAL_DIFFICULTY = Object.freeze({
  easy: -1.0,
  medium: 0.0,
  hard: 1.0
});
const PROVISIONAL_DISCRIMINATION = 0.8;
const FOUR_OPTION_GUESSING = 0.25;
const PRIOR_MEAN = 0;
const PRIOR_SD = 1;
const THETA_MIN = -4;
const THETA_MAX = 4;
const THETA_STEP = 0.01;
const SCALE_MEAN = 100;
const SCALE_SD = 15;

function logistic(value) {
  if (value >= 0) {
    const exp = Math.exp(-value);
    return 1 / (1 + exp);
  }
  const exp = Math.exp(value);
  return exp / (1 + exp);
}

function normalLogDensity(x, mean = PRIOR_MEAN, sd = PRIOR_SD) {
  const z = (x - mean) / sd;
  return -0.5 * z * z - Math.log(sd) - 0.5 * Math.log(2 * Math.PI);
}

function logSumExp(values) {
  const max = Math.max(...values);
  if (!Number.isFinite(max)) return max;
  return max + Math.log(values.reduce((sum, value) => sum + Math.exp(value - max), 0));
}

function quantileFromGrid(grid, weights, probability) {
  let cumulative = 0;
  for (let i = 0; i < grid.length; i++) {
    cumulative += weights[i];
    if (cumulative >= probability) return grid[i];
  }
  return grid[grid.length - 1];
}

function itemParameters(question) {
  const pilot = question.irt_calibration;
  if (pilot && pilot.status === "pilot_estimated") {
    if (pilot.model !== "2pl-mml-v1" || !Number.isFinite(pilot.a) || !Number.isFinite(pilot.b) ||
        pilot.a < 0.2 || pilot.a > 3 || pilot.b < -4 || pilot.b > 4 ||
        !Number.isInteger(pilot.sample_size) || pilot.sample_size < 100 ||
        !String(pilot.study_reference || "").trim()) {
      throw new Error(`Question ${question.id} has incomplete or invalid pilot IRT parameters.`);
    }
    if (!Array.isArray(question.options) || question.options.length !== 4) {
      throw new Error(`Question ${question.id} must have exactly four options for this prototype form.`);
    }
    return { a: pilot.a, b: pilot.b, c: 0, source: "pilot_mml_2pl_estimate" };
  }

  const difficulty = String(question.difficulty || "").toLowerCase();
  const b = PROVISIONAL_DIFFICULTY[difficulty];
  if (!Number.isFinite(b)) {
    throw new Error(`Question ${question.id || "(unknown)"} has no supported editorial difficulty label.`);
  }
  const optionCount = Array.isArray(question.options) ? question.options.length : 0;
  if (optionCount !== 4) {
    throw new Error(`Question ${question.id || "(unknown)"} must have exactly four options for the current prototype model.`);
  }
  return {
    a: PROVISIONAL_DISCRIMINATION,
    b,
    c: FOUR_OPTION_GUESSING,
    source: "provisional_editorial_difficulty_mapping"
  };
}

function pCorrect(theta, params) {
  return params.c + (1 - params.c) * logistic(params.a * (theta - params.b));
}

/**
 * Estimate theta with expected-a-posteriori (EAP) quadrature under a 3PL model.
 * The returned posterior interval is conditional on provisional assumptions;
 * it is NOT an empirical standard error or calibrated confidence interval.
 */
export function estimateExperimentalIQ({ questions, answers, confidenceLevel = 0.95 }) {
  if (!Array.isArray(questions) || questions.length !== EXPERIMENTAL_ITEM_COUNT) {
    throw new Error(`Experimental IQ mode requires exactly ${EXPERIMENTAL_ITEM_COUNT} questions.`);
  }
  if (!answers || typeof answers !== "object" || Array.isArray(answers)) {
    throw new Error("A complete answer map is required.");
  }
  if (![0.90, 0.95].includes(confidenceLevel)) {
    throw new Error("Only 90% and 95% model intervals are supported.");
  }

  const seenIds = new Set();
  const responseData = questions.map(question => {
    if (!question || typeof question.id !== "string" || !question.id || seenIds.has(question.id)) {
      throw new Error("The experimental form contains a missing or duplicate item ID.");
    }
    seenIds.add(question.id);
    const selected = answers[question.id];
    if (!Number.isInteger(selected) || selected < 0 || selected >= question.options.length) {
      throw new Error("Experimental IQ mode requires one valid response to every question.");
    }
    const parameters = itemParameters(question);
    return {
      id: question.id,
      correct: selected === question.correct_index,
      parameters
    };
  });
  const parameterSources = new Set(responseData.map(item => item.parameters.source));
  if (parameterSources.size !== 1) {
    throw new Error("The experimental form mixes provisional and pilot-estimated item parameters. All 40 items must use one parameter source.");
  }

  const grid = [];
  for (let theta = THETA_MIN; theta <= THETA_MAX + 1e-9; theta += THETA_STEP) {
    grid.push(Number(theta.toFixed(2)));
  }

  const logPosterior = grid.map(theta => {
    let value = normalLogDensity(theta);
    for (const response of responseData) {
      const p = Math.min(1 - 1e-12, Math.max(1e-12, pCorrect(theta, response.parameters)));
      value += response.correct ? Math.log(p) : Math.log1p(-p);
    }
    return value;
  });

  const normalizer = logSumExp(logPosterior);
  const weights = logPosterior.map(value => Math.exp(value - normalizer));
  const totalWeight = weights.reduce((sum, value) => sum + value, 0);
  const normalized = weights.map(value => value / totalWeight);

  const thetaMean = grid.reduce((sum, theta, index) => sum + theta * normalized[index], 0);
  const thetaVariance = grid.reduce((sum, theta, index) => sum + ((theta - thetaMean) ** 2) * normalized[index], 0);
  const thetaSd = Math.sqrt(thetaVariance);
  const tail = (1 - confidenceLevel) / 2;
  const lowerTheta = quantileFromGrid(grid, normalized, tail);
  const upperTheta = quantileFromGrid(grid, normalized, 1 - tail);

  const correct = responseData.filter(item => item.correct).length;
  const rawRate = correct / responseData.length;
  const parameterSetFingerprint = crypto.createHash("sha256")
    .update(JSON.stringify(responseData.map(item => ({ id: item.id, ...item.parameters }))))
    .digest("hex");
  const itemSetFingerprint = crypto.createHash("sha256")
    .update(JSON.stringify(questions.map(question => ({ id: question.id, itemVersion: question.itemVersion || 1, domain: question.domain, difficulty: question.difficulty, construct: question.construct || question.domain, prompt: question.prompt, stimulus: question.stimulus || "", options: question.options, correct_index: question.correct_index }))))
    .digest("hex");
  const domainStats = {};
  for (const question of questions) {
    const name = question.domain || "Other";
    if (!domainStats[name]) domainStats[name] = { correct: 0, total: 0 };
    domainStats[name].total++;
    if (answers[question.id] === question.correct_index) domainStats[name].correct++;
  }

  const estimate = Math.round(SCALE_MEAN + SCALE_SD * thetaMean);
  const modelRange = {
    level: confidenceLevel,
    lower: Math.round(SCALE_MEAN + SCALE_SD * lowerTheta),
    upper: Math.round(SCALE_MEAN + SCALE_SD * upperTheta),
    posteriorStandardDeviationOnScale: Math.round(SCALE_SD * thetaSd * 10) / 10
  };

  return {
    status: "experimental",
    label: "Experimental IQ-style estimate",
    estimate,
    modelRange,
    rawScore: correct,
    totalItems: questions.length,
    rawAccuracy: Math.round(rawRate * 1000) / 10,
    itemSetFingerprint,
    parameterSetFingerprint,
    domainPerformance: Object.fromEntries(Object.entries(domainStats).map(([name, values]) => [name, {
      correct: values.correct,
      total: values.total,
      accuracy: Math.round((values.correct / values.total) * 1000) / 10
    }])),
    method: {
      name: "Three-parameter logistic item response model with EAP ability estimation",
      version: EXPERIMENTAL_MODEL_VERSION,
      itemParameterSource: parameterSources.has("pilot_mml_2pl_estimate")
        ? "Pilot-estimated 2PL item parameters from one referenced calibration study; not independently validated or population-normed."
        : "Provisional editorial difficulty labels: easy=-1.0, medium=0.0, hard=1.0 logits; discrimination=0.8; four-option guessing=0.25.",
      prior: "Standard normal N(0,1), used as a conventional development anchor only; not estimated from an Indian norm sample.",
      scale: "100 + 15 × estimated theta; this is an IQ-style display metric, not a norm-referenced IQ scale.",
      ageTreatment: "The item pool is selected for the entered broad age band. No age-specific norm conversion is applied.",
      timing: "Response time is excluded from the estimate.",
      intervalMeaning: "Posterior model range conditional on provisional assumptions; not a validated confidence interval or empirical SEM."
    },
    cautions: [
      "Unofficial experimental estimate; not a genuine, clinically validated or government-approved IQ score.",
      parameterSources.has("pilot_mml_2pl_estimate")
        ? "Item parameters are pilot estimates from a reference sample; they still require model-fit review, independent replication, fairness analysis and qualified approval."
        : "Item difficulty and discrimination parameters are provisional editorial assumptions, not calibrated item statistics.",
      "The reference distribution is an imposed standard-normal prior, not a representative Indian norm sample.",
      "The model range represents uncertainty under this prototype model only; it does not establish real-world measurement precision.",
      "Do not use for diagnosis, school placement, employment, disability assessment, eligibility, or other high-stakes decisions."
    ]
  };
}

export function getExperimentalBlueprintCounts(questions) {
  const counts = Object.fromEntries(EXPERIMENTAL_DOMAINS.map(domain => [domain, 0]));
  for (const question of questions || []) {
    if (Object.hasOwn(counts, question.domain)) counts[question.domain]++;
  }
  return counts;
}
