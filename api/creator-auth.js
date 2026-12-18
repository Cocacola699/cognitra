
import crypto from "node:crypto";

function sign(payload, secret) {
  const data = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = crypto
    .createHmac("sha256", secret)
    .update(data)
    .digest("base64url");

  return `${data}.${signature}`;
}

export default function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const { password } = req.body || {};

  if (!process.env.CREATOR_PASSWORD ||
      !process.env.CREATOR_SESSION_SECRET) {
    return res.status(503).json({ error: "Creator access is not configured." });
  }

  if (password !== process.env.CREATOR_PASSWORD) {
    return res.status(401).json({ error: "Incorrect password." });
  }

  const token = sign({
    role: "creator",
    exp: Date.now() + 60 * 60 * 1000
  }, process.env.CREATOR_SESSION_SECRET);

  return res.status(200).json({ token });
}
