/**
 * AI monthly token budget — unit tests.
 *
 * Mocks the entitlement primitives so the budget thresholds (hard-stop /
 * soft-warn / unlimited) are tested in isolation without a DB.
 */
import { makeRequestContext } from '../helpers/make-context';

const mockGetEffectivePlan = jest.fn();
const mockGetLimit = jest.fn();
const mockGetUsed = jest.fn();
const mockGetMode = jest.fn(() => 'SAAS');

// Default VERIFIED, so the threshold cases below test thresholds. The smaller
// allowance of an unverified farm has its own describe block at the bottom.
const mockIsFarmVerified = jest.fn(async () => true);
jest.mock('@/lib/farm-identity/verification-status', () => ({
    isFarmVerified: (...a: unknown[]) => mockIsFarmVerified(...(a as [])),
}));

jest.mock('@/lib/billing/entitlements', () => ({
    getEffectivePlan: (...a: unknown[]) => mockGetEffectivePlan(...a),
    getLimit: (...a: unknown[]) => mockGetLimit(...a),
    getAiTokensUsedThisMonth: (...a: unknown[]) => mockGetUsed(...a),
    getBillingMode: () => mockGetMode(),
}));

// The deployment-wide ceiling has its own suite; here, only that it is asked.
const mockAssertDeployment = jest.fn(async () => undefined);
jest.mock('@/app-layer/ai/deployment-budget', () => ({
    assertDeploymentAiBudget: () => mockAssertDeployment(),
}));

const mockEnv: Record<string, unknown> = {};
jest.mock('@/env', () => ({ env: mockEnv }));

const mockFindTenant = jest.fn();
jest.mock('@/lib/prisma', () => ({
    prisma: { tenant: { findUnique: (...a: unknown[]) => mockFindTenant(...a) } },
}));

import { assertAiBudget } from '@/app-layer/ai/budget';
import { ForbiddenError } from '@/lib/errors/types';

const ctx = makeRequestContext('ADMIN');

beforeEach(() => {
    jest.clearAllMocks();
    mockGetMode.mockReturnValue('SAAS');
    mockIsFarmVerified.mockResolvedValue(true);
    for (const k of Object.keys(mockEnv)) delete mockEnv[k];
});

describe('the deployment ceiling binds every farm', () => {
    it.each([['limited', 1000], ['unlimited', null]])('is asked for a %s farm', async (_n, limit) => {
        mockGetEffectivePlan.mockResolvedValue('PRO');
        mockGetLimit.mockReturnValue(limit);
        mockGetUsed.mockResolvedValue(1);
        await assertAiBudget(ctx);
        expect(mockAssertDeployment).toHaveBeenCalledTimes(1);

        mockAssertDeployment.mockRejectedValueOnce(new Error('ceiling'));
        await expect(assertAiBudget(ctx)).rejects.toThrow('ceiling');
    });
});

