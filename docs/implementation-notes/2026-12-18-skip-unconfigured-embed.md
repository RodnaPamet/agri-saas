# 2026-12-18 — Skip the embedding call when no embedding backend is configured (roadmap A4)

**Commit:** see the `claude/agri-skip-unconfigured-embed` branch. Owner decision 2026-12-18.

## Design

Production has no embedding backend. Read on the VM by variable name only:
- `AI_BACKEND` and `ANTHROPIC_API_KEY` are set;
- `AI_BASE_URL`, `AI_EMBED_BACKEND`, `AI_EMBED_BASE_URL` and `AI_EMBED_API_KEY` are absent.

So `getEmbeddingProvider()` resolved to the zod default `http://localhost:11434/v1`, where nothing listens on the VM.
As a result every knowledge-base question:
1. read the embedding cache;
2. passed the AI spend gate;
3. dialled the dead URL, which failed after about 1.3 s;
4. logged `rag retrieve: embedding provider unavailable` as a WARN;
5. was then answered by the keyword branch.

The answer was right, but it cost 1.3 s per question, plus a WARN that sent an operator to debug a backend nobody had
configured.

`embeddingBackendConfigured()` (in `src/app-layer/ai/provider/index.ts`, beside `getEmbeddingProvider()`) answers
"is there anything to embed with". It returns true when any of these holds:
- `AI_EMBED_BASE_URL` is set;
- `AI_BASE_URL` differs from the built-in default;
- the process is not production.

`retrieve()` asks it before the embedding block. When it is false, retrieve reads no cache, makes no spend check and
no call, and leaves `queryVector` null, which is the same state the existing degradation reaches. It logs one `info`
line per process: `rag retrieve: embeddings not configured, keyword-only search`.

The keyword branch then answers exactly as before. A backend that IS configured and fails still goes through the
existing catch: it still degrades to keyword-only with its WARN, and a spend refusal still propagates (#2666).

## Files

| File | Role |
| --- | --- |
| `src/lib/ai-base-url.ts` | `DEFAULT_AI_BASE_URL`, the one copy of the default URL |
| `src/env.ts` | the embedding comment says what unset now means; `AI_BASE_URL`'s default stays a literal |
| `src/app-layer/ai/provider/index.ts` | `embeddingBackendConfigured()` |
| `src/app-layer/ai/rag/retrieve.ts` | skip before the embedding block; the once-per-process line |
| `deploy/env.prod.example` | unset means no call in production; the localhost-Ollama note |
| `tests/unit/rag-retrieve.test.ts` | the skip, the keyword answer surviving it, one line per process, a control |
| `tests/unit/ai-provider.test.ts` | the predicate in production, development and test |

## Decisions

- **Configuration, not a circuit breaker.** A negative cache after a failed call would also have removed the cost,
  and would recover on its own if a backend came up. But the owner's question was about the case where nothing is
  configured, and a breaker would still pay the first failure in every process and window, and still log it. A
  backend that becomes reachable gets configured, and that is a deploy.
- **"Differs from the default", not "was set".** `env.AI_BASE_URL` always holds a value (the zod default), so the
  validated env cannot say whether an operator set it. Raw `process.env` is banned in `src/`. Comparing against the
  default is the reading available.
  - The cost: a production deploy that really runs Ollama on localhost:11434 now reads as unconfigured until it
    names that URL in `AI_EMBED_BASE_URL`. One deployment exists, and it has no Ollama.
  - `deploy/env.prod.example` says so.
- **Development and test are always "configured".** The built-in default is the documented dev backend
  (`docker-compose.yml` runs Ollama on 11434), and the retrieval suites exercise the embedding path. A wrong `false`
  there would silently switch off vector search for every developer.
- **The constant lives in its own module, and the schema keeps its literal.** Tests replace `@/env` wholesale with
  `{ env: {...} }`, so a constant exported from `env.ts` would read `undefined` in every one of them.
  - Using the constant as the schema's default was tried first, and `env-defaults-reach-the-tests` refused it: that
    guard reads literal defaults to compare them with the test env's mirror.
  - So the URL is written twice, and `tests/unit/ai-provider.test.ts` holds the two equal.
- **The embed-chunks job is untouched.** Its docblock makes it fail loudly so tenant chunks are never left silently
  un-embedded. Whether it should skip too is a different question, and was not asked.
- **No cache read either.** A cached vector cannot exist without a backend that produced it, and reading Redis for a
  key nobody can have written is work with no possible result.
