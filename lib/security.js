import crypto from "node:crypto";

function secretKey() {
  const secret = process.env.CREATOR_SESSION_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error("CREATOR_SESSION_SECRET must be configured with at least 32 characters.");
  }
  return crypto.createHash("sha256").update(secret, "utf8").digest();
}

export function verifyCreatorToken(token) {
  try {
    const [data, signature, extra] = String(token || "").split(".");
    if (!data || !signature || extra) return false;
    const secret = process.env.CREATOR_SESSION_SECRET;
    if (!secret || secret.length < 32) return false;
    const expected = crypto.createHmac("sha256", secret).update(data).digest();
    const actual = Buffer.from(signature, "base64url");
    if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return false;
    const payload = JSON.parse(Buffer.from(data, "base64url").toString("utf8"));
    return payload.role === "creator" && Number.isFinite(payload.exp) && payload.exp > Date.now();
  } catch {
    return false;
  }
}

export function creatorTokenFromRequest(req) {
  return String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
}

export function sealPrivatePayload(payload) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", secretKey(), iv);
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(payload), "utf8"),
    cipher.final()
  ]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64url");
}

export function unsealPrivatePayload(token) {
  const raw = Buffer.from(String(token || ""), "base64url");
  if (raw.length < 29) throw new Error("Invalid assessment session.");
  const iv = raw.subarray(0, 12);
  const tag = raw.subarray(12, 28);
  const ciphertext = raw.subarray(28);
  const decipher = crypto.createDecipheriv("aes-256-gcm", secretKey(), iv);
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  return JSON.parse(plain);
}

export function sealSession(payload) {
  return sealPrivatePayload(payload);
}

export function unsealSession(token) {
  const payload = unsealPrivatePayload(token);
  if (!Number.isFinite(payload.exp) || payload.exp < Date.now()) {
    throw new Error("Assessment session expired. Please start a new session.");
  }
  if (![2, 3].includes(payload.v) || !Array.isArray(payload.questions)) {
    throw new Error("Unsupported assessment session version.");
  }
  return payload;
}