describe('assertAiBudget', () => {
    it('passes under the limit and reports remaining', async () => {
        mockGetEffectivePlan.mockResolvedValue('PRO');
        mockGetLimit.mockReturnValue(1000);
        mockGetUsed.mockResolvedValue(100);
        const status = await assertAiBudget(ctx);
        expect(status.used).toBe(100);
        expect(status.limit).toBe(1000);
        expect(status.remaining).toBe(900);
        expect(status.softWarn).toBe(false);
    });

    it('hard-stops at the limit with AI_BUDGET_EXCEEDED', async () => {
        mockGetEffectivePlan.mockResolvedValue('FREE');
        mockGetLimit.mockReturnValue(50_000);
        mockGetUsed.mockResolvedValue(50_000);
        await expect(assertAiBudget(ctx)).rejects.toBeInstanceOf(ForbiddenError);
        // The CODE and PARAMS. The legacy `ai_budget_exceeded:` prefix is gone
        // (#1677) and `message` is translated per reader, so pinning the prose
        // would pin a sentence the catalogue is allowed to change.
        await expect(assertAiBudget(ctx)).rejects.toMatchObject({
            code: 'AI_BUDGET_EXCEEDED',
            params: { plan: 'FREE', limit: '50000', used: '50000' },
        });
    });

    it('hard-stops when over the limit', async () => {
        mockGetEffectivePlan.mockResolvedValue('FREE');
        mockGetLimit.mockReturnValue(50_000);
        mockGetUsed.mockResolvedValue(60_000);
        await expect(assertAiBudget(ctx)).rejects.toMatchObject({
            code: 'AI_BUDGET_EXCEEDED',
            params: { plan: 'FREE', limit: '50000', used: '60000' },
        });
    });

    it('soft-warns at >= 80% without blocking', async () => {
        mockGetEffectivePlan.mockResolvedValue('PRO');
        mockGetLimit.mockReturnValue(1000);
        mockGetUsed.mockResolvedValue(800);
        const status = await assertAiBudget(ctx);
        expect(status.softWarn).toBe(true);
        expect(status.remaining).toBe(200);
    });

    it('does NOT soft-warn just below 80%', async () => {
        mockGetEffectivePlan.mockResolvedValue('PRO');
        mockGetLimit.mockReturnValue(1000);
        mockGetUsed.mockResolvedValue(799);
        const status = await assertAiBudget(ctx);
        expect(status.softWarn).toBe(false);
    });

    it('never blocks when the limit is null and the farm is verified', async () => {
        mockGetEffectivePlan.mockResolvedValue('ENTERPRISE');
        mockGetLimit.mockReturnValue(null);
        const status = await assertAiBudget(ctx);
        expect(status.limit).toBeNull();
        expect(status.remaining).toBeNull();
        expect(status.softWarn).toBe(false);
        // Usage is not even queried when unlimited.
        expect(mockGetUsed).not.toHaveBeenCalled();
    });
});

// ─── OD72: a smaller allowance until the farm is verified ───

