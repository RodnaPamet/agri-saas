# AI data flow, redaction & egress (feat/ai-guardrails)

This document is the operator-facing map of **what data leaves the box**
when the AI subsystem runs a completion or an embedding, what is redacted
before it leaves, and the "prefer local for sensitive content" routing
policy. It is the privacy contract for the AI guardrails epic.

## Per-backend egress table

`completeWithRouting` resolves a task to a backend (see
`src/app-layer/ai/routing.ts`). The resolved backend determines whether
data leaves the box and whether PII redaction runs.

| Backend | Class | Provider / host | Leaves the box? | Redacted before egress |
|---|---|---|---|---|
| `ollama` | LOCAL | self-hosted Ollama (localhost) | **No** — stays on the box | n/a (no egress) |
| `claude` | EXTERNAL | Anthropic Messages API | Yes (Anthropic) | **Yes** |

**Those are the only two a route may name.** A person agrees to one named
provider (`AI_PROVIDER_NAME` in `src/lib/legal/ai-consent.ts`), so a routed
prompt goes to Anthropic or stays on the operator's own machine, and a chain
fails over to another Claude model rather than to another company. The table's
type (`AiRouteBackend`) refuses anything else at compile time. The `ollama`
target takes its address from `AI_BASE_URL`, and `providerForTarget` skips it
unless that is a host on the operator's own machine or network (`isOwnHostUrl`):
pointed at a hosted endpoint it is not used at all.

**Dictation is not in this table** because it does not go through
`completeWithRouting`. A farm can turn it off. The AI voice, off until a farm turns it
on, sends the text of an answer to the same company. Dictation sends a recording
and the farm's names to Google Speech-to-Text in the EU, unredacted: the names
are what the list is for. It has its own agreement, `src/lib/legal/voice-consent.ts`.

"EXTERNAL" means the prompt content is transmitted off-box to a hosted
third party. "LOCAL" means it never leaves the operator's infrastructure.

## Embeddings — a separate role, self-hosted in production

Embeddings (RAG ingestion and the search query) are resolved by
`getEmbeddingProvider()` from the `AI_EMBED_*` variables, independently of
the completion backend above, and they do NOT go through
`completeWithRouting`: **no redaction runs on an embedding call.** What is
sent is the chunk text being stored and the question being searched,
verbatim (with an optional instruction prefix, `AI_EMBED_QUERY_PREFIX` /
`AI_EMBED_PASSAGE_PREFIX`).

| `AI_EMBED_BACKEND` | Host | Leaves the box? |
|---|---|---|
| unset, production defaults | none — retrieval runs keyword-only and makes no call | **No** (nothing is sent) |
| `tei` | self-hosted HuggingFace Text Embeddings Inference (e.g. `intfloat/multilingual-e5-base`) | **No**, when TEI runs on the operator's own infrastructure |
| `ollama` | self-hosted Ollama | **No** |
| `openai` | OpenAI's API (`text-embedding-3-small`, asked for 768 dimensions) | **Yes** — chunk text (a tenant's own chunks included, via the `embed-chunks` job) and every search query go to OpenAI |
| `openrouter` | OpenRouter (proxies upstream embedding models) | **Yes** |

**Production (owner ruling 2026-12-21): `tei`, on the production VM.**
`intfloat/multilingual-e5-base` runs in the `tei` service of
`deploy/docker-compose.vm.yml`, on the internal Docker network, and the app
and worker reach it at `http://tei:80`. Chunk text and every search question
go to that container and nowhere else, so no text leaves the box for
embedding. The VM fetches the model weights from Hugging Face once, at the
service's first start, pinned by revision; no text is sent with that request.
The hosted `openai` option is wired but not used: choosing it would make
OpenAI an external recipient of knowledge-base text, tenants' own chunks and
farmers' questions, and would need the privacy notice and the sub-processor
list to change first.

## What is redacted before an EXTERNAL call

`src/lib/security/ai-redaction.ts::redactForExternal` replaces detected
PII with stable, reversible placeholders before the prompt is sent, and
`rehydrate` restores the real values in the model's RESPONSE so the user
sees their own data back. The round-trip is invisible to the caller.

