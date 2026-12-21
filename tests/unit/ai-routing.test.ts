/**
 * AI routing policy — unit tests (mocked providers + entitlements, NO
 * live network).
 *
 * Covers:
 *   (a) routeTask maps each task to the expected tier/backend/model
 *   (b) entitlement gating — FREE plan blocked from a premium tier
 *   (c) timeout / retry / failover — a failing primary fails over to
 *       the secondary target; transient failures retry the same target
 *   (d) caller abort short-circuits retries
 */
import { makeRequestContext } from '../helpers/make-context';

// ─── Mock env so providerForTarget can construct targets ───
jest.mock('@/env', () => ({
    env: {
        ANTHROPIC_API_KEY: 'sk-anthropic',
        ANTHROPIC_BASE_URL: undefined,
        AI_API_KEY: 'k',
        AI_BASE_URL: 'http://localhost:11434/v1',
        AI_MODEL: 'qwen3:1.7b',
        AI_EMBED_MODEL: 'nomic-embed-text',
    },
}));

// ─── Mock the entitlement gate ───
const mockAssertAiTierAllowed = jest.fn<Promise<void>, [unknown, string]>();
jest.mock('@/lib/billing/entitlements', () => ({
    assertAiTierAllowed: (ctx: unknown, tier: string) => mockAssertAiTierAllowed(ctx, tier),
    AI_TIER_ORDER: ['cheap', 'standard', 'premium'],
}));

