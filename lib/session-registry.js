import crypto from "node:crypto";

function config() {
  const url = String(process.env.COGNITRA_SUPABASE_URL || "").replace(/\/$/, "");
  const key = process.env.COGNITRA_SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    throw new Error("Standardized sessions require COGNITRA_SUPABASE_URL and COGNITRA_SUPABASE_SERVICE_ROLE_KEY. Configure the private session registry before enabling IQ sessions.");
  }
  return { url, key };
}

function sessionHash(sessionId) {
  return crypto.createHash("sha256").update(String(sessionId), "utf8").digest("hex");
}

async function supabaseRequest(path, options = {}) {
  const { url, key } = config();
  const response = await fetch(`${url}/rest/v1/${path}`, {
    ...options,
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      ...(options.headers || {})
    }
  });
  const body = await response.text();
  let data = null;
  try { data = body ? JSON.parse(body) : null; } catch { data = null; }
  if (!response.ok) {
    const message = data?.message || data?.hint || `Supabase session registry returned HTTP ${response.status}.`;
    throw new Error(message);
  }
  return data;
}

export async function registerAssessmentSession({ sessionId, formId, formVersion, expiresAt }) {
  await supabaseRequest("cognitra_assessment_sessions", {
    method: "POST",
    headers: { Prefer: "return=minimal" },
    body: JSON.stringify({
      session_id_hash: sessionHash(sessionId),
      form_id: formId,
      form_version: formVersion,
      expires_at: new Date(expiresAt).toISOString(),
      status: "issued"
    })
  });
}

export async function consumeAssessmentSession({ sessionId, formId, formVersion }) {
  const hash = encodeURIComponent(sessionHash(sessionId));
  const safeFormId = encodeURIComponent(formId);
  const now = encodeURIComponent(new Date().toISOString());
  const rows = await supabaseRequest(
    `cognitra_assessment_sessions?session_id_hash=eq.${hash}&form_id=eq.${safeFormId}&form_version=eq.${Number(formVersion)}&status=eq.issued&expires_at=gt.${now}&select=session_id_hash`,
    {
      method: "PATCH",
      headers: { Prefer: "return=representation" },
      body: JSON.stringify({ status: "completed", completed_at: new Date().toISOString() })
    }
  );
  if (!Array.isArray(rows) || rows.length !== 1) {
    throw new Error("This standardized assessment session has already been submitted, expired, or was not registered. Start a new assessment.");
  }
  return true;
}
