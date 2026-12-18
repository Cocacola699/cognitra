
import crypto from "node:crypto";

function verifyToken(token, secret) {
  try {
    const [data, signature] = token.split(".");
    if (!data || !signature) return false;

    const expected = crypto
      .createHmac("sha256", secret)
      .update(data)
      .digest();

    const actual = Buffer.from(signature, "base64url");

    if (actual.length !== expected.length) return false;
    if (!crypto.timingSafeEqual(actual, expected)) return false;

    const payload = JSON.parse(
      Buffer.from(data, "base64url").toString()
    );

    return payload.role === "creator" &&
           payload.exp > Date.now();
  } catch {
    return false;
  }
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const secret = process.env.CREATOR_SESSION_SECRET;
  const token = (req.headers.authorization || "")
    .replace(/^Bearer\s+/i, "");

  if (!secret || !verifyToken(token, secret)) {
    return res.status(401).json({ error: "Creator session invalid or expired." });
  }

  if (!process.env.GROQ_API_KEY || !process.env.GROQ_MODEL) {
    return res.status(503).json({ error: "Groq is not configured." });
  }

  const { domain, ageBand, difficulty, count, instructions } =
    req.body || {};

  const domains = [
    "Fluid reasoning",
    "Knowledge",
    "Quantitative reasoning",
    "Visual-spatial processing",
    "Working memory"
  ];

  if (!domains.includes(domain) || typeof ageBand !== "string") {
    return res.status(400).json({ error: "Invalid assessment settings." });
  }

  const n = Math.max(3, Math.min(20, Number(count) || 10));

  const system = `
You are Cognitra's psychometric item-writing assistant.

Create original cognitive assessment question drafts.

Return ONLY valid JSON:
{
  "items": [
    {
      "id": "draft-01",
      "domain": "Fluid reasoning",
      "age_band": "13-17",
      "difficulty": "medium",
      "prompt": "Question text",
      "options": ["A", "B", "C", "D"],
      "correct_index": 0,
      "rationale": "Explanation",
      "construct": "What the item intends to measure",
      "review_flags": []
    }
  ]
}

Requirements:
- Original questions only.
- One unambiguous correct answer.
- Plausible distractors.
- Age-appropriate language.
- Clear explanations.
- Avoid cultural bias.
- Never copy proprietary test items.
- Do not claim that generated questions are validated or normed.
`;

  const user = `
Generate exactly ${n} questions.

Domain: ${domain}
Age group: ${ageBand}
Difficulty: ${difficulty}
Creator instructions: ${String(instructions || "").slice(0, 3000)}

Return JSON only.
`;

  try {
    const response = await fetch(
      "https://api.groq.com/openai/v1/chat/completions",
      {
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
      }
    );

    const data = await response.json();

    if (!response.ok) {
      return res.status(502).json({
        error: data.error?.message || "Groq request failed."
      });
    }

    const result = JSON.parse(
      data.choices[0].message.content
    );

    if (!Array.isArray(result.items)) {
      throw new Error("Invalid question format");
    }

    return res.status(200).json({
      status: "draft_for_review",
      model: process.env.GROQ_MODEL,
      items: result.items.slice(0, n),
      warning: "These questions require human review and psychometric validation."
    });

  } catch (error) {
    return res.status(500).json({
      error: "Question generation failed."
    });
  }
}
