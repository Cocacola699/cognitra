import { creatorTokenFromRequest, verifyCreatorToken } from "../lib/security.js";
import { mutateGitHubJson, questionBankPath, readGitHubJson } from "../lib/github-bank.js";

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store, max-age=0");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
  if (!verifyCreatorToken(creatorTokenFromRequest(req))) return res.status(401).json({ error: "Creator session invalid or expired." });
  const body = req.body || {};
  const { itemId, action, reviewerAttestation, note = "" } = body;
  if (typeof itemId !== "string" || !itemId.trim() || !["approve_practice", "retire"].includes(action) ||
      typeof note !== "string" || note.length > 1000) {
    return res.status(400).json({ error: "Provide an item ID, supported review action, and a note under 1,000 characters." });
  }
  if (action === "approve_practice" && reviewerAttestation !== true) {
    return res.status(400).json({ error: "Explicit reviewer attestation is required to approve an item for practice." });
  }
  try {
    const current = await readGitHubJson(questionBankPath());
    if (!current.document.items.some(item => item.id === itemId)) return res.status(404).json({ error: "Question was not found in the bank." });
    let found = false;
    const { document } = await mutateGitHubJson(questionBankPath(), bank => {
      const item = bank.items.find(entry => entry.id === itemId);
      if (!item) return bank;
      found = true;
      const timestamp = new Date().toISOString();
      if (action === "approve_practice") {
        item.bank_status = "approved_practice";
        item.psychometric_status = "unvalidated";
        item.content_review = { ...(item.content_review || {}), human_reviewed: true, reviewed_at: timestamp, reviewer_attestation: true, review_note: note.trim() };
      } else {
        item.bank_status = "retired";
        item.retired_at = timestamp;
        item.retirement_note = note.trim();
      }
      return bank;
    }, action === "approve_practice" ? "Approve Cognitra item for practice" : "Retire Cognitra question");
    if (!found) return res.status(404).json({ error: "Question was not found in the bank." });
    const reviewedItem = document.items.find(item => item.id === itemId);
    return res.status(200).json({ status: reviewedItem?.bank_status, psychometric_status: reviewedItem?.psychometric_status || "unvalidated" });
  } catch (error) {
    return res.status(error.statusCode || 502).json({ error: error.statusCode === 503 ? error.message : "Could not update question review status in GitHub storage." });
  }
}
