
import crypto from "node:crypto";

const ALLOWED_BANDS = [
  "3–5 years", "6–8 years", "9–12 years", "13–17 years",
  "18–29 years", "30–49 years", "50–69 years", "70+ years"
];

const ALLOWED_DOMAINS = [
  "Fluid reasoning", "Knowledge", "Quantitative reasoning",
  "Visual-spatial processing", "Working memory"
];

const ALLOWED_DIFFICULTIES = [
  "Balanced easy, medium and hard",
  "Progressive difficulty",
  "Mostly easy",
  "Mostly medium",
  "Mostly hard"
];

// Change this whenever you materially change the generation prompt.
const PROMPT_VERSION = "cognitra-practice-v2";

function githubConfig() {
  const { GITHUB_TOKEN, GITHUB_OWNER, GITHUB_REPO } = process.env;
  if (!GITHUB_TOKEN || !GITHUB_OWNER || !GITHUB_REPO) {
    throw new Error("GitHub JSON storage is not configured.");
  }

  return {
    token: GITHUB_TOKEN,
    owner: GITHUB_OWNER,
    repo: GITHUB_REPO,
    branch: process.env.GITHUB_BRANCH || "main",
    basePath: process.env.GITHUB_QUESTION_SETS_PATH || "data/question-sets"
  };
}

function githubUrl(path, branch) {
  const c = githubConfig();
  const encodedPath = path.split("/").map(encodeURIComponent).join("/");
  return `https://api.github.com/repos/${c.owner}/${c.repo}/contents/${encodedPath}?ref=${encodeURIComponent(branch)}`;
}

