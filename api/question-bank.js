import { creatorTokenFromRequest, verifyCreatorToken } from "../lib/security.js";
import { questionBankPath, readGitHubJson } from "../lib/github-bank.js";

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store, max-age=0");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (req.method !== "GET") return res.status(405).json({ error: "Method not allowed" });
  if (!verifyCreatorToken(creatorTokenFromRequest(req))) return res.status(401).json({ error: "Creator session invalid or expired." });
  try {
    const { document } = await readGitHubJson(questionBankPath());
    return res.status(200).json(document);
  } catch (error) {
    return res.status(error.statusCode || 502).json({ error: error.statusCode === 503 ? error.message : "Could not load the question bank from GitHub storage." });
  }
}
