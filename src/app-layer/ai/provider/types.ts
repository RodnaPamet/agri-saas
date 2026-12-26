/**
 * Swappable AI provider — types.
 *
 * A thin, backend-agnostic completion surface. ONE implementation
 * (OpenAiCompatibleProvider) is backed by the `openai` SDK and serves
 * Ollama (local dev) / OpenRouter / Groq / Together — they differ only
 * by base URL + key + model (+ a capability map). The interface stays
 * minimal and fully typed: no `any`, structured output via Zod
 * generics, tool calls + streaming as opt-in options.
 */
import type { ZodType } from 'zod';

// ─── Backends ───

/**
 * The backends an `AiProvider` instance can be configured for.
 *
 * All but `claude` are OpenAI-compatible (served by `OpenAiCompatibleProvider`);
 * `openai-compatible` is a generic catch-all for any other host speaking
 * the same shape. `claude` is the native Anthropic Messages-API backend,
 * served by `ClaudeProvider` (NOT the OpenAI-compat shim).
 *
 * `openai` (OpenAI's own API) and `tei` (HuggingFace Text Embeddings
 * Inference) are EMBEDDING backends: `AI_EMBED_BACKEND` accepts them and
 * `AI_BACKEND` does not, so no completion is ever routed to either. They are
 * named explicitly, never inferred from a host, so adding them changed no
 * existing configuration (2026-12-18).
 */
export type AiBackend =
    | 'ollama'
    | 'openrouter'
    | 'groq'
    | 'together'
    | 'openai-compatible'
    | 'openai'
    | 'tei'
    | 'claude';

/** What a given backend can do. Drives the structured-output path. */
export interface AiCapabilities {
    /** Backend honours `response_format: { type: 'json_schema' }`. */
    jsonSchema: boolean;
    /** Backend supports OpenAI function/tool calling. */
    tools: boolean;
    /** Backend supports streamed chat completions. */
    streaming: boolean;
    /** Backend exposes an OpenAI-compatible `/embeddings` endpoint. */
    embeddings: boolean;
}

// ─── Messages ───

export type AiRole = 'system' | 'user' | 'assistant' | 'tool';

export interface AiMessage {
    role: AiRole;
    content: string;
    /** Present on `tool` messages — the id of the tool call being answered. */
    toolCallId?: string;
    /** Optional name (tool name on a `tool` message). */
    name?: string;
    /**
     * The tool calls an ASSISTANT message made — required, not decorative.
     *
     * Anthropic rejects a `tool_result` whose `tool_use` is not in the
     * preceding message:
     *
     *     messages.0.content.2: unexpected `tool_use_id` found in
     *     `tool_result` blocks … Each `tool_result` block must have a
     *     corresponding `tool_use` block in the previous message.
     *
     * Until this field existed the shape could not be expressed: `content` is
     * a string, so a caller could push the RESULTS and never the CALLS. The
     * assistant tool loop did exactly that and failed 100% of questions the
     * moment it reached a real provider — for every model, since the request
     * was malformed before any model saw it.
     */
    toolCalls?: readonly AiToolCall[];
}

// ─── Tools ───

export interface AiToolDef {
    /** Tool name the model calls. */
    name: string;
    /** Human/model-readable description of what the tool does. */
    description?: string;
    /** JSON-Schema object describing the tool's parameters. */
    parameters: Record<string, unknown>;
}

export interface AiToolCall {
    id: string;
    name: string;
    /** Raw JSON-string arguments emitted by the model. */
    arguments: string;
}

// ─── Completion request / response ───

