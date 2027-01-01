/**
 * The register job builds the ДНЕВНИК with a context of its own rather than a
 * person's, and it swallows every failure. So if that context could not export,
 * the register would simply stop being filled and the job would still report
 * success. This runs the job and asks the real check about the context it used.
 */
const mockSave = jest.fn();
jest.mock('@/lib/prisma', () => {
    const client = {
        taskLink: { findFirst: async () => ({ entityId: 'loc-1' }) },
        task: { findFirst: async () => ({ assigneeUserId: 'user-1', createdByUserId: 'user-2' }) },
        farmProfile: { findUnique: async () => null },
        tenantMembership: { findFirst: async () => null },
    };
    return { __esModule: true, default: client, prisma: client };
});
jest.mock('@/lib/db-context', () => ({
    ...jest.requireActual('@/lib/db-context'),
    runInTenantContext: (_ctx: unknown, fn: (db: unknown) => unknown) => fn({}),
}));
jest.mock('@/app-layer/events/audit', () => ({ logEvent: jest.fn() }));
jest.mock('@/app-layer/reports/pdf/farm-record-diary', () => ({
    isRegisterEmptyRefusal: () => false,
    saveFarmRecordDiary: (...a: unknown[]) => mockSave(...a),
}));

import { runFarmRecordPdf } from '@/app-layer/jobs/farm-record-pdf';
import { assertCanExport } from '@/app-layer/policies/common';
import { makeRequestContext } from '../helpers/make-context';

it('the register job may still build the document it saves', async () => {
    mockSave.mockResolvedValue({ fileRecordId: 'file-1' });
    const { generated } = await runFarmRecordPdf({ tenantId: 't1', taskId: 'task-1' });
    expect(generated).toBe(true);
    const ctx = mockSave.mock.calls[0][0];
    expect(() => assertCanExport(ctx)).not.toThrow();
    // Control: the check does refuse a role without the switch.
    expect(() => assertCanExport(makeRequestContext('READER'))).toThrow();
});

describe('the period ends on the farm\'s day, not the server\'s', () => {
    afterEach(() => { jest.useRealTimers(); });

    it.each([
        // 00:13 on 1 January in Bulgaria, still 31 December in UTC.
        ['2026-12-31T22:13:00Z', '2027-01-01', '2027-01-01'],
        // 02:30 on 15 July (UTC+3).
        ['2026-07-14T23:30:00Z', '2026-01-01', '2026-07-15'],
        ['2026-07-14T12:00:00Z', '2026-01-01', '2026-07-14'],
    ])('at %s it is %s to %s', async (now, from, to) => {
        jest.useFakeTimers({ now: new Date(now), doNotFake: ['nextTick', 'setImmediate', 'setTimeout'] });
        mockSave.mockClear();
        mockSave.mockResolvedValue({ fileRecordId: 'file-1' });
        await runFarmRecordPdf({ tenantId: 't1', taskId: 'task-1' });
        expect(mockSave.mock.calls[0][1]).toMatchObject({ from, to });
    });
});
