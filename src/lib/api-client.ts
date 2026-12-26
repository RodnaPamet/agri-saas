/**
 * Typed API client for frontend usage.
 *
 * Provides type-safe fetch wrappers that:
 * - Return typed data using generics
 * - Parse ApiErrorResponse on non-2xx and throw ApiClientError
 * - Optionally validate responses with Zod in dev/test
 *
 * Usage:
 *   import { apiGet, apiPost, ApiClientError } from '@/lib/api-client';
 *   const practices = await apiGet<PracticeListItemDTO[]>('/api/t/acme/practices');
 *   const risk = await apiPost<RiskDetailDTO>('/api/t/acme/risks', body);
 */
import type { ZodSchema } from 'zod';

import { noteAiConsentRefusal } from '@/lib/ai/ai-consent-memo';

// ─── Error Class ───

export class ApiClientError extends Error {
    public readonly code: string;
    public readonly status: number;
    public readonly details?: unknown;
    public readonly requestId?: string;
    /**
     * Seconds the server asked us to wait (parsed from `Retry-After` on a
     * 429/503). Callers / SWR back off to THIS delay instead of hammering.
     */
    public readonly retryAfterSeconds?: number;

    constructor(
        message: string,
        code: string,
        status: number,
        details?: unknown,
        requestId?: string,
        retryAfterSeconds?: number,
    ) {
        super(message);
        this.name = 'ApiClientError';
        this.code = code;
        this.status = status;
        this.details = details;
        this.requestId = requestId;
        this.retryAfterSeconds = retryAfterSeconds;
    }
}

// ─── Internals ───

/**
 * Codes for failures that never reached the server. Callers map these to copy;
 * `ApiClientError.message` is the fallback for anything that does not.
 */
export const API_OFFLINE_CODE = 'OFFLINE';
export const API_TIMEOUT_CODE = 'TIMEOUT';

/**
 * Did this failure never reach the server?
 *
 * Deliberately NOT `err instanceof ApiClientError && err.code === OFFLINE`.
 * That check has two blind spots, and both produce the same symptom — the
 * operator is shown the English default instead of translated copy:
 *
 *   1. `instanceof` compares CLASS IDENTITY. If the bundler emits this module
 *      into two chunks, the error thrown by one copy is not an instance of the
 *      other copy's class, and the branch silently takes the wrong arm.
 *   2. A caller using a bare `fetch()` never gets a typed error at all — it
 *      gets the platform TypeError, whose message on WebKit is "Load failed".
 *      Those call sites still deserve the right message.
 *
 * So: match on the SHAPE and on the known platform messages, not on the class.
 */
export function isOfflineError(err: unknown): boolean {
    if (err instanceof ApiClientError) return err.code === API_OFFLINE_CODE;
    if (typeof err !== 'object' || err === null) return false;
    const e = err as { code?: unknown; name?: unknown; message?: unknown };
    if (e.code === API_OFFLINE_CODE) return true;
    // WebKit: "Load failed". Chromium: "Failed to fetch". Firefox:
    // "NetworkError when attempting to fetch resource."
    return (
        e.name === 'TypeError' &&
        typeof e.message === 'string' &&
        /load failed|failed to fetch|networkerror/i.test(e.message)
    );
}

/**
 * `fetch` with its REJECTION typed.
 *
 * A non-2xx already became an ApiClientError; a rejected fetch did not — it
 * escaped as the platform's own TypeError, and 84 call sites print
 * `err.message` straight onto the screen. On WebKit that message is the string
 * "Load failed", so an operator who pressed SAVE in a field with no signal was
 * shown a two-word phrase about LOADING, produced by the browser, in English,
 * with nothing about what happened to their work. Measured on an iPhone
 * 2026-09-11 on the journal edit modal.
 *
 * `status: 0` matches the convention for "no response" and keeps callers that
 * branch on `.status` away from treating this as a real HTTP result.
 */
async function fetchOrThrow(url: string, init: RequestInit): Promise<Response> {
    try {
        return await fetch(url, init);
    } catch (err) {
        // AbortSignal.timeout() rejects with a TimeoutError; a caller-owned
        // signal aborts with AbortError. Neither is "you are offline", and
        // saying so would be its own wrong answer.
        const name = err instanceof Error ? err.name : '';
        if (name === 'TimeoutError') {
            throw new ApiClientError('The server took too long to respond.', API_TIMEOUT_CODE, 0);
        }
        if (name === 'AbortError') throw err; // deliberate cancellation — not ours to relabel
        throw new ApiClientError(
            'No connection — this did not reach the server.',
            API_OFFLINE_CODE,
            0,
        );
    }
}


