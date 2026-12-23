/**
 * One person's exchange activity causes at most 50 emails in 24 hours, and a
 * counter that cannot answer still counts.
 */
const distributed = jest.fn();
jest.mock('@/lib/rate-limit/mutationRateLimit', () => ({
    checkRateLimitDistributed: (...a: unknown[]) => distributed(...a),
}));

import { takeExchangeEmail } from '@/app-layer/notifications/exchange-email-limit';
import { checkRateLimit, clearAllRateLimits, EXCHANGE_EMAIL_PER_SENDER_LIMIT } from '@/lib/security/rate-limit';

const take = async (userId: string, times: number) => {
    const out: boolean[] = [];
    for (let i = 0; i < times; i += 1) out.push(await takeExchangeEmail(userId));
    return out;
};

beforeEach(() => {
    clearAllRateLimits();
    distributed.mockReset();
    distributed.mockImplementation(async (key, config) => checkRateLimit(key, config));
});
afterEach(() => jest.useRealTimers());

describe('takeExchangeEmail', () => {
    it('allows 50 and refuses the 51st; another sender is unaffected', async () => {
        expect(EXCHANGE_EMAIL_PER_SENDER_LIMIT.maxAttempts).toBe(50);
        const first = await take('u-1', 51);
        expect(first.slice(0, 50).every(Boolean)).toBe(true);
        expect(first[50]).toBe(false);
        expect(await takeExchangeEmail('u-2')).toBe(true);
        expect(distributed).toHaveBeenCalledTimes(52);
    });

    it('frees the budget after 24 hours, and a refusal does not extend the wait', async () => {
        jest.useFakeTimers({ now: new Date('2026-12-23T09:00:00Z') });
        await take('u-1', 50);
        jest.setSystemTime(new Date('2026-12-24T08:59:00Z'));
        expect(await takeExchangeEmail('u-1')).toBe(false);
        jest.setSystemTime(new Date('2026-12-24T09:00:01Z'));
        expect(await takeExchangeEmail('u-1')).toBe(true);
    });

    it('a failing counter falls back to the in-process one, which still limits', async () => {
        distributed.mockRejectedValue(new Error('down'));
        const out = await take('u-1', 51);
        expect(out.filter(Boolean)).toHaveLength(50);
        expect(out[50]).toBe(false);
    });
});
