
import crypto from "node:crypto";

function bankKey() {
  const { GITHUB_TOKEN, GITHUB_OWNER, GITHUB_REPO } = process.env;
  if (!GITHUB_TOKEN || !GITHUB_OWNER || !GITHUB_REPO) throw new Error("GitHub JSON storage is not configured.");
  return { token: GITHUB_TOKEN, owner: GITHUB_OWNER, repo: GITHUB_REPO, branch: process.env.GITHUB_BRANCH || "main", path: process.env.GITHUB_BANK_PATH || "data/question-bank.json" };
}
async function readBank() {
  const c = bankKey();
  const url = `https://api.github.com/repos/${c.owner}/${c.repo}/contents/${c.path.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(c.branch)}`;
  const r = await fetch(url, { headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${c.token}`, "X-GitHub-Api-Version": "2022-11-28" } });
  if (r.status === 404) return { items: [] };
  const d = await r.json();
  if (!r.ok) throw new Error(d.message || "Could not read question bank.");
  return JSON.parse(Buffer.from(d.content.replace(/\\n/g, ""), "base64").toString("utf8"));
}
function sessionSecret() {
  const secret = process.env.CREATOR_SESSION_SECRET;
  if (!secret) throw new Error("Session encryption is not configured.");
  return crypto.createHash("sha256").update(secret).digest();
}
function seal(payload) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", sessionSecret(), iv);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, encrypted]).toString("base64url");
}
function unseal(token) {
  const raw = Buffer.from(token || "", "base64url");
  if (raw.length < 29) throw new Error("Invalid or expired assessment session.");
  const iv = raw.subarray(0,12), tag = raw.subarray(12,28), encrypted = raw.subarray(28);
  const decipher = crypto.createDecipheriv("aes-256-gcm", sessionSecret(), iv);
  decipher.setAuthTag(tag);
  const payload = JSON.parse(Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8"));
  if (!payload.exp || payload.exp < Date.now()) throw new Error("Assessment session expired. Please start again.");
  return payload;
}

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
  try {
    const { sessionToken, answers } = req.body || {};
    if (!sessionToken || !answers || typeof answers !== "object" || Array.isArray(answers)) return res.status(400).json({ error: "Session token and answers are required." });
    const session = unseal(sessionToken);
    const questions = session.questions || [];
    if (!questions.length) return res.status(400).json({ error: "Assessment session contains no questions." });
    let correct = 0;
    const domains = {};
    const review = questions.map(q => {
      const selected = Number.isInteger(answers[q.id]) ? answers[q.id] : null;
      const isCorrect = selected === q.correct_index;
      if (isCorrect) correct++;
      const key = q.domain || "Other";
      if (!domains[key]) domains[key] = { correct: 0, total: 0 };
      domains[key].total++;
      if (isCorrect) domains[key].correct++;
      return {
        prompt: q.prompt,
        selected_text: selected === null ? null : (q.options[selected] || null),
        correct_text: q.options[q.correct_index],
        is_correct: isCorrect,
        rationale: q.rationale || ""
      };
    });
    return res.status(200).json({
      correct, total: questions.length,
      accuracy: Math.round(correct / questions.length * 100),
      domains, review,
      interpretation: "Raw practice performance only; not an IQ score, percentile or clinical interpretation."
    });
  } catch (e) {
    return res.status(400).json({ error: e.message || "Could not score assessment." });
  }
}