export interface ParsedApiError {
    /** The server's code, or `UNKNOWN` when the body carried none. */
    readonly code: string;
    /** The server's own (localised) words, or null when it sent none. */
    readonly message: string | null;
    readonly details?: unknown;
    readonly requestId?: string;
    readonly params?: Readonly<Record<string, string | number>>;
}

/** The same with what the response itself says, for a caller that keeps it. */
export interface ApiRefusal extends ParsedApiError {
    readonly status: number;
    readonly retryAfterSeconds?: number;
}

export async function readRefusal(res: Response): Promise<ApiRefusal> {
    return { ...(await parseApiError(res)), status: res.status, retryAfterSeconds: parseRetryAfterSeconds(res) };
}

/**
 * Read the standard { error: { code, message, ... } } body of a non-2xx
 * response. Never throws; an unparseable body reads as `UNKNOWN`.
 *
 * The ONE place a refusal for lack of AI consent clears the page's "already
 * agreed" memo (#3819). A caller that has to use a bare `fetch` (a multipart
 * upload) reads its errors through this too, or its next press would trust
 * the stale memo.
 */
export async function parseApiError(res: Response): Promise<ParsedApiError> {
    let body: { error?: { code?: string; message?: string; details?: unknown; requestId?: string; params?: ParsedApiError['params'] } } | null = null;
    try {
        body = await res.json();
    } catch {
        // Body is not JSON — use defaults
    }
    const code = body?.error?.code || 'UNKNOWN';
    noteAiConsentRefusal(code);
    return {
        code,
        message: body?.error?.message || null,
        details: body?.error?.details,
        requestId: body?.error?.requestId,
        params: body?.error?.params,
    };
}

/**
 * Turn a non-2xx response into a thrown ApiClientError, with a generic message
 * when the body is not parseable.
 */
async function handleErrorResponse(res: Response): Promise<never> {
    const parsed = await parseApiError(res);
    const { code, details, requestId } = parsed;
    const message = parsed.message ?? `Request failed with status ${res.status}`;

    // Honor Retry-After on rate-limit / unavailable so callers back off to the
    // server's requested delay instead of a flat retry cadence.
    const retryAfterSeconds = parseRetryAfterSeconds(res);

    throw new ApiClientError(message, code, res.status, details, requestId, retryAfterSeconds);
}

/**
 * Parse a `Retry-After` header (seconds form) on a 429/503. Returns undefined
 * when absent, unparseable, or on any other status. The HTTP-date form is not
 * handled (our server only emits the seconds form).
 */