// ─── Mock the guardrail side-channels so routing tests stay offline ───
// (budget / rate-limit / usage ledger / audit are exercised by their own
// dedicated suites; here they are no-ops so the failover logic is isolated.)
jest.mock('@/app-layer/ai/budget', () => ({
    assertAiBudget: jest.fn().mockResolvedValue({
        used: 0,
        limit: null,
        remaining: null,
        softWarn: false,
        mode: 'SELFHOSTED',
    }),
}));
jest.mock('@/lib/rate-limit/aiRateLimit', () => ({
    assertAiRateLimit: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('@/app-layer/ai/usage', () => ({
    recordAiUsage: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('@/app-layer/events/audit', () => ({
    logEvent: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('@/lib/db-context', () => ({
    runInTenantContext: jest.fn(
        async (_ctx: unknown, cb: (db: unknown) => Promise<unknown>) => cb({}),
    ),
}));

// ─── Mock both providers: capture which target each constructor got
// and let each instance's complete() be driven per test. ───
type Complete = jest.Mock;
const claudeInstances: Array<{ model?: string; complete: Complete }> = [];
const openaiInstances: Array<{ backend?: string; model?: string; complete: Complete }> = [];

/**
 * A FIFO queue of `complete` implementations. Each provider instance,
 * regardless of class, pops the next implementation off this queue at
 * construction time — so a test can script "primary fails, secondary
 * succeeds" deterministically in target order (primary is constructed
 * first, then failover targets as the loop reaches them).
 */
let completeQueue: Array<jest.Mock> = [];
function nextComplete(): jest.Mock {
    return completeQueue.shift() ?? jest.fn().mockResolvedValue({ text: 'default' });
}

jest.mock('@/app-layer/ai/provider/claude-provider', () => ({
    ClaudeProvider: class {
        backend = 'claude';
        model?: string;
        complete: Complete;
        constructor(cfg: { model?: string }) {
            this.model = cfg.model;
            this.complete = nextComplete();
            claudeInstances.push(this);
        }
    },
}));

jest.mock('@/app-layer/ai/provider/openai-compatible-provider', () => {
    class AiProviderError extends Error {
        backend: string;
        constructor(backend: string, message: string) {
            super(message);
            this.name = 'AiProviderError';
            this.backend = backend;
        }
    }
    return {
        AiProviderError,
        OpenAiCompatibleProvider: class {
            backend?: string;
            model?: string;
            complete: Complete;
            constructor(cfg: { backend?: string; model?: string }) {
                this.backend = cfg.backend;
                this.model = cfg.model;
                this.complete = nextComplete();
                openaiInstances.push(this);
            }
        },
    };
});

import { routeTask, completeWithRouting, type AiTask } from '@/app-layer/ai/routing';
import { recordAiUsage } from '@/app-layer/ai/usage';
import { noteSpent } from '@/app-layer/ai/provider/spent-usage';
import { isOwnHostUrl } from '@/app-layer/ai/provider/own-host';
import { AiProviderError } from '@/app-layer/ai/provider/openai-compatible-provider';

beforeEach(() => {
    mockAssertAiTierAllowed.mockReset();
    mockAssertAiTierAllowed.mockResolvedValue(undefined);
    claudeInstances.length = 0;
    openaiInstances.length = 0;
    completeQueue = [];
});

// ─── (a) task → tier mapping ───

describe('routeTask', () => {
    it('maps copilot-chat to the standard tier on native Claude', () => {
        const r = routeTask('copilot-chat');
        expect(r.tier).toBe('standard');
        expect(r.backend).toBe('claude');
        expect(r.model).toBe('claude-sonnet-4-6');
        expect(r.failover.length).toBeGreaterThan(0);
    });

    it('maps dosage-calc + regulatory + long-horizon to the premium tier on Opus', () => {
        for (const task of ['dosage-calc', 'regulatory', 'long-horizon'] as const) {
            const r = routeTask(task);
            expect(r.tier).toBe('premium');
            expect(r.backend).toBe('claude');
            expect(r.model).toBe('claude-opus-4-8');
        }
    });

    it('maps cheap-bulk to the cheap tier on Haiku', () => {
        const r = routeTask('cheap-bulk');
        expect(r.tier).toBe('cheap');
        expect(r.backend).toBe('claude');
        expect(r.model).toBe('claude-haiku-4-5');
    });

    it('every route carries timeout, retries, and a failover chain', () => {
        for (const task of [
            'copilot-chat',
            'spray-explanation',
            'dosage-calc',
            'regulatory',
            'long-horizon',
            'cheap-bulk',
        ] as const) {
            const r = routeTask(task);
            expect(r.timeoutMs).toBeGreaterThan(0);
            expect(r.retries).toBeGreaterThanOrEqual(0);
            expect(Array.isArray(r.failover)).toBe(true);
        }
    });
});

// ─── (b) entitlement gating ───

describe('entitlement gating', () => {
    it('blocks a FREE tenant from a premium-tier task before any model call', async () => {
        const ctx = makeRequestContext('READER');
        mockAssertAiTierAllowed.mockRejectedValueOnce(new Error('ai_tier_not_allowed: FREE'));

        await expect(
            completeWithRouting(ctx, 'dosage-calc', { messages: [{ role: 'user', content: 'q' }] }),
        ).rejects.toThrow('ai_tier_not_allowed');

        // No provider was constructed / called.
        expect(claudeInstances.length).toBe(0);
        expect(mockAssertAiTierAllowed).toHaveBeenCalledWith(ctx, 'premium');
    });

    it('allows the call through when the tier is permitted', async () => {
        const ctx = makeRequestContext('ADMIN');
        completeQueue = [jest.fn().mockResolvedValue({ text: 'ok' })];

        const result = await completeWithRouting(ctx, 'copilot-chat', {
            messages: [{ role: 'user', content: 'hi' }],
        });

        expect(result.text).toBe('ok');
        expect(mockAssertAiTierAllowed).toHaveBeenCalledWith(ctx, 'standard');
        // First target is native Claude.
        expect(claudeInstances[0].complete).toHaveBeenCalledTimes(1);
    });
});

// ─── (c) timeout / retry / failover ───

describe('retry + failover', () => {
    it('fails over to the secondary target when the primary hard-fails', async () => {
        const ctx = makeRequestContext('ADMIN');

        // spray-explanation: primary = claude haiku (retries:1),
        // failover[0] = claude sonnet. Primary hard-fails (a
        // non-transient AiProviderError → no same-target retry benefit,
        // straight to failover); failover succeeds.
        completeQueue = [
            jest.fn().mockRejectedValue(new AiProviderError('claude', 'model unavailable')),
            jest.fn().mockResolvedValue({ text: 'failover-ok' }),
        ];

        const result = await completeWithRouting(ctx, 'spray-explanation', {
            messages: [{ role: 'user', content: 'explain' }],
        });

        expect(result.text).toBe('failover-ok');
        // Primary (haiku) tried once; the OTHER Claude model succeeded.
        expect(claudeInstances.map((c) => c.model)).toEqual(['claude-haiku-4-5', 'claude-sonnet-4-6']);
        expect(claudeInstances[0].complete).toHaveBeenCalledTimes(1);
        expect(claudeInstances[1].complete).toHaveBeenCalledTimes(1);
        expect(openaiInstances.length).toBe(0);
    });

    it('retries the SAME target on a transient (429) failure before failover', async () => {
        const ctx = makeRequestContext('ADMIN');
        // copilot-chat: retries:1. Primary transient-fails once, then
        // succeeds on the retry — no failover construction at all.
        const transient = Object.assign(new Error('rate limited'), { status: 429 });
        const primaryComplete = jest
            .fn()
            .mockRejectedValueOnce(transient)
            .mockResolvedValueOnce({ text: 'retry-ok' });
        completeQueue = [primaryComplete];

        const result = await completeWithRouting(ctx, 'copilot-chat', {
            messages: [{ role: 'user', content: 'hi' }],
        });

        expect(result.text).toBe('retry-ok');
        expect(primaryComplete).toHaveBeenCalledTimes(2);
        // No failover target was constructed.
        expect(openaiInstances.length).toBe(0);
        expect(claudeInstances.length).toBe(1);
    });

    it('throws the last error when no target REFUSED — only failed', async () => {
        const ctx = makeRequestContext('ADMIN');
        // spray-explanation: primary + one failover. Both hard-fail.
        //
        // Renamed by #2655: "the last error" is now only half the rule, and
        // this case is the half where it still holds. Neither failure carries
        // a status — `AiProviderError` has none — so there is no rejection to
        // prefer and the most recent failure is the only thing to report.
        completeQueue = [
            jest.fn().mockRejectedValue(new AiProviderError('claude', 'down')),
            jest.fn().mockRejectedValue(new AiProviderError('claude', 'also down')),
        ];

        await expect(
            completeWithRouting(ctx, 'spray-explanation', { messages: [{ role: 'user', content: 'x' }] }),
        ).rejects.toThrow('also down');
    });

    /**
     * #2655 — the failover chain MASKED the cause of the #2654 outage.
     *
     * Claude refused with a 400 naming a malformed message history; `ollama`
     * and `openrouter` were then tried and could not connect, because this
     * deployment runs no ollama container and holds no openrouter key. The
     * error that escaped was a connection failure, so the stream route told
     * the farmer the model could not be reached — and two engineers spent the
     * outage looking at keys, model ids and egress.
     */
    describe('a rejection survives the failover chain (#2655)', () => {
        const rejection = (msg: string, status: number) =>
            Object.assign(new Error(msg), { status });

        it('the 4xx escapes, not the connection failure that followed it', async () => {
            const ctx = makeRequestContext('ADMIN');
            completeQueue = [
                jest.fn().mockRejectedValue(rejection('invalid_request_error: messages.1', 400)),
                jest.fn().mockRejectedValue(new Error('connect ECONNREFUSED 127.0.0.1:11434')),
            ];

            await expect(
                completeWithRouting(ctx, 'spray-explanation', { messages: [{ role: 'user', content: 'x' }] }),
            ).rejects.toThrow('invalid_request_error');
        });

        it('the FIRST rejection wins, so a fallback cannot overwrite the primary verdict', async () => {
            const ctx = makeRequestContext('ADMIN');
            completeQueue = [
                jest.fn().mockRejectedValue(rejection('primary says: bad tool_use block', 400)),
                jest.fn().mockRejectedValue(rejection('fallback says: unsupported field', 422)),
            ];

            await expect(
                completeWithRouting(ctx, 'spray-explanation', { messages: [{ role: 'user', content: 'x' }] }),
            ).rejects.toThrow('primary says');
        });

        it('a 429 is NOT a rejection, so the later failure still escapes', async () => {
            // The boundary. A rate limit is transient and retried; preferring
            // it would report "your request was invalid" for a queue that was
            // merely full.
            const ctx = makeRequestContext('ADMIN');
            completeQueue = [
                jest.fn().mockRejectedValue(rejection('rate limited', 429)),
                jest.fn().mockRejectedValue(new Error('connect ECONNREFUSED 127.0.0.1:11434')),
            ];

            await expect(
                completeWithRouting(ctx, 'spray-explanation', { messages: [{ role: 'user', content: 'x' }] }),
            ).rejects.toThrow('ECONNREFUSED');
        });
    });
});

// ─── (c2) where a prompt may go ───

/**
 * A person agrees to ONE named provider. So whatever fails, a prompt reaches
 * that provider or the operator's own host, and nothing else. Asserted by
 * failing every target of EVERY task and reading which providers were built,
 * because a chain is only visible once everything ahead of it has failed.
 */
describe('no prompt goes to a provider the consent does not name', () => {
    const TASKS: AiTask[] = [
        'copilot-chat', 'copilot-tool-select', 'spray-explanation', 'dosage-calc', 'regulatory',
        'long-horizon', 'cheap-bulk', 'rag-answer', 'memory-extract',
    ];
    const mockedEnv = (jest.requireMock('@/env') as { env: { AI_BASE_URL: string } }).env;
    const LOCAL = mockedEnv.AI_BASE_URL;
    afterEach(() => { mockedEnv.AI_BASE_URL = LOCAL; });

    const failAll = async (task: AiTask, content = 'x') => {
        completeQueue = Array.from({ length: 8 }, () =>
            jest.fn().mockRejectedValue(new AiProviderError('claude', 'down')));
        await expect(
            completeWithRouting(makeRequestContext('ADMIN'), task, { messages: [{ role: 'user', content }] }),
        ).rejects.toThrow();
    };

    it.each(TASKS)('%s: every target is Claude or the local host, and Claude fails over', async (task) => {
        await failAll(task);
        expect(openaiInstances.every((o) => o.backend === 'ollama')).toBe(true);
        // Positive control: the chain really was walked, onto a second model.
        expect(new Set(claudeInstances.map((c) => c.model)).size).toBeGreaterThan(1);
    });

    it('the local target is used while AI_BASE_URL is local', async () => {
        await failAll('rag-answer');
        expect(openaiInstances.map((o) => o.backend)).toEqual(['ollama']);
    });

    it.each(['https://openrouter.ai/api/v1', 'https://api.groq.com/openai/v1', 'https://api.openai.com/v1', 'https://llm.example.com/v1'])(
        'the local target is NOT built while AI_BASE_URL is %s, sensitive content included',
        async (url) => {
            mockedEnv.AI_BASE_URL = url;
            await failAll('rag-answer');
            // An email is detected as personal data, which prefers "local".
            await failAll('copilot-chat', 'write to ivan@example.test');
            expect(openaiInstances).toEqual([]);
        },
    );

    it.each([
        ['http://localhost:11434/v1', true], ['http://ollama:11434/v1', true], ['http://10.0.0.4:8000/v1', true],
        ['http://[::1]:11434/v1', true], ['http://gpu.farm.local/v1', true],
        ['https://api.openai.com/v1', false], ['http://8.8.8.8/v1', false], ['http://[2606:4700::1]/v1', false],
        ['not a url', false],
    ])('isOwnHostUrl(%s) is %s', (url, want) => {
        expect(isOwnHostUrl(url)).toBe(want);
    });
});

// ─── (d) caller abort short-circuits ───

describe('caller abort', () => {
    it('does not keep retrying once the caller signal is aborted', async () => {
        const ctx = makeRequestContext('ADMIN');
        const controller = new AbortController();
        controller.abort(); // already aborted before the call

        // Primary fails with an abort-shaped error; because the caller
        // signal is aborted, routing must NOT retry or fail over.
        completeQueue = [jest.fn().mockRejectedValue(new Error('aborted by caller'))];

        await expect(
            completeWithRouting(ctx, 'copilot-chat', {
                messages: [{ role: 'user', content: 'hi' }],
                signal: controller.signal,
            }),
        ).rejects.toThrow();

        expect(claudeInstances[0].complete).toHaveBeenCalledTimes(1);
        expect(openaiInstances.length).toBe(0);
    });
});

describe('a call that was paid for and gave no answer', () => {
    const ctx = makeRequestContext('EDITOR');
    const messages = [{ role: 'user' as const, content: 'Кога да сея?' }];
    const record = recordAiUsage as jest.Mock;
    beforeEach(() => record.mockClear());

    it('writes one usage row when the reader leaves, and still throws their error', async () => {
        const abort = new AbortController();
        const closed = new Error('Request was aborted.');
        completeQueue = [
            jest.fn(async () => {
                abort.abort();
                noteSpent(closed, { promptTokens: 300, completionTokens: 100, totalTokens: 400 });
                throw closed;
            }),
        ];
        await expect(
            completeWithRouting(ctx, 'copilot-chat', { messages, signal: abort.signal }),
        ).rejects.toBe(closed);
        expect(record).toHaveBeenCalledTimes(1);
        expect(record.mock.calls[0][1]).toMatchObject({
            task: 'copilot-chat',
            promptTokens: 300,
            totalTokens: 400,
            costMicros: 300 * 3 + 100 * 15,
            cacheHit: false,
        });
    });

    it('writes none when nothing was spent', async () => {
        const abort = new AbortController();
        completeQueue = [
            jest.fn(async () => {
                abort.abort();
                throw new Error('Request was aborted.');
            }),
        ];
        await expect(
            completeWithRouting(ctx, 'copilot-chat', { messages, signal: abort.signal }),
        ).rejects.toThrow('aborted');
        expect(record).not.toHaveBeenCalled();
    });
});
