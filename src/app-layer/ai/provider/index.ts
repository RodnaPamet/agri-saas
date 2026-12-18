/**
 * Swappable AI provider — factory.
 *
 * `getAiProvider()` reads the AI_* env contract (via src/env.ts — never
 * raw process.env) and returns ONE provider configured for the chosen
 * COMPLETION backend. Local dev defaults to Ollama (qwen3:1.7b at
 * http://localhost:11434/v1, key 'ollama') so it runs with zero config
 * at zero API cost; prod swaps the backend purely by setting AI_BASE_URL
 * / AI_API_KEY / AI_MODEL (+ optional AI_BACKEND, including 'claude' for
 * the native Anthropic Messages API).
 *
 * Backend inference: when AI_BACKEND is the default 'ollama' but the base
 * URL points elsewhere (openrouter.ai / groq / together), the backend is
 * inferred from the host so the capability map matches the real backend.
 *
 * `getEmbeddingProvider()` (below) is a SEPARATE seam for RAG
 * ingestion/retrieval — Anthropic has no embeddings endpoint, so the
 * embedding role must resolve independently of AI_BACKEND, otherwise
 * `AI_BACKEND=claude` would silently disable embeddings. See its doc
 * comment + the AI_EMBED_* vars in src/env.ts.
 */
import { env } from '@/env';
import { DEFAULT_AI_BASE_URL } from '@/lib/ai-base-url';
import { EMBED_DIM } from '@/lib/db/embeddings';
import { OpenAiCompatibleProvider, AiProviderError, sendsEmbedDimensions } from './openai-compatible-provider';
import { ClaudeProvider } from './claude-provider';
import type { AiBackend, AiProvider, EmbeddingCacheIdentity } from './types';

/** Infer the backend from a base-URL host when not set explicitly. */
export function inferBackend(baseURL: string): AiBackend {
    let host: string;
    try {
        host = new URL(baseURL).hostname.toLowerCase();
    } catch {
        return 'openai-compatible';
    }
    // Exact host OR a subdomain of it — NOT a substring match (a substring
    // check would treat e.g. `evilgroq.com` / `groq.com.attacker.net` as Groq;
    // CodeQL's js/incomplete-url-substring-sanitization flags that).
    const isHost = (domain: string) => host === domain || host.endsWith(`.${domain}`);
    if (isHost('openrouter.ai')) return 'openrouter';
    if (isHost('groq.com')) return 'groq';
    if (isHost('together.ai') || isHost('together.xyz')) return 'together';
    if (host === 'localhost' || host === '127.0.0.1' || isHost('ollama')) return 'ollama';
    return 'openai-compatible';
}

/**
 * Resolve the configured backend. An explicitly-set AI_BACKEND (anything
 * other than the schema default 'ollama') wins; otherwise infer from the
 * base URL so a hosted base URL with the default backend still maps right.
 */
function resolveBackend(): AiBackend {
    const explicit = env.AI_BACKEND;
    const inferred = inferBackend(env.AI_BASE_URL);
    // 'ollama' is the schema default — treat it as "unset" so a hosted
    // AI_BASE_URL is honoured. Any other explicit value is respected.
    if (explicit !== 'ollama') {
        // 'openai-compatible' is a deliberate generic choice — prefer a
        // sharper inference when the host is recognisable.
        if (explicit === 'openai-compatible' && inferred !== 'openai-compatible') return inferred;
        return explicit;
    }
    return inferred;
}

/**
 * Build the configured provider from env. When `AI_BACKEND='claude'`
 * the native `ClaudeProvider` (Anthropic Messages API) is returned,
 * authenticated with `ANTHROPIC_API_KEY`; every other backend resolves
 * to the single `OpenAiCompatibleProvider`.
 *
 * NOTE: this is the COMPLETION provider. Anthropic exposes no
 * embeddings endpoint, so `ClaudeProvider.embed()` always throws — RAG
 * ingestion (`embed-chunks` job) and retrieval (`rag/retrieve.ts`) MUST
 * call `getEmbeddingProvider()` below instead, never this function, so
 * choosing Claude for completions can never disable embeddings.
 */
