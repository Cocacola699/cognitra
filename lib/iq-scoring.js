import crypto from "node:crypto";

const REQUIRED_SCALE_MEAN = 100;
const REQUIRED_SCALE_SD = 15;
const CONFIDENCE_Z = { 0.9: 1.6448536269514722, 0.95: 1.959963984540054 };

function isFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}

function sameOrderedIds(actual, expected) {
  return Array.isArray(actual) && Array.isArray(expected) &&
    actual.length === expected.length && actual.every((id, index) => id === expected[index]);
}

export function fingerprintStandardizedItem(q) {
  const canonical = {
    id: q.id,
    item_version: Number(q.item_version) || 1,
    domain: q.domain || "",
    construct: q.construct || q.domain || "",
    difficulty: q.difficulty || "unrated",
    prompt: q.prompt || "",
    stimulus: q.stimulus || "",
    options: Array.isArray(q.options) ? q.options : [],
    correct_index: q.correct_index
  };
  return crypto.createHash("sha256").update(JSON.stringify(canonical), "utf8").digest("hex");
}

function sameFingerprints(questionIds, questionFingerprints, expectedFingerprints) {
  if (!Array.isArray(questionFingerprints) || !expectedFingerprints || typeof expectedFingerprints !== "object") return false;
  if (questionFingerprints.length !== questionIds.length) return false;
  return questionIds.every((id, index) => questionFingerprints[index] === expectedFingerprints[id]);
}

function sameItemVersions(questionIds, questionVersions, expectedVersions) {
  if (!Array.isArray(questionVersions) || !expectedVersions || typeof expectedVersions !== "object") return false;
  if (questionVersions.length !== questionIds.length) return false;
  return questionIds.every((id, index) => Number(questionVersions[index]) === Number(expectedVersions[id]));
}

export function findPublishedForm(formId, formVersion, assessmentForms) {
  return assessmentForms?.forms?.find(form =>
    form.id === formId && Number(form.version) === Number(formVersion) && form.status === "published"
  ) || null;
}

export function validateNormSetForForm({ form, normSetId, ageMonths, questionIds, questionVersions, questionFingerprints }, iqNorms) {
  if (!form) return { ok: false, reason: "No published standardized assessment form matches this session." };
  if (!String(form.id || "").trim() || !Number.isInteger(Number(form.version)) ||
      !Number.isInteger(form.age_months_min) || !Number.isInteger(form.age_months_max) ||
      form.age_months_min > form.age_months_max || !Array.isArray(form.item_ids) ||
      form.item_ids.length < 10 || new Set(form.item_ids).size !== form.item_ids.length ||
      !String(form.language || "").trim() || !String(form.administration_version || "").trim() ||
      !String(form.scoring_version || "").trim() || !form.item_versions || typeof form.item_versions !== "object" ||
      !form.item_fingerprints || typeof form.item_fingerprints !== "object") {
    return { ok: false, reason: "The frozen standardized form metadata is incomplete or invalid." };
  }
  if (!Number.isInteger(ageMonths) || ageMonths < 36 || ageMonths > 1451) {
    return { ok: false, reason: "The age in completed months is missing or invalid." };
  }
  if (!sameOrderedIds(questionIds, form.item_ids)) {
    return { ok: false, reason: "The administered question sequence does not match the frozen standardized form." };
  }
  if (!sameItemVersions(questionIds, questionVersions, form.item_versions)) {
    return { ok: false, reason: "One or more item versions do not match the frozen standardized form." };
  }
  if (!sameFingerprints(questionIds, questionFingerprints, form.item_fingerprints)) {
    return { ok: false, reason: "One or more item contents, option orders or answer keys do not match the frozen standardized form fingerprint." };
  }
  if (ageMonths < form.age_months_min || ageMonths > form.age_months_max) {
    return { ok: false, reason: "This standardized form is not approved for the supplied age in months." };
  }

  const norm = iqNorms?.norm_sets?.find(item => item.id === normSetId && item.form_id === form.id && Number(item.form_version) === Number(form.version));
  if (!norm || norm.status !== "published") {
    return { ok: false, reason: "No published norm set is connected to this assessment form." };
  }
  if (norm.scoring_version !== form.scoring_version) {
    return { ok: false, reason: "The norm conversion table and form use different scoring versions." };
  }
  if (norm.approval?.status !== "approved" || !String(norm.approval?.approved_by || "").trim() || !String(norm.approval?.approved_at || "").trim()) {
    return { ok: false, reason: "The norm table has not completed its documented professional approval." };
  }
  if (norm.validation?.status !== "validated" || !String(norm.validation?.technical_manual_version || "").trim() || !String(norm.validation?.evidence_reference || "").trim()) {
    return { ok: false, reason: "The norm set does not have documented validation evidence and a technical manual reference." };
  }
  if (!Number.isInteger(norm.norm_sample?.sample_size) || norm.norm_sample.sample_size < 1 ||
      !String(norm.norm_sample?.target_population || "").trim() ||
      !String(norm.norm_sample?.sampling_method || "").trim() ||
      !String(norm.norm_sample?.geography || "").trim() ||
      !Array.isArray(norm.norm_sample?.languages) || norm.norm_sample.languages.length === 0) {
    return { ok: false, reason: "The norm sample description is incomplete." };
  }
  if (!Number.isInteger(norm.age_months_min) || !Number.isInteger(norm.age_months_max) || norm.age_months_min > norm.age_months_max ||
      ageMonths < norm.age_months_min || ageMonths > norm.age_months_max) {
    return { ok: false, reason: "The norm set does not cover this exact age in completed months." };
  }
  if (!norm.norm_sample.languages.includes(form.language)) {
    return { ok: false, reason: "The form language is not represented in the published norm sample." };
  }
  if (norm.scale?.mean !== REQUIRED_SCALE_MEAN || norm.scale?.standard_deviation !== REQUIRED_SCALE_SD) {
    return { ok: false, reason: "The published norm conversion is not on the configured IQ metric (mean 100, SD 15)." };
  }
  if (!Array.isArray(norm.raw_to_score)) return { ok: false, reason: "The norm conversion table is missing." };
  const expectedRawScores = Array.from({ length: form.item_ids.length + 1 }, (_, i) => i);
  const rows = new Map();
  for (const row of norm.raw_to_score) {
    if (!Number.isInteger(row.raw_score) || rows.has(row.raw_score) ||
        !isFiniteNumber(row.iq) || !isFiniteNumber(row.percentile) ||
        row.iq < 1 || row.iq > 250 || row.percentile < 0 || row.percentile > 100) {
      return { ok: false, reason: "The norm conversion table contains invalid or duplicate rows." };
    }
    rows.set(row.raw_score, row);
  }
  if (rows.size !== expectedRawScores.length || expectedRawScores.some(raw => !rows.has(raw))) {
    return { ok: false, reason: "The norm conversion table must cover every possible raw score for this form." };
  }
  const orderedRows = expectedRawScores.map(raw => rows.get(raw));
  for (let index = 1; index < orderedRows.length; index++) {
    if (orderedRows[index].iq < orderedRows[index - 1].iq || orderedRows[index].percentile < orderedRows[index - 1].percentile) {
      return { ok: false, reason: "The norm table must be monotonic: higher raw scores cannot convert to lower IQ scores or percentiles." };
    }
  }
  const conditionalSemCount = orderedRows.filter(row => isFiniteNumber(row.sem) && row.sem > 0).length;
  const globalSemValid = isFiniteNumber(norm.standard_error_of_measurement) && norm.standard_error_of_measurement > 0;
  if (!globalSemValid && conditionalSemCount !== orderedRows.length) {
    return { ok: false, reason: "A positive global SEM or a positive conditional SEM for every raw score is required." };
  }
  if (conditionalSemCount !== 0 && conditionalSemCount !== orderedRows.length) {
    return { ok: false, reason: "Conditional SEM must be supplied for every raw score, or omitted in favour of one global SEM." };
  }
  return { ok: true, form, norm };
}

