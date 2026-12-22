/**
 * In-memory rate-limit counters stay bounded, and an ended window is judged by
 * its own policy.
 */
import { putCounter } from '@/lib/rate-limit/bounded-store';
import {
    checkRateLimit,
    clearAllRateLimits,
    evaluateProgressiveRateLimit,
    LOGIN_PROGRESSIVE_POLICY,
    recordProgressiveFailure,
} from '@/lib/security/rate-limit';
import { collectSourceFiles } from '../helpers/collect-files';
import { blankNonCode } from '../helpers/blank-non-code';
import { readFileSync } from 'node:fs';

type Counter = { count: number; resetAt: number };
const ends = (c: Counter) => c.resetAt;

describe('putCounter', () => {
    beforeEach(() => jest.useFakeTimers({ now: 1_000_000 }));
    afterEach(() => jest.useRealTimers());

    it('never keeps more than the ceiling, and drops the longest untouched', () => {
        const store = new Map<string, Counter>();
        const live = () => ({ count: 1, resetAt: Date.now() + 60_000 });
        putCounter(store, 'busy', live(), ends, 100);
        for (let i = 0; i < 1_000; i += 1) {
            putCounter(store, `k${i}`, live(), ends, 100);
            putCounter(store, 'busy', live(), ends, 100);
            expect(store.size).toBeLessThanOrEqual(100);
        }
        // The control: still counting, and the one in use was never pushed out.
        expect(store.size).toBe(100);
        expect(store.has('busy')).toBe(true);
        expect(store.has('k999')).toBe(true);
        expect(store.has('k0')).toBe(false);
    });

    it('drops ended windows before live ones', () => {
        const store = new Map<string, Counter>();
        putCounter(store, 'live-and-oldest', { count: 1, resetAt: Date.now() + 600_000 }, ends, 10);
        for (let i = 0; i < 9; i += 1) {
            putCounter(store, `short${i}`, { count: 1, resetAt: Date.now() + 1_000 }, ends, 10);
        }
        jest.advanceTimersByTime(5_000);
        putCounter(store, 'new', { count: 1, resetAt: Date.now() + 1_000 }, ends, 10);
        expect([...store.keys()]).toEqual(['live-and-oldest', 'new']);
    });
});

describe('the shared cleanup timer', () => {
    beforeEach(() => {
        jest.useFakeTimers({ now: 1_000_000 });
        clearAllRateLimits();
    });
    afterEach(() => {
        clearAllRateLimits();
        jest.useRealTimers();
    });

    it('keeps an hour of login failures when a one-minute policy started it', async () => {
        checkRateLimit('anything', { maxAttempts: 60, windowMs: 60_000 });
        for (let i = 0; i < 5; i += 1) await recordProgressiveFailure('login:x', LOGIN_PROGRESSIVE_POLICY);

        jest.advanceTimersByTime(11 * 60_000);

        const after = await evaluateProgressiveRateLimit('login:x', LOGIN_PROGRESSIVE_POLICY);
        expect(after.failureCount).toBe(5);
    });
});

describe('every limiter writes its counters through the bounded store', () => {
    const ROOTS = ['src/lib/rate-limit', 'src/lib/security', 'src/lib/auth'];
    const COUNTER_MAP = /const (\w+) = new Map<string, (?:\{ count: number[^}]*\}|RateLimitEntry)>/g;

    const found = collectSourceFiles({ roots: ROOTS, extensions: ['.ts'] })
        .map((file) => ({ file, src: blankNonCode(readFileSync(file, 'utf8'), { strings: false }) }))
        .flatMap(({ file, src }) =>
            [...src.matchAll(COUNTER_MAP)].map((m) => ({ file, src, name: m[1] })),
        );

    it('finds the limiters — the denominator', () => {
        console.log(`[bounded-counters] ${found.length} in-memory counter map(s)`);
        expect(found.length).toBeGreaterThanOrEqual(9);
    });

    it('none sets a counter directly', () => {
        const direct = found.filter(({ src, name }) => src.includes(`${name}.set(`));
        expect(direct.map((d) => `${d.file}: ${d.name}`)).toEqual([]);
    });
});
