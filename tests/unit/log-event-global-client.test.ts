/**
 * Which transaction an audit row goes on, and what a lost one costs.
 *
 * `logEvent` takes a transaction and always writes on it; a caller without one
 * uses `logEventStandalone`, and the writer opens a transaction for it. Until
 * 2026-12-24 `logEvent` guessed from the client's shape ("a transaction client
 * has no `$transaction`"). On Prisma 7.10 it has one, so the guess always said
 * "global client" and every row went through a nested `tx.$transaction`. The
 * transaction client below carries `$transaction`, as Prisma's does.
 */
const mockOpened: string[] = [];
const mockInner = { sql: [] as string[], fail: false };

/** Records every statement, answering "the chain is empty". `fail` refuses the next insert. */
function mockRecorder(sink: { sql: string[]; fail: boolean }) {
    return {
        $executeRawUnsafe: async (q: string) => {
            sink.sql.push(q);
            if (sink.fail && /INSERT INTO "AuditLog"/.test(q)) {
                sink.fail = false;
                throw new Error('insert refused');
            }
            return 1;
        },
        $queryRawUnsafe: async <T,>(q: string) => {
            sink.sql.push(q);
            return [] as unknown as T;
        },
    };
}

jest.mock('@/lib/prisma', () => ({
    prisma: {
        $executeRawUnsafe: async (q: string) => mockOpened.push(`outside: ${q}`),
        $queryRawUnsafe: async (q: string) => mockOpened.push(`outside: ${q}`),
        $transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
            mockOpened.push('BEGIN');
            return fn(mockRecorder(mockInner));
        },
    },
}));

import { logEvent, logEventStandalone } from '@/app-layer/events/audit';
import { logger } from '@/lib/observability/logger';
import * as metrics from '@/lib/observability/metrics';
import { makeRequestContext } from '../helpers/make-context';

const payload = {
    action: 'AI_ADVISORY_REFUSED',
    entityType: 'AiAdvisory',
    entityId: 'req-1',
    details: 'no sources for high-stakes query',
    detailsJson: { category: 'custom' as const, event: 'ai_advisory' },
};
const ctx = makeRequestContext('ADMIN');
const isInsert = (q: string) => /INSERT INTO "AuditLog"/.test(q);

function transactionClient(fail = false) {
    const sink = { sql: [] as string[], fail };
    const $transaction = jest.fn(async () => {
        throw new Error('logEvent opened a nested transaction');
    });
    return { sink, $transaction, client: { ...mockRecorder(sink), $transaction } as never };
}

describe('logEvent and logEventStandalone', () => {
    let error: jest.SpyInstance;
    let counter: jest.SpyInstance;

    beforeEach(() => {
        mockOpened.length = 0;
        mockInner.sql = [];
        mockInner.fail = false;
        error = jest.spyOn(logger, 'error').mockImplementation(() => undefined);
        counter = jest.spyOn(metrics, 'recordAuditWriteFailure').mockImplementation(() => undefined);
    });
    afterEach(() => jest.restoreAllMocks());

    it('logEvent writes on the transaction it was given, best-effort inside a SAVEPOINT', async () => {
        const tx = transactionClient();
        await logEvent(tx.client, ctx, payload);

        expect(tx.$transaction).not.toHaveBeenCalled();
        expect(tx.sink.sql.some((q) => /^SAVEPOINT audit_sp_/.test(q))).toBe(true);
        expect(tx.sink.sql.some(isInsert)).toBe(true);
        expect(mockOpened).toEqual([]);
    });

    it('logEvent writes a fail-closed row with NO savepoint, so its failure aborts the caller', async () => {
        const tx = transactionClient(true);
        await expect(logEvent(tx.client, ctx, { ...payload, entityType: 'UserSession' })).rejects.toThrow('insert refused');

        expect(tx.$transaction).not.toHaveBeenCalled();
        expect(tx.sink.sql.some((q) => /SAVEPOINT/.test(q))).toBe(false);
    });

    it('two calls started together on one transaction do not interleave', async () => {
        const tx = transactionClient();
        await Promise.all([logEvent(tx.client, ctx, payload), logEvent(tx.client, ctx, payload)]);

        const marks = tx.sink.sql.filter((q) => /SAVEPOINT/.test(q)).map((q) => q.split(' ')[0]);
        expect(marks).toEqual(['SAVEPOINT', 'RELEASE', 'SAVEPOINT', 'RELEASE']);
        expect(tx.sink.sql.filter(isInsert)).toHaveLength(2);
    });

    it('a failed call does not fail the one queued behind it', async () => {
        const tx = transactionClient(true);
        await Promise.all([logEvent(tx.client, ctx, payload), logEvent(tx.client, ctx, payload)]);

        expect(tx.sink.sql.filter(isInsert)).toHaveLength(2);
        expect(error).toHaveBeenCalledTimes(1);
    });

    it('logEventStandalone gets a transaction of its own', async () => {
        await logEventStandalone(ctx, payload);

        expect(mockOpened).toEqual(['BEGIN']);
        expect(mockInner.sql.some(isInsert)).toBe(true);
        expect(mockInner.sql.some((q) => /SAVEPOINT/.test(q))).toBe(false);
        expect(error).not.toHaveBeenCalled();
    });

    it.each([
        ['a best-effort entity: reported and swallowed', 'AiAdvisory', false],
        ['a fail-closed entity: reported, then thrown', 'User', true],
    ])('a lost standalone row, %s', async (_name, entityType, throws) => {
        mockInner.fail = true;
        const write = logEventStandalone(ctx, { ...payload, entityType });
        await (throws ? expect(write).rejects.toThrow('insert refused') : expect(write).resolves.toBeUndefined());

        expect(error).toHaveBeenCalledWith(
            'audit.write_failed',
            expect.objectContaining({ stage: 'log-event-standalone', model: entityType, tenantId: ctx.tenantId }),
        );
        expect(counter).toHaveBeenCalledTimes(1);
    });
});