export function calculateNormReferencedIQ({ rawScore, ageMonths, formId, formVersion, normSetId, questionIds, questionVersions, questionFingerprints }, { assessmentForms, iqNorms }, confidenceLevel = 0.95) {
  const form = findPublishedForm(formId, formVersion, assessmentForms);
  const readiness = validateNormSetForForm({ form, normSetId, ageMonths, questionIds, questionVersions, questionFingerprints }, iqNorms);
  if (!readiness.ok) return { status: "not_available", score: null, reason: readiness.reason };
  if (!Number.isInteger(rawScore) || rawScore < 0 || rawScore > form.item_ids.length) {
    return { status: "not_available", score: null, reason: "The raw score is outside the standardized form's possible range." };
  }
  const z = CONFIDENCE_Z[confidenceLevel];
  if (!z) return { status: "not_available", score: null, reason: "Only 90% and 95% confidence intervals are supported." };
  const { norm } = readiness;
  const row = norm.raw_to_score.find(entry => entry.raw_score === rawScore);
  if (!row) return { status: "not_available", score: null, reason: "No norm conversion exists for this raw score." };
  const sem = row.sem ?? norm.standard_error_of_measurement;
  const margin = z * sem;
  const limits = norm.scale?.minimum != null && norm.scale?.maximum != null
    ? { min: norm.scale.minimum, max: norm.scale.maximum }
    : { min: 1, max: 250 };
  return {
    status: "scored",
    score: Math.round(row.iq),
    percentile: Math.round(row.percentile * 10) / 10,
    rawScore,
    totalItems: form.item_ids.length,
    ageMonths,
    form: { id: form.id, version: form.version, title: form.title || form.id },
    norm: {
      id: norm.id,
      version: norm.version,
      population: norm.norm_sample.target_population,
      geography: norm.norm_sample.geography,
      languages: norm.norm_sample.languages,
      testLanguage: form.language,
      sampleSize: norm.norm_sample.sample_size,
      collectionPeriod: norm.norm_sample.collection_period || null
    },
    confidenceInterval: {
      level: confidenceLevel,
      lower: Math.max(limits.min, Math.round((row.iq - margin) * 10) / 10),
      upper: Math.min(limits.max, Math.round((row.iq + margin) * 10) / 10),
      standardError: sem
    },
    interpretation: "Norm-referenced score from the specified published form and age-matched norm set. Interpret only within the documented population, language, administration conditions and technical manual."
  };
}
