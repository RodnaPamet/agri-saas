/**
 * OD32 (owner ruling 2026-12-21) — the `notice-score` job is OFF until a
 * lawyer signs off a legitimate-interest assessment.
 *
 * The job is gated on the runtime flag `moderation.notice-score`, default OFF.
 * What this executes, rather than asserts about the source:
 *
 *   - with the flag OFF the job reads NO notice, consults NO budget, makes NO
 *     model call and writes NO score row — and says so in a structured log;
 *   - the flag is resolved with NO user, because a scheduled job has none;
 *   - with the flag ON the same mocks ARE reached: the positive control. An
 *     "off" assertion alone is satisfied perfectly by a job that never does
 *     anything, so the control is what makes the off half mean something.
 *
 * The REAL scorer runs, with the Anthropic SDK and the platform budget mocked
 * beneath it, so "no model call" is observed at the SDK rather than inferred
 * from a mocked scorer.
 */
const create = jest.fn();
jest.mock('@anthropic-ai/sdk', () => ({
    __esModule: true,
    default: class {
        messages = { create: (...a: unknown[]) => create(...a) };
    },
}));

const isPlatformAiSpendAllowed = jest.fn();
const recordPlatformAiUsage = jest.fn();
jest.mock('@/app-layer/ai/platform-budget', () => ({
    isPlatformAiSpendAllowed: (...a: unknown[]) => isPlatformAiSpendAllowed(...a),
    recordPlatformAiUsage: (...a: unknown[]) => recordPlatformAiUsage(...a),
}));

jest.mock('@/env', () => ({
    env: { ANTHROPIC_API_KEY: 'sk-test-key', ANTHROPIC_BASE_URL: undefined },
}));

const isFeatureEnabled = jest.fn();
jest.mock('@/lib/feature-flags', () => ({
    isFeatureEnabled: (...a: unknown[]) => isFeatureEnabled(...a),
}));

const queryRaw = jest.fn();
const findMany = jest.fn();
const createScore = jest.fn();
jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: {
        $queryRaw: (...a: unknown[]) => queryRaw(...a),
        contentReport: { findMany: (...a: unknown[]) => findMany(...a) },
        noticeScore: { create: (...a: unknown[]) => createScore(...a) },
    },
}));

const info = jest.fn();
jest.mock('@/lib/observability/logger', () => ({
    logger: {
        info: (...a: unknown[]) => info(...a),
        warn: jest.fn(),
        error: jest.fn(),
        debug: jest.fn(),
    },
}));

import { runNoticeScore } from '@/app-layer/jobs/notice-score';

beforeEach(() => {
    for (const m of [create, isPlatformAiSpendAllowed, recordPlatformAiUsage, isFeatureEnabled,
        queryRaw, findMany, createScore, info]) m.mockReset();

    isPlatformAiSpendAllowed.mockResolvedValue(true);
    recordPlatformAiUsage.mockResolvedValue(undefined);
    create.mockResolvedValue({
        usage: { input_tokens: 100, output_tokens: 30 },
        content: [{ type: 'tool_use', name: 'notice_score', input: { score: 7, rationale: 'Specific.' } }],
    });
    queryRaw.mockResolvedValue([{ id: 'cr-1' }]);
    findMany.mockResolvedValue([{
        id: 'cr-1', reasonCode: 'MISLEADING_LISTING', subjectKind: 'LISTING',
        detail: 'The grade claimed is not what was delivered.', reporterUserId: null,
    }]);
    createScore.mockResolvedValue({});
});

describe('flag OFF (the production state: no row)', () => {
    beforeEach(() => isFeatureEnabled.mockResolvedValue(false));

    it('resolves the flag by its literal key, with NO user', async () => {
        await runNoticeScore();
        expect(isFeatureEnabled).toHaveBeenCalledWith('moderation.notice-score', null);
    });

    it('reads no notice, consults no budget, calls no model, writes no score', async () => {
        const { result } = await runNoticeScore();

        expect(queryRaw).not.toHaveBeenCalled();
        expect(findMany).not.toHaveBeenCalled();
        expect(isPlatformAiSpendAllowed).not.toHaveBeenCalled();
        expect(create).not.toHaveBeenCalled();
        expect(recordPlatformAiUsage).not.toHaveBeenCalled();
        expect(createScore).not.toHaveBeenCalled();

        expect(result).toMatchObject({
            jobName: 'notice-score',
            success: true,
            itemsScanned: 0,
            itemsActioned: 0,
            itemsSkipped: 0,
            details: { skippedReason: 'flag_off' },
        });
    });

    it('logs the skip as structured FIELDS', async () => {
        await runNoticeScore();
        expect(info).toHaveBeenCalledWith('notice-score.skipped', expect.objectContaining({
            component: 'notice-score',
            skippedReason: 'flag_off',
            flag: 'moderation.notice-score',
        }));
    });
});

describe('CONTROL: flag ON reaches the same seams', () => {
    beforeEach(() => isFeatureEnabled.mockResolvedValue(true));

    it('reads the queue, spends through the budget, calls the model, writes the score', async () => {
        const { result } = await runNoticeScore();

        expect(queryRaw).toHaveBeenCalledTimes(1);
        expect(isPlatformAiSpendAllowed).toHaveBeenCalledWith('notice-score');
        expect(create).toHaveBeenCalledTimes(1);
        expect(createScore).toHaveBeenCalledWith({
            data: { reportId: 'cr-1', score: 7, rationale: 'Specific.', model: expect.any(String) },
        });
        expect(result.itemsActioned).toBe(1);
        expect(info).not.toHaveBeenCalledWith('notice-score.skipped', expect.anything());
    });
});
