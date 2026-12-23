/**
 * A failed kind ends the run as FAILED, after the others ran and the summary
 * was written (screening of #3811, 2026-12-22).
 */
const mockQuery = jest.fn();
const mockExec = jest.fn();
jest.mock('@/lib/prisma', () => {
    const client = { $queryRaw: (...a: unknown[]) => mockQuery(...a), $executeRaw: (...a: unknown[]) => mockExec(...a) };
    return { __esModule: true, default: client, prisma: client };
});
jest.mock('@/lib/feature-flags', () => ({ isFeatureEnabled: jest.fn(async () => false) }));
const mockInfo = jest.fn();
const mockError = jest.fn();
jest.mock('@/lib/observability/logger', () => ({
    logger: { info: (...a: unknown[]) => mockInfo(...a), error: (...a: unknown[]) => mockError(...a), warn: jest.fn() },
}));

import { runPersonalDataRetentionJob } from '@/app-layer/jobs/personal-data-retention';

const sqlOf = (q: unknown) => String((q as { sql?: string }).sql ?? '');

it('one kind failing: the rest are counted, the summary is logged, the run fails', async () => {
    mockQuery.mockImplementation(async (q: unknown) => {
        if (sqlOf(q).includes('"UserSession"')) throw new Error('boom');
        return [{ n: BigInt(2) }];
    });
    const { result } = await runPersonalDataRetentionJob({});
    expect(result.success).toBe(false);
    const details = result.details as { failed: string[]; emailCopies: number; hiddenFacts: number };
    expect(details.failed).toEqual(['sessions']);
    expect(details.emailCopies).toBe(2);
    expect(details.hiddenFacts).toBe(2);
    expect(mockError).toHaveBeenCalledWith('personal-data-retention.kind_failed', expect.objectContaining({ kind: 'sessions' }));
    expect(mockInfo).toHaveBeenCalledWith('personal-data-retention.dry_run', expect.objectContaining({ failed: ['sessions'] }));
});

it('no kind failing: the run succeeds', async () => {
    mockQuery.mockResolvedValue([{ n: BigInt(0) }]);
    const { result } = await runPersonalDataRetentionJob({});
    expect(result.success).toBe(true);
});
