import crypto from "node:crypto";

export const DOMAINS = [
  "Fluid reasoning",
  "Knowledge",
  "Quantitative reasoning",
  "Visual-spatial processing",
  "Working memory"
];

export const AGE_BANDS = [
  "3–5 years", "6–8 years", "9–12 years", "13–17 years",
  "18–29 years", "30–49 years", "50–69 years", "70+ years"
];

export function bandForAge(age) {
  if (age >= 3 && age <= 5) return "3–5 years";
  if (age >= 6 && age <= 8) return "6–8 years";
  if (age >= 9 && age <= 12) return "9–12 years";
  if (age >= 13 && age <= 17) return "13–17 years";
  if (age >= 18 && age <= 29) return "18–29 years";
  if (age >= 30 && age <= 49) return "30–49 years";
  if (age >= 50 && age <= 69) return "50–69 years";
  if (age >= 70 && age <= 120) return "70+ years";
  return "";
}

export function normalizeDifficulty(value) {
  const s = String(value || "").toLowerCase();
  if (/\b(easy|beginner|basic|low)\b/.test(s)) return "easy";
  if (/\b(hard|advanced|high|challenging)\b/.test(s)) return "hard";
  if (/\b(medium|moderate|intermediate)\b/.test(s)) return "medium";
  return "unrated";
}

export function isEligiblePracticeItem(q, ageBand, domain = "") {
  return Boolean(
    q &&
    q.bank_status === "approved_practice" &&
    q.psychometric_status === "unvalidated" &&
    q.content_review?.human_reviewed === true &&
    q.age_band === ageBand &&
    (!domain || q.domain === domain) &&
    typeof q.id === "string" && q.id.length > 0 &&
    typeof q.prompt === "string" && q.prompt.trim().length >= 8 &&
    Array.isArray(q.options) && q.options.length === 4 &&
    q.options.every(x => typeof x === "string" && x.trim().length > 0) &&
    new Set(q.options.map(x => x.trim().toLowerCase())).size === 4 &&
    Number.isInteger(q.correct_index) && q.correct_index >= 0 && q.correct_index < 4 &&
    DOMAINS.includes(q.domain)
  );
}

function shuffled(source) {
  const arr = [...source];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function buildDifficultyQueue(items) {
  const groups = new Map([
    ["easy", shuffled(items.filter(q => normalizeDifficulty(q.difficulty) === "easy"))],
    ["medium", shuffled(items.filter(q => normalizeDifficulty(q.difficulty) === "medium"))],
    ["hard", shuffled(items.filter(q => normalizeDifficulty(q.difficulty) === "hard"))],
    ["unrated", shuffled(items.filter(q => normalizeDifficulty(q.difficulty) === "unrated"))]
  ]);
  const keys = shuffled(["easy", "medium", "hard", "unrated"]);
  const queue = [];
  while ([...groups.values()].some(bucket => bucket.length)) {
    for (const key of keys) {
      const item = groups.get(key).shift();
      if (item) queue.push(item);
    }
  }
  return queue;
}

export function selectBalancedItems(items, count, domain = "") {
  const eligible = items.filter(q => isEligiblePracticeItem(q, q.age_band, domain));
  const byDomain = new Map();
  for (const q of eligible) {
    if (!byDomain.has(q.domain)) byDomain.set(q.domain, []);
    byDomain.get(q.domain).push(q);
  }
  const domainNames = shuffled([...byDomain.keys()]);
  const queues = new Map(domainNames.map(name => [name, buildDifficultyQueue(byDomain.get(name))]));
  const selected = [];
  while (selected.length < count) {
    let added = false;
    for (const name of domainNames) {
      const q = queues.get(name).shift();
      if (q) {
        selected.push(q);
        added = true;
        if (selected.length === count) break;
      }
    }
    if (!added) break;
  }
  return selected;
}

export function shuffleOptionsKeepingKey(question) {
  const indices = shuffled([0, 1, 2, 3]);
  return {
    ...question,
    options: indices.map(index => question.options[index]),
    correct_index: indices.indexOf(question.correct_index)
  };
}