export function getAiProvider(): AiProvider {
    if (env.AI_BACKEND === 'claude') {
        const apiKey = env.ANTHROPIC_API_KEY;
        if (!apiKey) {
            throw new AiProviderError(
                'claude',
                'AI_BACKEND=claude requires ANTHROPIC_API_KEY to be set.',
            );
        }
        return new ClaudeProvider({
            apiKey,
            model: env.AI_MODEL,
            baseURL: env.ANTHROPIC_BASE_URL,
        });
    }

    return new OpenAiCompatibleProvider({
        backend: resolveBackend(),
        baseURL: env.AI_BASE_URL,
        apiKey: env.AI_API_KEY,
        model: env.AI_MODEL,
        embedModel: env.AI_EMBED_MODEL,
    });
}

/**
 * Resolve the configured EMBEDDING backend — same "explicit wins,
 * otherwise infer from the host" rule as `resolveBackend()`, but over
 * the embed-specific base URL and NEVER over `AI_BACKEND`/`AI_BASE_URL`
 * (that would re-couple the two roles this split exists to separate).
 */
function resolveEmbedBackend(baseURL: string): AiBackend {
    const explicit = env.AI_EMBED_BACKEND;
    if (!explicit) return inferBackend(baseURL);
    const inferred = inferBackend(baseURL);
    if (explicit === 'openai-compatible' && inferred !== 'openai-compatible') return inferred;
    return explicit;
}

/**
 * Build the EMBEDDING provider from env — resolved INDEPENDENTLY of
 * `AI_BACKEND` / `getAiProvider()`. Anthropic has no embeddings
 * endpoint, so if this reused the completion provider, setting
 * `AI_BACKEND=claude` for better completions would silently disable
 * RAG retrieval — the exact bug this seam exists to prevent.
 *
 * Always returns an `OpenAiCompatibleProvider`; there is no "claude"
 * branch here. `AI_EMBED_BACKEND` / `AI_EMBED_BASE_URL` /
 * `AI_EMBED_API_KEY` let an operator point embeddings at a dedicated
 * hosted, OpenAI-compatible embedding API (Option B — see
 * deploy/env.prod.example); left unset, each falls back to the
 * completion path's equivalent (`AI_BASE_URL` / `AI_API_KEY`), so
 * local dev's Ollama-serves-both default keeps working unmodified.
 */
export function getEmbeddingProvider(): AiProvider {
    const baseURL = env.AI_EMBED_BASE_URL ?? env.AI_BASE_URL;
    return new OpenAiCompatibleProvider({
        backend: resolveEmbedBackend(baseURL),
        baseURL,
        apiKey: env.AI_EMBED_API_KEY ?? env.AI_API_KEY,
        model: env.AI_MODEL,
        embedModel: env.AI_EMBED_MODEL,
        // The stored width. Checked on every answer, and sent as `dimensions`
        // only to OpenAI (`sendsEmbedDimensions`), which is how
        // text-embedding-3-small fits the vector(768) column (2026-12-18).
        embedDimensions: EMBED_DIM,
    });
}

/**
 * Everything that decides which vector a given text embeds to, for the
 * embedding CACHE key (`src/lib/cache/ai-cache.ts`).
 *
 * The cache is global and long-lived (30 days by default), and it used to be
 * keyed on the model NAME alone. With two backends to compare that is not
 * enough: the same text under another prefix or another requested width is a
 * different vector, and serving one backend's cached query vector to the
 * other's stored vectors is a similarity between two unrelated spaces, which
 * fails nothing and returns noise. So the key carries the backend, the model,
 * the requested width (`null` when the backend is not asked for one) and the
 * QUERY prefix — the cache holds query vectors only; passages are never
 * cached.
 */
export function embeddingCacheIdentity(): EmbeddingCacheIdentity {
    const backend = resolveEmbedBackend(env.AI_EMBED_BASE_URL ?? env.AI_BASE_URL);
    return {
        backend,
        model: env.AI_EMBED_MODEL,
        dimensions: sendsEmbedDimensions(backend) ? EMBED_DIM : null,
        queryPrefix: env.AI_EMBED_QUERY_PREFIX ?? '',
    };
}

