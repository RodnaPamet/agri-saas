/**
 * The built-in default for `AI_BASE_URL`: a local Ollama server.
 *
 * It is the documented DEVELOPMENT backend (`docker-compose.yml` runs Ollama on
 * 11434, and `.env.example` sets no URL), so local dev works with no
 * configuration. In PRODUCTION nothing listens there, so an embedding URL that
 * is still this default means no embedding backend has been configured:
 * `embeddingBackendConfigured()` in `src/app-layer/ai/provider/index.ts` reads
 * it that way, and retrieval then skips the embedding call (owner decision
 * 2026-12-18).
 *
 * It lives in a module of its own, not in `src/env.ts`, because tests replace
 * `@/env` wholesale with `{ env: {...} }`: a constant exported from there would
 * read `undefined` in every one of them. The schema in `src/env.ts` keeps the
 * same URL as a LITERAL (the env-defaults guard reads literals), and
 * `tests/unit/ai-provider.test.ts` holds the two equal.
 */
export const DEFAULT_AI_BASE_URL = 'http://localhost:11434/v1';
