/**
 * Which embedding backend is configured, read from env alone.
 *
 * Its own module so `/api/readyz` can ask without loading the provider SDKs
 * `./index` imports. `./index` re-exports what its callers have always used.
 */
import { env } from '@/env';
import { DEFAULT_AI_BASE_URL } from '@/lib/ai-base-url';
import type { AiBackend } from './types';

/** Where embeddings are asked for: the dedicated host, else the completion one. */
export function embeddingBaseUrl(): string {
    return env.AI_EMBED_BASE_URL ?? env.AI_BASE_URL;
}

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
 * Resolve the configured EMBEDDING backend — same "explicit wins,
 * otherwise infer from the host" rule as `resolveBackend()`, but over
 * the embed-specific base URL and NEVER over `AI_BACKEND`/`AI_BASE_URL`
 * (that would re-couple the two roles this split exists to separate).
 */
export function resolveEmbedBackend(baseURL: string): AiBackend {
    const explicit = env.AI_EMBED_BACKEND;
    if (!explicit) return inferBackend(baseURL);
    const inferred = inferBackend(baseURL);
    if (explicit === 'openai-compatible' && inferred !== 'openai-compatible') return inferred;
    return explicit;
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