/**
 * The text an embedding model is actually given — the configured prefix,
 * then the text.
 *
 * Some models are trained with an instruction prefix and embed noticeably
 * worse without it: multilingual-e5 expects `query: ` on a search query and
 * `passage: ` on a stored passage. Others (nomic-embed-text as this repo has
 * always called it, OpenAI's text-embedding-3) take none. So both prefixes are
 * configuration, `AI_EMBED_QUERY_PREFIX` and `AI_EMBED_PASSAGE_PREFIX`, and
 * empty by default — which leaves every existing configuration's input
 * byte-for-byte unchanged.
 *
 * One separating space is guaranteed: a prefix that does not already end in
 * whitespace gets one. Every known convention ends `: ` and env files are a
 * poor carrier for a trailing space (Compose trims an unquoted value), so
 * `query:` and `query: ` both reach the model as `query: <text>`.
 *
 * Exactly ONE caller per side, held by
 * tests/guards/embedding-prefix-sides.test.ts: the query side is
 * `rag/retrieve.ts`, the passage side every ingest path.
 */
export function withEmbeddingPrefix(prefix: string, text: string): string {
    if (prefix.length === 0) return text;
    return /\s$/.test(prefix) ? `${prefix}${text}` : `${prefix} ${text}`;
}

/** Search queries, as the embedding model should see them. */
export function asEmbeddingQueries(texts: readonly string[]): string[] {
    const prefix = env.AI_EMBED_QUERY_PREFIX ?? '';
    return texts.map((t) => withEmbeddingPrefix(prefix, t));
}

/** Stored passages (knowledge chunks), as the embedding model should see them. */
export function asEmbeddingPassages(texts: readonly string[]): string[] {
    const prefix = env.AI_EMBED_PASSAGE_PREFIX ?? '';
    return texts.map((t) => withEmbeddingPrefix(prefix, t));
}

/**
 * Is an embedding backend configured at all? (Owner decision 2026-12-18.)
 *
 * True when ANY of these holds:
 *   - `AI_EMBED_BASE_URL` is set — a dedicated embedding host;
 *   - `AI_BASE_URL` is not the built-in default — the completion host serves
 *     embeddings too (a self-hosted Ollama elsewhere, OpenRouter, …);
 *   - the process is not production — the built-in default IS the documented
 *     dev backend (`docker-compose.yml` runs Ollama on 11434), and the test
 *     suites exercise the embedding path.
 *
 * So it is false only in PRODUCTION with both URLs at their defaults: nothing
 * listens on the default there, and the call could only fail. Measured on
 * 2026-12-18, that failure cost every knowledge-base question about 1.3 s and
 * a WARN blaming an embedding backend nobody had configured, before the
 * keyword branch answered anyway. `retrieve()` asks this first and skips the
 * call.
 *
 * `env.AI_BASE_URL` always holds a value (the zod default), so "was it set?"
 * is read as "does it differ from the default". The one cost: a production
 * deployment that really runs Ollama on localhost:11434 must name it in
 * `AI_EMBED_BASE_URL` (deploy/env.prod.example says so).
 */
export function embeddingBackendConfigured(): boolean {
    if (env.AI_EMBED_BASE_URL) return true;
    if (env.AI_BASE_URL !== DEFAULT_AI_BASE_URL) return true;
    return env.NODE_ENV !== 'production';
}

export { OpenAiCompatibleProvider, CAPABILITIES, AiProviderError, sendsEmbedDimensions } from './openai-compatible-provider';
export { ClaudeProvider, DEFAULT_CLAUDE_MODEL } from './claude-provider';
export type {
    AiBackend,
    AiCapabilities,
    AiProvider,
    AiMessage,
    AiRole,
    AiToolDef,
    AiToolCall,
    AiCompleteOptions,
    AiCompletion,
    AiEmbedOptions,
    AiEmbedding,
    AiHealth,
    EmbeddingCacheIdentity,
    OpenAiCompatibleConfig,
} from './types';