export interface AiCompleteOptions<T = unknown> {
    messages: AiMessage[];
    /**
     * When set, structured output: the response is parsed as JSON and
     * validated against this Zod schema; `parsed` carries the typed value.
     */
    schema?: ZodType<T>;
    /** Name for the json_schema response format (defaults to 'response'). */
    schemaName?: string;
    /** Function/tool calling — passed through to the backend. */
    tools?: AiToolDef[];
    /** Opt into streaming — `complete()` returns once the stream drains. */
    stream?: boolean;
    /**
     * Incremental text, as the PROVIDER produces it — #2670 item 4.
     *
     * Read by the provider, not by a usecase. The text handed over is RAW:
     * for an external backend it still carries the redaction placeholders
     * `completeWithRouting` rehydrates afterwards, so a caller must not put
     * it in front of a person. Use `onTextProgress` for that.
     *
     * Must not throw. It runs inside the provider's `for await` over the
     * event stream, so an exception there aborts the model call.
     */
    onTextDelta?: (delta: string) => void;
    /**
     * Incremental text, REHYDRATED and cumulative — the one a caller wants.
     *
     * Read by `completeWithRouting`, which accumulates the provider's raw
     * deltas, rehydrates the accumulation when the backend is external, and
     * calls this with the ABSOLUTE text so far. Cumulative rather than
     * incremental because a redaction placeholder can straddle a delta
     * boundary, so only the accumulation is safe to rehydrate.
     *
     * Setting it implies `stream: true`.
     *
     * A retry starts the text again, so the value can get SHORTER than a
     * previous call. `createPrefixReleaser().observe()` treats that as a
     * restart; a caller rolling its own must do the same or it will release
     * the same sentences twice.
     */
    onTextProgress?: (cumulative: string) => void;
    /**
     * Sampling temperature (provider default when unset).
     *
     * **IGNORED by the Claude provider.** Anthropic API version `2026-10-21`
     * — which `@anthropic-ai/sdk` v1 pins in its `anthropic-version` header —
     * removed `temperature`, `top_p` and `top_k` from the Messages API
     * entirely; they are absent from the SDK's types, and there is no
     * replacement field to forward this to. `ClaudeProvider` therefore drops
     * it rather than sending a parameter the API would reject.
     *
     * It is still honoured by `OpenAiCompatibleProvider`, which is why the
     * option stays on this shared type instead of being deleted.
     *
     * So a caller setting this gets different behaviour per provider. That is
     * stated here because the alternative — a field that looks universal and
     * silently does nothing on one backend — is the failure this comment
     * exists to prevent. See `tests/guards/anthropic-sampling-params-are-gone.test.ts`.
     */
    temperature?: number;
    /** Max completion tokens. */
    maxTokens?: number;
    /** Per-call model override (defaults to the configured model). */
    model?: string;
    /**
     * Optional abort signal. When provided, the provider threads it to
     * the underlying SDK request so an upstream completion / stream is
     * cancelled when the signal fires (client disconnect, routing
     * timeout). Provider-agnostic — honoured by both backends.
     */
    signal?: AbortSignal;
    /**
     * Is this answer fit to keep in the response cache? Read by
     * `completeWithRouting` and ignored by the providers.
     *
     * A caller that checks an answer AFTER the call and refuses some must say
     * so here, or a refused answer is cached and every press for the next hour
     * is answered with it without reaching the model (#3787: two refusals
     * blocked «Обясни» for an hour while the screen said «опитайте след
     * малко»). A cached answer this refuses is ignored on the way out too.
     */
    // Method syntax on purpose: a property typed `(c: AiCompletion<T>) => …`
    // makes the options invariant in T, and every `AiCompleteOptions<T>` →
    // `AiCompleteOptions<unknown>` hand-off (cache, providers) stops compiling.
    cacheIf?(completion: AiCompletion<T>): boolean;
    /**
     * MEASUREMENT ONLY: told once, on success, which model answered (a failover
     * answers with another one than the route's first) and whether the answer
     * came from the response cache. For a cached answer the model is the key it
     * is filed under, the route's first. `usage` is that call's tokens, so a run
     * can add up what it spent. Read by `completeWithRouting`, ignored
     * by the providers; only the answer-grading eval passes it.
     */
    onAnswered?(by: { model: string; cacheHit: boolean; usage: AiUsage | undefined }): void;

    // ── Guardrail hints (feat/ai-guardrails) ─────────────────────────
    // Consumed by `completeWithRouting`, ignored by the providers. All
    // optional — existing callers are unaffected.

    /**
     * Mark this request as handling sensitive content. Combined with PII
     * detection, it biases routing toward a LOCAL backend (ollama) when
     * one is configured — "prefer local for sensitive content".
     */
    sensitive?: boolean;
    /**
     * Extra exact spans (contract terms / identifiers) the caller knows
     * are sensitive — redacted before any EXTERNAL provider call.
     */
    sensitiveTerms?: string[];
    /**
     * Citations to fold into the immutable AI_COMPLETION audit entry.
     * Opaque to routing — passed straight through to the audit detailsJson.
     */
    citations?: unknown;
}

/**
 * Token usage for one completion. Drives the per-tenant token budget
 * ledger (`AiUsageEvent`) + the cost estimate. When the backend SDK did
 * NOT return usage, the provider fills these from a char/4 estimate and
 * sets `estimated:true` so downstream consumers know the numbers are
 * approximate.
 */