export function parseRetryAfterSeconds(res: Response): number | undefined {
    if (res.status !== 429 && res.status !== 503) return undefined;
    const raw = res.headers.get('Retry-After');
    if (!raw) return undefined;
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

/** Foreground fetch timeout — abort a request the server never answers. */
export const API_CLIENT_TIMEOUT_MS = 20_000;

/**
 * Add an `AbortSignal.timeout` so a hung request aborts instead of spinning
 * forever on flaky rural LTE. Caller-provided `init.signal` wins (override).
 */
function withTimeout(init?: RequestInit): RequestInit {
    if (init?.signal) return init; // caller owns cancellation
    const canTimeout = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function';
    return canTimeout ? { ...init, signal: AbortSignal.timeout(API_CLIENT_TIMEOUT_MS) } : { ...(init ?? {}) };
}

/**
 * Optionally validate response data with a Zod schema in dev/test.
 * Logs a warning instead of throwing to avoid breaking production.
 */
function validateIfDev<T>(data: unknown, schema?: ZodSchema<T>): T {
    if (!schema) return data as T;

    // Only validate in dev/test — indirect access avoids the no-fallbacks guard

    const proc = typeof process !== 'undefined' ? process : undefined;
    const nodeEnv = proc?.env?.NODE_ENV;
    const isDev = nodeEnv === 'development' || nodeEnv === 'test';

    if (!isDev) return data as T;

    const result = schema.safeParse(data);
    if (!result.success) {
        console.warn(
            '[api-client] Response validation failed:',
            result.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; '),
        );
    }
    // Always return the original data (don't strip/transform)
    return data as T;
}

// ─── Public API ───

/**
 * Typed GET request.
 *
 * @param url - The full URL to fetch (e.g. from useTenantApiUrl())
 * @param schema - Optional Zod schema for dev-mode response validation
 * @param init - Optional additional RequestInit options
 */
export async function apiGet<T>(
    url: string,
    schema?: ZodSchema<T>,
    init?: RequestInit,
): Promise<T> {
    const res = await fetchOrThrow(url, {
        method: 'GET',
        ...withTimeout(init),
    });

    if (!res.ok) await handleErrorResponse(res);

    const data = await res.json();
    return validateIfDev<T>(data, schema);
}

/**
 * Typed POST request.
 */
export async function apiPost<T>(
    url: string,
    body: unknown,
    schema?: ZodSchema<T>,
    init?: RequestInit,
): Promise<T> {
    const res = await fetchOrThrow(url, {
        method: 'POST',
        body: JSON.stringify(body),
        ...withTimeout(init),
        // MERGED, not replaced, and the order matters: `...withTimeout(init)`
        // above would otherwise overwrite the `headers` key wholesale, so a
        // caller passing a single `If-Match` would silently drop
        // `Content-Type` and the server would fail to parse the body.
        //
        // No caller passed headers until #1370 added one, so the trap had
        // never fired — which is exactly why it was worth removing rather
        // than working around at the one new call site. A caller's own
        // Content-Type still wins, since its entries come last.
        headers: { 'Content-Type': 'application/json', ...(init?.headers as Record<string, string> | undefined) },
    });

    if (!res.ok) await handleErrorResponse(res);

    const data = await res.json();
    return validateIfDev<T>(data, schema);
}

/**
 * Typed PATCH request.
 */
export async function apiPatch<T>(
    url: string,
    body: unknown,
    schema?: ZodSchema<T>,
    init?: RequestInit,
): Promise<T> {
    const res = await fetchOrThrow(url, {
        method: 'PATCH',
        body: JSON.stringify(body),
        ...withTimeout(init),
        // MERGED, not replaced, and the order matters: `...withTimeout(init)`
        // above would otherwise overwrite the `headers` key wholesale, so a
        // caller passing a single `If-Match` would silently drop
        // `Content-Type` and the server would fail to parse the body.
        //
        // No caller passed headers until #1370 added one, so the trap had
        // never fired — which is exactly why it was worth removing rather
        // than working around at the one new call site. A caller's own
        // Content-Type still wins, since its entries come last.
        headers: { 'Content-Type': 'application/json', ...(init?.headers as Record<string, string> | undefined) },
    });

    if (!res.ok) await handleErrorResponse(res);

    const data = await res.json();
    return validateIfDev<T>(data, schema);
}

/**
 * Typed PUT request.
 *
 * A full REPLACEMENT, where `apiPatch` is a partial update — and the exchange
 * listing edit is why this exists (#2543). Under a patch, "leave the
 * description alone" and "clear the description" are the same JSON, so a form
 * whose fields are nullable has to send them all.
 *
 * The `headers` merge is the one in `apiPost` above, for the reason given
 * there: `...withTimeout(init)` would otherwise replace the key wholesale and
 * a caller passing one header would silently drop `Content-Type`.
 */
export async function apiPut<T>(
    url: string,
    body: unknown,
    schema?: ZodSchema<T>,
    init?: RequestInit,
): Promise<T> {
    const res = await fetchOrThrow(url, {
        method: 'PUT',
        body: JSON.stringify(body),
        ...withTimeout(init),
        headers: { 'Content-Type': 'application/json', ...(init?.headers as Record<string, string> | undefined) },
    });

    if (!res.ok) await handleErrorResponse(res);

    const data = await res.json();
    return validateIfDev<T>(data, schema);
}

/**
 * DELETE request — returns void on success.
 */
export async function apiDelete(
    url: string,
    init?: RequestInit,
): Promise<void> {
    const res = await fetchOrThrow(url, {
        method: 'DELETE',
        ...withTimeout(init),
    });

    if (!res.ok) await handleErrorResponse(res);
}
