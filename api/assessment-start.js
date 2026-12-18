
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
    const { ageBand, domain = "", count = 10 } = req.body || {};
    const allowedBands = ["3–5 years","6–8 years","9–12 years","13–17 years","18–29 years","30–49 years","50–69 years","70+ years"];
    const allowedDomains = ["Fluid reasoning","Knowledge","Quantitative reasoning","Visual-spatial processing","Working memory"];
    if (!allowedBands.includes(ageBand)) return res.status(400).json({ error: "Unsupported age band." });
    if (domain && !allowedDomains.includes(domain)) return res.status(400).json({ error: "Unsupported domain." });
    const n = Math.max(1, Math.min(20, Number(count) || 10));
    const bank = await readBank();
    const eligible = (Array.isArray(bank.items) ? bank.items : []).filter(q =>
      q && q.bank_status === "auto_approved_practice" &&
      q.psychometric_status === "unvalidated" &&
      q.age_band === ageBand &&
      (!domain || q.domain === domain) &&
      typeof q.prompt === "string" &&
      Array.isArray(q.options) && q.options.length === 4 &&
      Number.isInteger(q.correct_index) && q.correct_index >= 0 && q.correct_index < 4
    );
    // Shuffle to avoid always presenting questions in generation order.
    for (let i = eligible.length - 1; i > 0; i--) {
      const j = crypto.randomInt(i + 1);
      [eligible[i], eligible[j]] = [eligible[j], eligible[i]];
    }
    const chosen = eligible.slice(0, n);
    if (!chosen.length) return res.status(404).json({ error: `No practice questions are available for ${ageBand}${domain ? " in "+domain : ""}. Generate a matching set in Creator Studio first.` });
    const sessionPayload = {
      exp: Date.now() + 60 * 60 * 1000,
      questions: chosen.map(q => ({
        id: q.id, domain: q.domain, difficulty: q.difficulty,
        prompt: q.prompt, stimulus: q.stimulus || "",
        options: q.options, correct_index: q.correct_index,
        rationale: q.rationale || "", construct: q.construct || q.domain
      }))
    };
    const questionsForClient = sessionPayload.questions.map(({ correct_index, rationale, ...safe }) => safe);
    return res.status(200).json({
      sessionToken: seal(sessionPayload),
      ageBand, count: chosen.length,
      questions: questionsForClient,
      notice: "Practice questions only. This session does not measure IQ."
    });
  } catch (e) {
    return res.status(500).json({ error: e.message || "Could not start assessment." });
  }
}