export interface AiUsage {
    /**
     * Prompt tokens charged at the FULL input rate.
     *
     * For Anthropic this EXCLUDES anything served from or written to the
     * prompt cache — the SDK reports those separately and `input_tokens` is
     * the remainder. For an OpenAI-compatible host `prompt_tokens` INCLUDES
     * the cached portion, so this field is reduced by `cacheReadTokens` to
     * keep one meaning across providers (#2669).
     *
     * One meaning matters because `cost.ts` multiplies this by the input rate
     * and `assertAiBudget` sums it against `PLAN_LIMITS[plan].ai_tokens`. Two
     * providers disagreeing about whether a number includes its own subset is
     * how a cost model goes quietly wrong.
     */
    promptTokens: number;
    completionTokens: number;
    /**
     * `promptTokens + completionTokens`, and so also full-rate only. This is
     * the figure the monthly budget sums, and cached prompt tokens are left out
     * of it on purpose: they are the assistant's own fixed prefix, the same for
     * every farm, and the budget's size was derived without them. What they
     * cost is in `costMicros`.
     */
    totalTokens: number;
    /**
     * Prompt tokens served FROM the cache, billed at ~0.1× (#2669).
     *
     * `undefined` means the provider reported nothing — which is NOT the same
     * as zero, and the difference is the whole point of this field. Zero means
     * "asked and told: no cache hit"; undefined means "we cannot tell". Prompt
     * caching was silently off once after a rename mangled `cache_control` and
     * the API ignored the unknown field, and the only reason that was
     * survivable is that nothing depended on it. Something does now.
     */
    cacheReadTokens?: number;
    /** Prompt tokens WRITTEN to the cache, billed at ~1.25× (#2669). */
    cacheWriteTokens?: number;
    /** True when the counts are an estimate (SDK returned no usage). */
    estimated?: boolean;
}

export interface AiCompletion<T = unknown> {
    /** Full assistant text (assembled from stream chunks when streaming). */
    text: string;
    /** Present when `schema` was supplied and validation succeeded. */
    parsed?: T;
    /** Present when the model emitted tool calls. */
    toolCalls?: AiToolCall[];
    /**
     * Token usage for the call. Always populated by both providers —
     * actual when the SDK reports it, otherwise estimated (char/4) with
     * `usage.estimated === true`.
     */
    usage?: AiUsage;
}

/** Result of a non-throwing backend probe. */
export interface AiHealth {
    /** The probe itself succeeded (backend reachable + responded). */
    ok: boolean;
    /** The configured model id. */
    model: string;
    /** Configured model is present in the backend's model list. */
    modelAvailable: boolean;
    /** Optional human-readable detail (error summary on failure). */
    detail?: string;
}

// ─── Embeddings ───

export interface AiEmbedOptions {
    /** Texts to embed (one vector returned per input, order-preserved). */
    texts: string[];
    /** Per-call embedding-model override (defaults to the configured embed model). */
    model?: string;
    /**
     * Per-request deadline in milliseconds. When set, each request gets this
     * timeout and NO retries. Retrieval sets it, because an advisor question
     * waits on the query embedding and falls back to keyword search when it
     * fails; without a deadline the SDK default (10 minutes, 2 retries) would
     * hold the question behind a hung embedding server. The `embed-chunks` job
     * sets a long one; the operator-run corpus ingest leaves it unset.
     */
    timeoutMs?: number;
}

/** One embedding result — the source text paired with its vector. */
export interface AiEmbedding {
    text: string;
    vector: number[];
}

// ─── Provider ───

export interface AiProvider {
    /** The backend this provider instance is configured for. */
    readonly backend: AiBackend;
    /** Structured / tool / streaming completion. */
    complete<T = unknown>(opts: AiCompleteOptions<T>): Promise<AiCompletion<T>>;
    /**
     * Embed one or more texts. Returns one `{ text, vector }` per input,
     * in the same order. Used by the RAG ingestion + retrieval paths.
     */
    embed(opts: AiEmbedOptions): Promise<AiEmbedding[]>;
    /** Non-throwing backend probe (model availability + reachability). */
    health(): Promise<AiHealth>;
}

/**
 * What decides the vector a query embeds to — the embedding cache's key
 * (`embeddingCacheIdentity()` in ./index.ts says why each part is there).
 * `dimensions` is the width REQUESTED of the backend, `null` when none is;
 * `revision` is `AI_EMBED_REVISION`, `null` when it is not set.
 */
export interface EmbeddingCacheIdentity {
    backend: AiBackend;
    model: string;
    dimensions: number | null;
    queryPrefix: string;
    revision: string | null;
}

/** Construction config for the OpenAI-compatible provider. */
export interface OpenAiCompatibleConfig {
    backend: AiBackend;
    baseURL: string;
    apiKey: string;
    model: string;
    /** Embedding model id (defaults handled by the factory via env). */
    embedModel?: string;
    /**
     * The vector width the caller stores (`EMBED_DIM`, the `vector(768)`
     * column). When set, every returned vector is CHECKED against it and a
     * wrong width throws; it is SENT as the request's `dimensions` only to a
     * backend that is OpenAI's own API (`sendsEmbedDimensions`) — another host
     * may reject the parameter or ignore it.
     */
    embedDimensions?: number;
}