Detected and replaced:

- **Emails** → `[EMAIL_n]`
- **Phone numbers** (≥ 7 digits) → `[PHONE_n]`
- **Precise lat/long coordinate pairs** (decimal) → `[COORD_n]`
- **Caller-supplied sensitive spans** (contract terms, identifiers passed
  via `opts.sensitiveTerms`) → `[TERM_n]`

LOCAL (`ollama`) calls skip redaction entirely — the data stays on the
box, so there is nothing to protect from egress.

The immutable `AI_COMPLETION` audit entry and the `AiUsageEvent` ledger
store **only the sha256 `promptHash`** — never the raw prompt, response,
or any PII. The `audit-redact` `SENSITIVE_PATTERNS` are extended so
`prompt` / `response` / `messages` fields are scrubbed from any audit
payload (the anchored patterns deliberately do NOT match `promptHash`).

## "Prefer local for sensitive content" policy

When a request is sensitive **and** a local backend is configured,
`completeWithRouting` biases routing to keep the data on the box. A
request is considered sensitive when **either**:

1. the caller sets `opts.sensitive === true`, **or**
2. redaction detected PII in the prompt (the redaction map is non-empty).

Precedence:

1. If sensitive **and** a local backend (`ollama`) is configured
   (`AI_BASE_URL` is a host on the operator's own machine or network), the local
   target is tried **first**, ahead of the route's natural chain.
2. Otherwise the route's natural order (primary + failover) is used.

This is **best-effort and behind the existing routing**: if the local
target hard-fails, the route's own chain of Claude models still runs
(redaction applies to those external fallbacks), so resilience is never
sacrificed for the preference.

## Caching

`src/lib/cache/ai-cache.ts` caches **deterministic** completions
(temperature ≤ 0.2, non-streaming, non-tool) and embeddings in Redis. The
cache key is a sha256 over the normalised prompt + model; the cached
VALUE is the model's answer. A COMPLETION key carries the tenant id, so one
farm's cached answer is never served to another. Cache hits charge **0
new tokens/cost** to the budget but still write the audit + usage rows
with `cacheHit: true`. When Redis is absent the cache is a transparent
no-op (provider is called every time).

An EMBEDDING entry is a search question's vector, kept for ONE HOUR
(`DEFAULT_EMBED_TTL`). Its key is a sha256 of the question together with the
backend, model, model revision and query prefix. It holds neither the question
nor who asked it, and it is shared by every farm, because the same words give
the same vector. That also means an account erasure cannot find it, which is
why it is short: until 2026-12-24 it was kept for 30 days.

## Dhenu2 A/B eval hook — LICENCE NOTE

The offline eval harness (`scripts/ai/eval/run.ts`) has an OPTIONAL,
config-driven A/B hook gated by the `AI_EVAL_AB_BACKEND` env var
(`<baseURL>|<model>`). When set, it runs the open-ended agronomy suite a
second time against that operator-supplied endpoint and reports it
side-by-side (`agronomy-open-ab`) with the default general + RAG backend.
It is **default OFF** — unset means no A/B run and CI is unaffected.

**Dhenu2-1B (KissanAI) is an agri-tuned model some operators may want to
evaluate here.** This repo does **NOT** bundle, vendor, or download any
model weights. The hook only POSTs prompts to an **operator-supplied
endpoint** the operator stands up themselves.

> **Verify the Dhenu2-1B licence before any commercial use.** Treat it as
> an operator-supplied endpoint only, never as vendored weights. Because
> the harness performs no redistribution — it merely points at a running
> endpoint — it stays compliant even if the model's licence is
> non-permissive / non-commercial. If you intend to *deploy* Dhenu2 (not
> just eval it), do your own licence review first.

## What is kept of an assistant conversation

`AssistantConversation` and its `AssistantTurn` rows hold the questions and
answers, encrypted under the farm's key, readable only by the person who asked.
They stay until that person deletes the conversation (since 2026-12-22 the
conversation and its turns are deleted at once; marker rows left by the older
delete are removed by `personal-data-retention`) or their account is erased,
and they are part of the personal-data export.
