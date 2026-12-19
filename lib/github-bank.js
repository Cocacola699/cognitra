function config() {
  const { GITHUB_TOKEN, GITHUB_OWNER, GITHUB_REPO } = process.env;
  if (!GITHUB_TOKEN || !GITHUB_OWNER || !GITHUB_REPO) {
    throw new Error("GitHub JSON storage is not configured. Check GITHUB_TOKEN, GITHUB_OWNER and GITHUB_REPO.");
  }
  return {
    token: GITHUB_TOKEN,
    owner: GITHUB_OWNER,
    repo: GITHUB_REPO,
    branch: process.env.GITHUB_BRANCH || "main"
  };
}

function encodedPath(path) {
  return String(path).split("/").map(encodeURIComponent).join("/");
}

async function githubFetch(url, options = {}) {
  const c = config();
  const response = await fetch(url, {
    ...options,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${c.token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(options.headers || {})
    }
  });
  const data = await response.json().catch(() => ({}));
  return { response, data };
}

function contentUrl(path, ref) {
  const c = config();
  const base = `https://api.github.com/repos/${c.owner}/${c.repo}/contents/${encodedPath(path)}`;
  return ref ? `${base}?ref=${encodeURIComponent(ref)}` : base;
}

export async function readGitHubJson(path) {
  const c = config();
  const { response, data } = await githubFetch(contentUrl(path, c.branch));
  if (response.status === 404) {
    return { document: { schema_version: 2, updated_at: null, items: [] }, sha: null };
  }
  if (!response.ok) throw new Error(data.message || `GitHub read failed (${response.status}).`);
  if (!data.content) throw new Error("The GitHub bank file has no content field.");
  const decoded = Buffer.from(data.content.replace(/\s/g, ""), "base64").toString("utf8");
  const document = JSON.parse(decoded);
  if (!document || !Array.isArray(document.items)) throw new Error("The question bank JSON must contain an items array.");
  return { document, sha: data.sha || null };
}

export async function mutateGitHubJson(path, mutator, message, maxAttempts = 4) {
  const c = config();
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const { document, sha } = await readGitHubJson(path);
    const nextDocument = await mutator(structuredClone(document));
    if (nextDocument === null) return { document, commit: null };
    nextDocument.schema_version = 2;
    nextDocument.updated_at = new Date().toISOString();
    const body = {
      message,
      content: Buffer.from(JSON.stringify(nextDocument, null, 2), "utf8").toString("base64"),
      branch: c.branch,
      ...(sha ? { sha } : {})
    };
    const { response, data } = await githubFetch(contentUrl(path), {
      method: "PUT",
      body: JSON.stringify(body)
    });
    if (response.ok) return { document: nextDocument, commit: data.commit?.sha || null };
    lastError = new Error(data.message || `GitHub write failed (${response.status}).`);
    if (![409, 422].includes(response.status)) throw lastError;
  }
  throw new Error(`Question-bank update conflicted repeatedly. Refresh the bank and retry. ${lastError?.message || ""}`);
}

export function questionBankPath() {
  return process.env.GITHUB_BANK_PATH || "data/question-bank.json";
}