describe('assertAiBudget: a farm that is not verified', () => {
    const selfHosted = (over: Record<string, unknown> = {}) => {
        mockGetMode.mockReturnValue('SELFHOSTED');
        mockGetEffectivePlan.mockResolvedValue('ENTERPRISE');
        mockGetLimit.mockReturnValue(1_000_000);
        mockIsFarmVerified.mockResolvedValue(false);
        Object.assign(mockEnv, { PLATFORM_TENANT_SLUG: 'platform' }, over);
    };
    const farm = { ...ctx, tenantSlug: 'some-farm' };

    it('gets what a verified farm gets, unless the operator sets less (owner, 2026-12-26)', async () => {
        selfHosted();
        mockGetUsed.mockResolvedValue(100_857);
        expect((await assertAiBudget(farm)).limit).toBe(1_000_000);
        mockGetUsed.mockResolvedValue(1_000_000);
        const refused = await assertAiBudget(farm).catch((e) => e);
        expect(refused.code).toBe('AI_BUDGET_EXCEEDED');
        // Verifying would give it nothing more, so nobody is told that it would.
        expect(refused.params).not.toHaveProperty('reason');
    });

    it('is held to a smaller allowance the operator set', async () => {
        selfHosted({ AI_UNVERIFIED_MONTHLY_TOKEN_CAP: 100_000 });
        mockGetUsed.mockResolvedValue(99_999);
        expect(await assertAiBudget(farm)).toMatchObject({ used: 99_999, limit: 100_000, remaining: 1 });

        mockGetUsed.mockResolvedValue(100_000);
        await expect(assertAiBudget(farm)).rejects.toMatchObject({
            code: 'AI_BUDGET_EXCEEDED',
            params: { limit: '100000', used: '100000', reason: 'unverified_farm' },
        });
    });

    it('gets the full allowance once verified, with no such reason when that is spent', async () => {
        selfHosted();
        mockIsFarmVerified.mockResolvedValue(true);
        mockGetUsed.mockResolvedValue(100_000);
        expect((await assertAiBudget(farm)).limit).toBe(1_000_000);

        mockGetUsed.mockResolvedValue(1_000_000);
        const refused = await assertAiBudget(farm).catch((e) => e);
        expect(refused.code).toBe('AI_BUDGET_EXCEEDED');
        expect(refused.params).not.toHaveProperty('reason');
    });

    it('takes the allowance from AI_UNVERIFIED_MONTHLY_TOKEN_CAP', async () => {
        selfHosted({ AI_UNVERIFIED_MONTHLY_TOKEN_CAP: 5_000 });
        mockGetUsed.mockResolvedValue(0);
        expect((await assertAiBudget(farm)).limit).toBe(5_000);
    });

    it.each([undefined, '', '  '])('leaves a self-hosted install with no platform farm (%p) alone', async (slug) => {
        // Nobody could verify a farm there, so it could never leave the small one.
        selfHosted({ PLATFORM_TENANT_SLUG: slug });
        mockGetUsed.mockResolvedValue(200_000);
        expect((await assertAiBudget(farm)).limit).toBe(1_000_000);
        expect(mockIsFarmVerified).not.toHaveBeenCalled();
    });

    it('never holds the platform farm to it', async () => {
        selfHosted();
        mockGetUsed.mockResolvedValue(200_000);
        expect((await assertAiBudget({ ...ctx, tenantSlug: 'platform' })).limit).toBe(1_000_000);
        expect(mockFindTenant).not.toHaveBeenCalled();
    });

    it('knows the platform farm by its id when a job has no slug', async () => {
        selfHosted({ AI_UNVERIFIED_MONTHLY_TOKEN_CAP: 100_000 });
        mockGetUsed.mockResolvedValue(0);
        const job = { ...ctx, tenantSlug: undefined };
        mockFindTenant.mockResolvedValueOnce({ slug: 'platform' });
        expect((await assertAiBudget(job)).limit).toBe(1_000_000);
        mockFindTenant.mockResolvedValueOnce({ slug: 'some-farm' });
        expect((await assertAiBudget(job)).limit).toBe(100_000);
        expect(mockFindTenant).toHaveBeenLastCalledWith(
            expect.objectContaining({ where: { id: ctx.tenantId } }),
        );
    });

    it('binds an unlimited SaaS plan too', async () => {
        mockGetEffectivePlan.mockResolvedValue('ENTERPRISE');
        mockGetLimit.mockReturnValue(null);
        mockIsFarmVerified.mockResolvedValue(false);
        mockGetUsed.mockResolvedValue(1);
        expect((await assertAiBudget(farm)).limit).toBe(1_000_000);
    });

    it('never raises a plan that allows less, nor promises it more', async () => {
        mockGetEffectivePlan.mockResolvedValue('FREE');
        mockGetLimit.mockReturnValue(50_000);
        mockIsFarmVerified.mockResolvedValue(false);
        mockGetUsed.mockResolvedValue(50_000);
        const refused = await assertAiBudget(farm).catch((e) => e);
        expect(refused.params).toMatchObject({ limit: '50000' });
        expect(refused.params).not.toHaveProperty('reason');
    });

    it('is told so in both languages, and a verified farm is not', async () => {
        const { sentenceForCode } = await import('@/lib/errors/localize');
        for (const [locale, more] of [['bg', 'Потвърдено стопанство'], ['en', 'verified farm']] as const) {
            const small = await sentenceForCode('AI_BUDGET_EXCEEDED', { reason: 'unverified_farm' }, locale);
            const full = await sentenceForCode('AI_BUDGET_EXCEEDED', { plan: 'ENTERPRISE' }, locale);
            expect(small).toContain(more);
            expect(full).toBeTruthy();
            expect(full).not.toContain(more);
        }
    });
});
