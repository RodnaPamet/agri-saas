/**
 * The ceiling on what every farm's AI uses together, and its readyz reading.
 */
const mockEnv: Record<string, string | undefined> = {};
jest.mock('@/env', () => {
    const actual = jest.requireActual('@/env');
    return {
        env: new Proxy(actual.env, {
            get: (t, k: string) => (k === 'AI_DEPLOYMENT_TOKENS_MONTHLY' ? mockEnv[k] : t[k]),
        }),
    };
});

const mockQuery = jest.fn();
jest.mock('@/lib/db/rls-middleware', () => ({
    runWithoutRls: (_o: unknown, fn: (db: unknown) => unknown) =>
        fn({ $queryRawUnsafe: (...a: unknown[]) => mockQuery(...a) }),
}));

import { assertDeploymentAiBudget } from '@/app-layer/ai/deployment-budget';
import {
    DEFAULT_DEPLOYMENT_TOKENS_MONTHLY,
    aiDeploymentBudgetCapability,
    deploymentTokenLimit,
    resetDeploymentUsageCache,
} from '@/app-layer/ai/deployment-usage';

const reader = { $queryRawUnsafe: (...a: unknown[]) => mockQuery(...a) } as never;
const uses = (n: number) => {
    resetDeploymentUsageCache();
    mockQuery.mockResolvedValue([{ total: BigInt(n) }]);
};

beforeEach(() => {
    mockQuery.mockReset();
    resetDeploymentUsageCache();
    mockEnv.AI_DEPLOYMENT_TOKENS_MONTHLY = '1000';
});

describe('the configured ceiling', () => {
    it.each([undefined, '', '  ', '0', '-5', 'lots'])('%p means the default', (raw) => {
        mockEnv.AI_DEPLOYMENT_TOKENS_MONTHLY = raw;
        expect(deploymentTokenLimit()).toBe(DEFAULT_DEPLOYMENT_TOKENS_MONTHLY);
    });
    it('a usable value is used', () => expect(deploymentTokenLimit()).toBe(1000));
});

describe('assertDeploymentAiBudget', () => {
    it('allows below the ceiling and refuses at it, naming no figure', async () => {
        uses(999);
        await expect(assertDeploymentAiBudget()).resolves.toBeUndefined();
        uses(1000);
        const err = await assertDeploymentAiBudget().catch((e) => e);
        expect(err).toMatchObject({ code: 'AI_DEPLOYMENT_LIMIT_REACHED', status: 503 });
        expect(`${err.message}${JSON.stringify(err.params ?? {})}`).not.toMatch(/\d/);
    });

    it('allows the call when the total cannot be read', async () => {
        mockQuery.mockRejectedValue(new Error('db down'));
        await expect(assertDeploymentAiBudget()).resolves.toBeUndefined();
    });

    it('reuses one reading for calls close together', async () => {
        uses(1);
        await assertDeploymentAiBudget();
        await assertDeploymentAiBudget();
        expect(mockQuery).toHaveBeenCalledTimes(1);
    });
});

describe('the readyz capability', () => {
    it.each([
        [0, 'ok'],
        [799, 'ok'],
        [800, 'near_limit'],
        [1000, 'reached'],
    ])('%i of 1000 is %s, and only the state is reported', async (n, state) => {
        uses(n);
        expect(await aiDeploymentBudgetCapability(reader)).toEqual({ state });
    });

    it('is unknown, not ok, when it cannot be read', async () => {
        mockQuery.mockRejectedValue(new Error('db down'));
        expect(await aiDeploymentBudgetCapability(reader)).toEqual({ state: 'unknown' });
        expect(await aiDeploymentBudgetCapability(null)).toEqual({ state: 'unknown' });
    });
});
