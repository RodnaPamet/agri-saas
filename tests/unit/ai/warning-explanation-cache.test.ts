/**
 * A refused «Обясни» answer is never cached (#3787 screening).
 *
 * `completeWithRouting` cached every answer before the explainer checked it,
 * so two refusals answered every press for the next hour from the cache while
 * the screen said «опитайте след малко». This runs the REAL router and the
 * REAL explainer over an in-memory cache double, with only the provider
 * scripted.
 */
jest.mock('@/env', () => ({
    env: { ANTHROPIC_API_KEY: 'sk-anthropic', AI_API_KEY: 'k', AI_BASE_URL: 'http://localhost:11434/v1' },
}));
jest.mock('@/lib/billing/entitlements', () => ({
    assertAiTierAllowed: jest.fn().mockResolvedValue(undefined),
    AI_TIER_ORDER: ['cheap', 'standard', 'premium'],
}));
jest.mock('@/app-layer/ai/budget', () => ({
    assertAiBudget: jest.fn().mockResolvedValue({ used: 0, limit: null, remaining: null, softWarn: false, mode: 'SELFHOSTED' }),
}));
jest.mock('@/lib/rate-limit/aiRateLimit', () => ({ assertAiRateLimit: jest.fn().mockResolvedValue(undefined) }));
jest.mock('@/app-layer/ai/usage', () => ({ recordAiUsage: jest.fn().mockResolvedValue(undefined) }));
jest.mock('@/app-layer/events/audit', () => ({ logEvent: jest.fn().mockResolvedValue(undefined) }));
jest.mock('@/lib/db-context', () => ({
    runInTenantContext: jest.fn(async (_c: unknown, cb: (db: unknown) => Promise<unknown>) => cb({})),
}));

// The cache double: a Map, keyed the way the real one is (task + messages).
const store = new Map<string, unknown>();
const keyOf = (task: string, opts: { messages: unknown }) => `${task}:${JSON.stringify(opts.messages)}`;
jest.mock('@/lib/cache/ai-cache', () => ({
    ...jest.requireActual('@/lib/cache/ai-cache'),
    getCachedCompletion: jest.fn(async (_t: string, _m: string, task: string, opts: { messages: unknown }) => store.get(keyOf(task, opts)) ?? null),
    setCachedCompletion: jest.fn(async (_t: string, _m: string, task: string, opts: { messages: unknown }, result: unknown) => {
        store.set(keyOf(task, opts), result);
    }),
}));

const complete = jest.fn();
jest.mock('@/app-layer/ai/provider/claude-provider', () => ({
    ClaudeProvider: class {
        backend = 'claude';
        complete = (...a: unknown[]) => complete(...a);
    },
}));

import { explainWarning, type WarningToExplain } from '@/app-layer/ai/warning-explainer';
import { makeRequestContext } from '../../helpers/make-context';

const ctx = makeRequestContext('ADMIN');
const input: WarningToExplain = {
    kind: 'SPRAY_WINDOW',
    reasons: ['Wind 28 km/h exceeds 25 km/h'],
    date: '2026-12-22',
    days: [{ date: '2026-12-22', tempMeanC: 18, precipMm: 0, windMaxKmh: 28, humidityMean: 50 }],
    sprayHours: [],
    crops: ['Пшеница'],
};
const usage = { inputTokens: 1, outputTokens: 1 };
const REFUSED = { text: '', parsed: { explanation: 'Сегодня сильный ветер.', factors: [], confidence: 'high' }, usage };
const GOOD = { text: '', parsed: { explanation: 'Вятърът е силен.', factors: [], confidence: 'high' }, usage };

beforeEach(() => {
    store.clear();
    complete.mockReset();
});

it('two refusals, then the next press reaches the model', async () => {
    complete.mockResolvedValue(REFUSED);
    await expect(explainWarning(ctx, input, 'bg')).resolves.toBeNull();
    const firstPress = complete.mock.calls.length;
    expect(firstPress).toBe(2);
    expect(store.size).toBe(0);

    complete.mockResolvedValue(GOOD);
    await expect(explainWarning(ctx, input, 'bg')).resolves.toMatchObject({ explanation: 'Вятърът е силен.' });
    expect(complete.mock.calls.length).toBe(firstPress + 1);
});

it('an accepted answer is cached (control: the double is a working cache)', async () => {
    complete.mockResolvedValue(GOOD);
    await explainWarning(ctx, input, 'bg');
    await explainWarning(ctx, input, 'bg');
    expect(complete).toHaveBeenCalledTimes(1);
    expect(store.size).toBe(1);
});

it('a refused answer already in the cache is not served', async () => {
    // As if written before this fix: the refusal under the answer's own key.
    complete.mockResolvedValue(GOOD);
    await explainWarning(ctx, input, 'bg');
    store.forEach((_v, k) => store.set(k, REFUSED));
    const before = complete.mock.calls.length;
    await expect(explainWarning(ctx, input, 'bg')).resolves.toMatchObject({ explanation: 'Вятърът е силен.' });
    // The FIRST attempt reached the model: served from the cache, it would
    // have been refused and only the corrected retry would have been sent.
    expect(complete.mock.calls.length).toBe(before + 1);
    expect(JSON.stringify(complete.mock.calls[before][0].messages)).not.toContain('previous answer was refused');
});
