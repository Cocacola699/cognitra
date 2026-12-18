import crypto from "node:crypto";
function verifyToken(token, secret) {
  try {
    const [data, signature] = (token || "").split(".");
    if (!data || !signature || !secret) return false;
    const expected = crypto.createHmac("sha256", secret).update(data).digest();
    const actual = Buffer.from(signature, "base64url");
    if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return false;
    const payload = JSON.parse(Buffer.from(data, "base64url").toString("utf8"));
    return payload.role === "creator" && payload.exp > Date.now();
  } catch { return false; }
}
export default async function handler(req, res) {
  if (req.method !== "GET") return res.status(405).json({ error: "Method not allowed" });
  const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  if (!verifyToken(token, process.env.CREATOR_SESSION_SECRET)) return res.status(401).json({ error: "Creator session invalid or expired." });
  const { GITHUB_TOKEN, GITHUB_OWNER, GITHUB_REPO } = process.env;
  const branch = process.env.GITHUB_BRANCH || "main";
  const path = process.env.GITHUB_BANK_PATH || "data/question-bank.json";
  if (!GITHUB_TOKEN || !GITHUB_OWNER || !GITHUB_REPO) return res.status(503).json({ error: "GitHub JSON storage is not configured." });
  try {
    const url = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(branch)}`;
    const r = await fetch(url, { headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${GITHUB_TOKEN}`, "X-GitHub-Api-Version": "2022-11-28" } });
    if (r.status === 404) return res.status(200).json({ schema_version: 1, items: [] });
    const d = await r.json();
    if (!r.ok) return res.status(502).json({ error: d.message || "Could not read question bank." });
    const bank = JSON.parse(Buffer.from(d.content.replace(/\n/g, ""), "base64").toString("utf8"));
    return res.status(200).json(bank);
  } catch (e) { return res.status(500).json({ error: e.message || "Could not load question bank." }); }
}