async function readSet(path) {
  const c = githubConfig();
  const r = await fetch(githubUrl(path, c.branch), {
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${c.token}`,
      "X-GitHub-Api-Version": "2022-11-28"
    }
  });

  if (r.status === 404) return null;

  const d = await r.json();
  if (!r.ok) throw new Error(d.message || "Could not read saved question set.");

  const json = Buffer.from(d.content.replace(/\n/g, ""), "base64").toString("utf8");
  return JSON.parse(json);
}

async function saveSet(path, set) {
  const c = githubConfig();
  const url = `https://api.github.com/repos/${c.owner}/${c.repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}`;

  const body = {
    message: `Save Cognitra reusable question set ${set.config_hash}`,
    content: Buffer.from(JSON.stringify(set, null, 2), "utf8").toString("base64"),
    branch: c.branch
  };

  const r = await fetch(url, {
    method: "PUT",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${c.token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "Content-Type": "application/json"
    },
    body: JSON.stringify(body)
  });

  const d = await r.json().catch(() => ({}));

  if (!r.ok) {
    // Another request may have created this exact set at the same time.
    if (r.status === 422) {
      const existing = await readSet(path);
      if (existing && Array.isArray(existing.items)) return existing;
    }
    throw new Error(d.message || "Could not save generated question set.");
  }

  return set;
}

function sessionSecret() {
  const secret = process.env.CREATOR_SESSION_SECRET;
  if (!secret) throw new Error("Session encryption is not configured.");
  return crypto.createHash("sha256").update(secret).digest();
}

function seal(payload) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", sessionSecret(), iv);
  const encrypted = Buffer.concat([
    cipher.update(JSON.stringify(payload), "utf8"),
    cipher.final()
  ]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64url");
}

function shuffle(items) {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

function validateGeneratedItems(items, count, domain, ageBand) {
  if (!Array.isArray(items) || items.length !== count) {
    throw new Error("Groq returned the wrong number of questions. Please try again.");
  }

  const seen = new Set();

  return items.map((item, i) => {
    if (!item || typeof item.prompt !== "string" || item.prompt.trim().length < 8) {
      throw new Error(`Generated question ${i + 1} has an invalid prompt.`);
    }

    if (
      !Array.isArray(item.options) ||
      item.options.length !== 4 ||
      item.options.some(x => typeof x !== "string" || !x.trim())
    ) {
      throw new Error(`Generated question ${i + 1} must have four answer options.`);
    }

    if (
      !Number.isInteger(item.correct_index) ||
      item.correct_index < 0 ||
      item.correct_index > 3
    ) {
      throw new Error(`Generated question ${i + 1} has an invalid answer key.`);
    }

    const fingerprint = item.prompt.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    if (seen.has(fingerprint)) {
      throw new Error("Groq generated duplicate questions. Please try again.");
    }
    seen.add(fingerprint);

    return {
      id: crypto.randomUUID(),
      domain,
      age_band: ageBand,
      difficulty: String(item.difficulty || "unrated").toLowerCase(),
      prompt: item.prompt.trim(),
      stimulus: typeof item.stimulus === "string" ? item.stimulus : "",
      options: item.options.map(x => x.trim()),
      correct_index: item.correct_index,
      rationale: typeof item.rationale === "string" ? item.rationale.trim() : "",
      construct: String(item.construct || domain),
      bank_status: "auto_approved_practice",
      psychometric_status: "unvalidated",
      generated_at: new Date().toISOString()
    };
  });
}

async function generateQuestionSet(config) {
  if (!process.env.GROQ_API_KEY || !process.env.GROQ_MODEL) {
    throw new Error("Groq is not configured. Check GROQ_API_KEY and GROQ_MODEL.");
  }

  const system = `
You are Cognitra's practice-question drafting assistant.

Return ONLY valid JSON in this format:
{
  "items": [
    {
      "difficulty": "medium",
      "prompt": "Question text",
      "stimulus": "",
      "options": ["A", "B", "C", "D"],
      "correct_index": 0,
      "rationale": "Explain why the correct answer is correct.",
      "construct": "The skill being practised"
    }
  ]
}

Rules:
- Create original, age-appropriate cognitive practice questions.
- Exactly four options and one defensible best answer per question.
- Avoid ambiguous wording and repeated templates.
- Make distractors plausible but clearly incorrect.
- Do not copy or closely imitate proprietary tests.
- Do not claim the questions are validated, normed or clinically approved.
- Do not generate IQ scores, percentiles or diagnostic interpretations.
- Return exactly the requested number of questions.
`;

  const user = `
Create exactly ${config.count} questions.

Exact age: ${config.age}
Age band: ${config.ageBand}
Domain: ${config.domain || "Mixed available domains"}
Difficulty: ${config.difficulty}

Return JSON only.
`;

  const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.GROQ_API_KEY}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      model: process.env.GROQ_MODEL,
      temperature: 0.6,
      max_tokens: 7000,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: system },
        { role: "user", content: user }
      ]
    })
  });

  const data = await response.json();

  if (!response.ok) {
    throw new Error(data.error?.message || "Groq question generation failed.");
  }

  const content = data.choices?.[0]?.message?.content || "{}";
  const parsed = JSON.parse(content);

  return validateGeneratedItems(
    parsed.items,
    config.count,
    config.domain || "Mixed domains",
    config.ageBand
  );
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed." });
  }

  try {
    const body = req.body || {};
    const age = Number(body.age);
    const ageBand = body.ageBand;
    const domain = body.domain || "";
    const difficulty = body.difficulty;
    const count = Number(body.count);

    if (!Number.isInteger(age) || age < 3 || age > 120) {
      return res.status(400).json({ error: "Enter a valid age from 3 to 120." });
    }

    if (!ALLOWED_BANDS.includes(ageBand)) {
      return res.status(400).json({ error: "Unsupported age band." });
    }

    if (domain && !ALLOWED_DOMAINS.includes(domain)) {
      return res.status(400).json({ error: "Unsupported cognitive domain." });
    }

    if (!ALLOWED_DIFFICULTIES.includes(difficulty)) {
      return res.status(400).json({ error: "Choose a supported difficulty." });
    }

    if (!Number.isInteger(count) || count < 5 || count > 20) {
      return res.status(400).json({ error: "Question count must be between 5 and 20." });
    }

    const config = { age, ageBand, domain, difficulty, count };
    const configHash = crypto
      .createHash("sha256")
      .update(JSON.stringify({ ...config, promptVersion: PROMPT_VERSION }))
      .digest("hex");

    const c = githubConfig();
    const setPath = `${c.basePath}/${configHash}.json`;

    let savedSet = await readSet(setPath);
    let cacheStatus = "hit";

    if (!savedSet || !Array.isArray(savedSet.items) || savedSet.items.length !== count) {
      cacheStatus = "miss";

      const generatedItems = await generateQuestionSet(config);

      const newSet = {
        schema_version: 1,
        config_hash: configHash,
        config,
        prompt_version: PROMPT_VERSION,
        model: process.env.GROQ_MODEL,
        created_at: new Date().toISOString(),
        items: generatedItems
      };

      savedSet = await saveSet(setPath, newSet);
    }

    // A unique order and encrypted answer key are created for each person's session.
    const chosen = shuffle(savedSet.items).slice(0, count);

    const sessionQuestions = chosen.map(q => ({
      id: q.id,
      domain: q.domain,
      difficulty: q.difficulty,
      prompt: q.prompt,
      stimulus: q.stimulus || "",
      options: q.options,
      correct_index: q.correct_index,
      rationale: q.rationale || "",
      construct: q.construct || q.domain
    }));

    const sessionToken = seal({
      exp: Date.now() + 60 * 60 * 1000,
      config_hash: configHash,
      questions: sessionQuestions
    });

    const safeQuestions = sessionQuestions.map(({ correct_index, rationale, ...q }) => q);

    return res.status(200).json({
      sessionToken,
      age,
      ageBand,
      count: safeQuestions.length,
      cacheStatus,
      questions: safeQuestions,
      notice: "AI-generated practice questions only. This session does not measure IQ."
    });

  } catch (error) {
    console.error("assessment-start error:", error);
    return res.status(500).json({
      error: error.message || "Could not start practice assessment."
    });
  }
}
