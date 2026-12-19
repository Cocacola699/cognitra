# Cognitra

Cognitra is an experimental cognitive practice application. Generated items are unvalidated educational practice material; they do not establish IQ, diagnosis, or population standing.

## Shared practice question sets

Practice sets are shared by configuration for seven days. The cache key includes age in completed years, age band, selected domain, question count, the difficulty policy, prompt version, and configured model. Matching users receive the same item set until its original expiry; a cache hit does not extend the week. A miss first uses enough human-reviewed bank items when available, then uses the configured Groq model when the bank cannot fill the set.

Generated practice items remain outside the reviewed question bank. They keep an `unvalidated` status, are scored only as raw practice performance, and are never used for IQ or diagnostic claims. Answer keys and rationales in new cache documents are encrypted with `CREATOR_SESSION_SECRET`; the browser receives neither.

## Vercel configuration

Set these values in the Vercel project settings. Do not commit them or paste them into chat.

| Variable | Required value |
| --- | --- |
| `GITHUB_TOKEN` | GitHub token with Contents read/write permission for the configured repository |
| `GITHUB_OWNER` | Repository owner |
| `GITHUB_REPO` | Repository name |
| `GITHUB_BRANCH` | Storage branch, normally `main` |
| `GITHUB_BANK_PATH` | Bank JSON path, normally `data/question-bank.json` |
| `CREATOR_SESSION_SECRET` | Stable random secret, at least 32 characters; protects sessions and stored answer keys |
| `GROQ_API_KEY` | Nonempty Groq API key for generation on cache misses |
| `GROQ_MODEL` | Model identifier supported by the Groq account |
| `CREATOR_PASSWORD` | Creator Studio password |

The connected production project currently has empty values for `GITHUB_TOKEN`, `CREATOR_SESSION_SECRET`, `GROQ_API_KEY`, and `CREATOR_PASSWORD`. Until those are filled, GitHub persistence, assessment sessions, cache misses, and Creator Studio login cannot work. Existing non-secret repository settings are present.
