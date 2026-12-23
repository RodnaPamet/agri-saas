/**
 * The extraction sweep (#2671) — and what it does NOT stamp.
 *
 * Almost every assertion here is about `extractedAt`, because the queue IS the
 * unstamped set and so every decision about stamping is a decision about
 * whether work is lost or repeated:
 *
 *   · stamped too early  → the conversation is lost on any later failure;
 *   · stamped when skipped → turning the flag on, or paying for budget,
 *     silently skips every conversation that happened first;
 *   · never stamped      → the queue never drains and each run re-spends.
 *
 * None of those three throws, and all three look like a working job.
 */
const mockQueryRaw = jest.fn();
const mockConvUpdate = jest.fn();
const mockFactFindMany = jest.fn();
const mockFactCreate = jest.fn();
const mockFactUpdate = jest.fn();
const mockFactDelete = jest.fn();
const mockConvCount = jest.fn();
const mockTurnFindMany = jest.fn();
const mockTransaction = jest.fn();
const mockUserFindUnique = jest.fn();

jest.mock('@/lib/prisma', () => {
    const client = {
        $queryRaw: (...a: unknown[]) => mockQueryRaw(...a),
        $transaction: (...a: unknown[]) => mockTransaction(...a),
        assistantConversation: {
            update: (...a: unknown[]) => mockConvUpdate(...a),
            // The re-read just before the model call: still unread and not
            // deleted. One row unless a test says otherwise.
            count: (...a: unknown[]) => mockConvCount(...a),
        },
        user: { findUnique: (...a: unknown[]) => mockUserFindUnique(...a) },
        assistantMemoryFact: {
            findMany: (...a: unknown[]) => mockFactFindMany(...a),
            create: (...a: unknown[]) => mockFactCreate(...a),
            update: (...a: unknown[]) => mockFactUpdate(...a),
        },
    };
    return { __esModule: true, default: client, prisma: client };
});

jest.mock('@/lib/db-context', () => ({
    runInTenantContext: (_ctx: unknown, cb: (db: unknown) => unknown) =>
        cb({ assistantTurn: { findMany: (...a: unknown[]) => mockTurnFindMany(...a) } }),
}));

const mockIsFeatureEnabled = jest.fn();
jest.mock('@/lib/feature-flags', () => ({
    isFeatureEnabled: (...a: unknown[]) => mockIsFeatureEnabled(...a),
}));

const mockExtract = jest.fn();
jest.mock('@/app-layer/ai/memory-extractor', () => ({
    extractMemoryPoints: (...a: unknown[]) => mockExtract(...a),
}));

jest.mock('@/lib/observability/logger', () => ({
    logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { runMemoryExtract, DEFAULT_IDLE_MINUTES } from '@/app-layer/jobs/memory-extract';
import { codedForbidden } from '@/lib/errors/types';
import { AI_CONSENT_VERSION } from '@/lib/legal/ai-consent';

const CONV = { id: 'c1', tenantId: 't1', userId: 'u1' };
const AGREED = new Date('2026-12-22T08:00:00Z');
const BOTH_ON = {
    aiConsentAt: AGREED,
    aiConsentVersion: AI_CONSENT_VERSION,
    aiExtraDataConsentAt: AGREED,
    aiExtraDataConsentVersion: AI_CONSENT_VERSION,
    suspendedAt: null,
    deletionRequestedAt: null,
};

/** Capture what the transaction callback did, in order. */
function captureTx(): string[] {
    const order: string[] = [];
    mockTransaction.mockImplementation(async (cb: (tx: unknown) => Promise<void>) => {
        await cb({
            assistantMemoryFact: {
                create: (...a: unknown[]) => {
                    order.push('fact.create');
                    return mockFactCreate(...a);
                },
                update: (...a: unknown[]) => {
                    order.push('fact.update');
                    return mockFactUpdate(...a);
                },
                deleteMany: (...a: unknown[]) => {
                    order.push('fact.delete');
                    return mockFactDelete(...a);
                },
            },
            assistantConversation: {
                // The stamp is a conditional updateMany (the conversation may
                // have been deleted meanwhile); one mock records both shapes.
                updateMany: (...a: unknown[]) => {
                    order.push('conversation.update');
                    return mockConvUpdate(...a);
                },
            },
        });
    });
    return order;
}

beforeEach(() => {
    [mockQueryRaw, mockConvUpdate, mockFactFindMany, mockFactCreate, mockFactUpdate, mockFactDelete,
     mockTurnFindMany, mockTransaction, mockIsFeatureEnabled, mockExtract, mockUserFindUnique]
        .forEach((m) => m.mockReset());

    mockQueryRaw.mockResolvedValue([CONV]);
    mockUserFindUnique.mockResolvedValue(BOTH_ON);
    mockIsFeatureEnabled.mockResolvedValue(true);
    mockFactFindMany.mockResolvedValue([]);
    mockTurnFindMany.mockResolvedValue([
        { content: 'Отглеждам слънчоглед.', createdAt: new Date('2026-11-01T09:00:00Z') },
    ]);
    mockExtract.mockResolvedValue({ points: [], discarded: [] });
    mockFactCreate.mockResolvedValue({});
    mockFactUpdate.mockResolvedValue({});
    mockFactDelete.mockResolvedValue({ count: 1 });
    mockConvCount.mockReset();
    mockConvCount.mockResolvedValue(1);
    mockConvUpdate.mockResolvedValue({ count: 1 });
    mockTransaction.mockImplementation(async (cb: (tx: unknown) => Promise<void>) =>
        cb({
            assistantMemoryFact: { create: mockFactCreate, update: mockFactUpdate, deleteMany: mockFactDelete },
            assistantConversation: { updateMany: mockConvUpdate },
        }),
    );
});

describe('the queue', () => {
    it('reads only unstamped conversations past the idle cutoff, oldest first', async () => {
        await runMemoryExtract();
        const sql = String(mockQueryRaw.mock.calls[0][0]);
        expect(sql).toMatch(/"extractedAt" IS NULL/);
        expect(sql).toMatch(/ORDER BY (c\.)?"lastTurnAt" ASC/);
        // Prisma's tagged template hands the static parts as an array, so a
        // join puts a comma exactly where each value is BOUND. Asserting the
        // comma is therefore asserting the cutoff and the limit are
        // parameterised rather than interpolated into the SQL text.
        expect(sql).toMatch(/"lastTurnAt" <\s*,/);
        expect(sql).toMatch(/LIMIT\s*,/);
    });

    it('picks up only conversations whose person has agreed to AI processing, under the CURRENT text', async () => {
        // Owner ruling 2026-12-21: extraction sends a person's own words to
        // the provider, so a person who never agreed — or withdrew — is not
        // queued at all. The version is BOUND, so an older consent is not one.
        await runMemoryExtract();
        const sql = String(mockQueryRaw.mock.calls[0][0]);
        expect(sql).toMatch(/JOIN "User" u ON u\."id" = c\."userId"/);
        expect(sql).toMatch(/u\."aiConsentAt" IS NOT NULL/);
        expect(sql).toMatch(/u\."aiConsentVersion" =\s*,/);
        expect(mockQueryRaw.mock.calls[0]).toContain(AI_CONSENT_VERSION);
        // And the second switch (owner ruling 2026-12-22): remembered notes
        // are «extra data», so somebody with only the first switch on is skipped.
        expect(sql).toMatch(/u\."aiExtraDataConsentAt" IS NOT NULL/);
        expect(sql).toMatch(/u\."aiExtraDataConsentVersion" =\s*,/);
        expect(mockQueryRaw.mock.calls[0].filter((v: unknown) => v === AI_CONSENT_VERSION)).toHaveLength(2);
    });

    it('skips a suspended person and one who asked to be deleted, in the queue itself', async () => {
        // A suspended account is locked out of the assistant; a person leaving
        // must not have new notes learned about them in the 30 days. In the
        // WHERE, so `LIMIT` is not filled with rows the loop would throw away.
        await runMemoryExtract();
        const sql = String(mockQueryRaw.mock.calls[0][0]);
        expect(sql).toMatch(/u\."suspendedAt" IS NULL/);
        expect(sql).toMatch(/u\."deletionRequestedAt" IS NULL/);
    });

    it('is CROSS-tenant — no tenant filter, because the sweep must find every farm’s', async () => {
        await runMemoryExtract();
        const sql = String(mockQueryRaw.mock.calls[0][0]);
        expect(sql).not.toMatch(/"tenantId"\s*=/);
    });

    it('honours an overridden idle threshold', async () => {
        await runMemoryExtract({ idleMinutes: 1 });
        const cutoff = mockQueryRaw.mock.calls[0][1] as Date;
        const minutesAgo = (Date.now() - cutoff.getTime()) / 60_000;
        expect(minutesAgo).toBeGreaterThanOrEqual(0.9);
        expect(minutesAgo).toBeLessThan(DEFAULT_IDLE_MINUTES);
    });
});

describe('a DELETED exchange is never extracted from (#2695)', () => {
    /*
     * The worst omission in this job, and the least visible.
     *
     * Without `deletedAt IS NULL` the sweep reads a conversation the person
     * removed through «Какво помни асистентът» and writes a PROFILE POINT from
     * it. Rule 5 — "forgotten stays forgotten" — violated through a side door:
     * the point looks like any other, and the exchange it came from is gone
     * from every screen, so nothing a person or an operator can see says where
     * it came from.
     *
     * Asserted on the QUEUE rather than by simulating a deleted row, because
     * the queue is raw SQL and the clause either appears or it does not.
     */
    it('the queue excludes deleted conversations', async () => {
        await runMemoryExtract();
        const sql = String(mockQueryRaw.mock.calls[0][0]);
        expect(sql).toMatch(/"deletedAt" IS NULL/);
    });

    it('and still excludes already-extracted ones — both clauses, not one', async () => {
        // A regression that replaced rather than added would pass a test
        // asserting only the new clause.
        await runMemoryExtract();
        const sql = String(mockQueryRaw.mock.calls[0][0]);
        expect(sql).toMatch(/"extractedAt" IS NULL/);
        expect(sql).toMatch(/"deletedAt" IS NULL/);
    });
});

describe('what is NOT stamped — the three silent failures', () => {
    it('a person whose flag is OFF leaves the conversation QUEUED', async () => {
        mockIsFeatureEnabled.mockResolvedValue(false);
        const res = await runMemoryExtract();
        expect(mockConvUpdate).not.toHaveBeenCalled();
        expect(mockExtract).not.toHaveBeenCalled();
        expect(res.result.itemsSkipped).toBe(1);
        // Stamping here would mean enabling the flag silently skips every
        // conversation that happened while it was off.
    });

    it('a farm over its AI ceiling leaves the conversation QUEUED', async () => {
        // The gate lives inside `extractMemoryPoints` now, so the refusal
        // arrives from there. What matters to this job is unchanged: the row
        // is not stamped.
        mockExtract.mockRejectedValue(
            codedForbidden('AI_BUDGET_EXCEEDED', 'Monthly AI budget exhausted.'),
        );
        const res = await runMemoryExtract();
        expect(mockConvUpdate).not.toHaveBeenCalled();
        expect(res.result.itemsSkipped).toBe(1);
    });

    it('does NOT re-ask an exhausted tenant for every later conversation in the run', async () => {
        mockQueryRaw.mockResolvedValue([
            { id: 'c1', tenantId: 't1', userId: 'u1' },
            { id: 'c2', tenantId: 't1', userId: 'u2' },
            { id: 'c3', tenantId: 't1', userId: 'u3' },
        ]);
        mockExtract.mockRejectedValue(
            codedForbidden('AI_BUDGET_EXCEEDED', 'Monthly AI budget exhausted.'),
        );
        const res = await runMemoryExtract();
        // Attempted ONCE for the tenant, not once per conversation. The memo is
        // what stops two further extractor calls — each of which would reach
        // the gate and pay a usage aggregate for an answer that cannot change
        // inside one run.
        expect(mockExtract).toHaveBeenCalledTimes(1);
        expect(res.result.itemsSkipped).toBe(3);
    });

    it('but a DIFFERENT tenant in the same run is still attempted', async () => {
        mockQueryRaw.mockResolvedValue([
            { id: 'c1', tenantId: 't1', userId: 'u1' },
            { id: 'c2', tenantId: 't2', userId: 'u2' },
        ]);
        mockExtract
            .mockRejectedValueOnce(codedForbidden('AI_BUDGET_EXCEEDED', 'exhausted'))
            .mockResolvedValueOnce({ points: [], discarded: [] });
        const res = await runMemoryExtract();
        expect(mockExtract).toHaveBeenCalledTimes(2);
        expect(res.result.itemsActioned).toBe(1);
    });
});

describe('what IS stamped', () => {
    it('a conversation with no user turns — "looked and learned nothing" must drain', async () => {
        mockTurnFindMany.mockResolvedValue([]);
        const res = await runMemoryExtract();
        expect(mockConvUpdate).toHaveBeenCalledTimes(1);
        expect(mockExtract).not.toHaveBeenCalled();
        expect(res.result.itemsActioned).toBe(1);
    });

    it('a conversation that yielded no points — same reason', async () => {
        mockExtract.mockResolvedValue({ points: [], discarded: [] });
        const res = await runMemoryExtract();
        expect(mockConvUpdate).toHaveBeenCalledTimes(1);
        expect(res.result.itemsActioned).toBe(1);
    });
});

describe('the write', () => {
    it('stamps LAST, inside the same transaction as the facts', async () => {
        const order = captureTx();
        mockExtract.mockResolvedValue({
            points: [{ text: 'Отглежда слънчоглед', sourceQuote: 'Отглеждам слънчоглед' }],
            discarded: [],
        });
        await runMemoryExtract();
        // Stamping first loses the conversation on any failure in between.
        expect(order).toEqual(['fact.create', 'conversation.update']);
    });

    it('a supersede DELETES the older version, so «Изтрий» on the new one leaves nothing', async () => {
        captureTx();
        mockExtract.mockResolvedValue({
            points: [
                { text: 'Отглежда пшеница', sourceQuote: 'Отглеждам слънчоглед', supersedesId: 'f-old' },
            ],
            discarded: [],
        });
        await runMemoryExtract();
        // The older version holds the person's own sentence; kept beside the
        // new point it would survive «Изтрий» on that point (2026-12-22).
        // `userId` in the WHERE keeps the delete to this person's rows.
        expect(mockFactDelete).toHaveBeenCalledWith({ where: { id: 'f-old', userId: 'u1', editedByPerson: false } });
        expect(mockFactUpdate).not.toHaveBeenCalled();
    });

    it('writes the quote as evidence and never marks the point person-edited', async () => {
        captureTx();
        mockExtract.mockResolvedValue({
            points: [{ text: 'Отглежда слънчоглед', sourceQuote: 'Отглеждам слънчоглед' }],
            discarded: [],
        });
        await runMemoryExtract();
        const data = (mockFactCreate.mock.calls[0][0] as { data: Record<string, unknown> }).data;
        expect(data.sourceQuote).toBe('Отглеждам слънчоглед');  // rule 7
        expect(data.editedByPerson).toBe(false);                 // rule 6
        expect(data.userId).toBe('u1');
    });
});

describe('what reaches the model', () => {
    it('passes a ctx carrying the QUEUE ROW’s tenant, never a payload value', async () => {
        await runMemoryExtract();
        const ctx = mockExtract.mock.calls[0][0] as { tenantId: string };
        // The spend gate reads this, so the wrong tenant would charge the wrong
        // farm — and the payload deliberately has no tenantId at all, which is
        // why `MemoryExtractPayload` is on the tenant-isolation exemption list.
        expect(ctx.tenantId).toBe('t1');
    });

    it('reads ONLY the person’s own turns — never the assistant’s', async () => {
        await runMemoryExtract();
        const args = mockTurnFindMany.mock.calls[0][0] as { where: Record<string, unknown> };
        // An assistant turn can quote tool output, and rule 1 forbids a farm's
        // records entering a profile read across farms.
        expect(args.where.role).toBe('user');
        expect(args.where.conversationId).toBe('c1');
    });

    it('passes only CURRENT points: a superseded or deleted version never reaches the provider', async () => {
        mockFactFindMany.mockResolvedValue([
            { id: 'c', text: 'now', editedByPerson: false, deletedAt: null, supersededAt: null, sourceQuote: 'q3' },
        ]);
        await runMemoryExtract();
        const where = (mockFactFindMany.mock.calls[0][0] as { where: unknown }).where;
        // Both hold the person's sentence; sending them again would contradict
        // the deletion (2026-12-22). The retention sweep removes them.
        expect(where).toEqual({ userId: 'u1', deletedAt: null, supersededAt: null });
        const existing = mockExtract.mock.calls[0][2] as Array<{ id: string; refused: boolean }>;
        expect(existing.map((e) => [e.id, e.refused])).toEqual([['c', false]]);
    });

    it('bounds the turns by CHARACTERS as well as count', async () => {
        mockTurnFindMany.mockResolvedValue([
            { content: 'я'.repeat(11_000), createdAt: new Date('2026-11-01T09:00:00Z') },
            { content: 'я'.repeat(11_000), createdAt: new Date('2026-11-01T09:01:00Z') },
        ]);
        await runMemoryExtract();
        const turns = mockExtract.mock.calls[0][1] as Array<{ content: string }>;
        // One fits, the second would breach the ceiling. A count-only bound
        // cannot express this: 2 turns is under any count limit.
        expect(turns).toHaveLength(1);
    });
});

describe('a conversation deleted WHILE it was being extracted', () => {
    it('writes no points from it: the stamp is conditional and a miss rolls back', async () => {
        // The person pressed «Изтрий» while the model was answering, so the
        // row is gone by the time the job stamps it.
        mockConvUpdate.mockResolvedValue({ count: 0 });
        let committed = false;
        mockTransaction.mockImplementation(async (cb: (tx: unknown) => Promise<void>) => {
            await cb({
                assistantMemoryFact: { create: mockFactCreate, update: mockFactUpdate, deleteMany: mockFactDelete },
                assistantConversation: { updateMany: mockConvUpdate },
            });
            committed = true;
        });
        mockExtract.mockResolvedValue({
            points: [{ text: 'Отглежда слънчоглед', sourceQuote: 'Отглеждам слънчоглед' }],
            discarded: [],
        });
        const res = await runMemoryExtract();
        const args = mockConvUpdate.mock.calls[0][0] as { where: Record<string, unknown> };
        expect(args.where).toEqual({ id: 'c1', deletedAt: null, extractedAt: null });
        // The callback threw, so a real transaction rolled the point back.
        expect(committed).toBe(false);
        expect(res.result.itemsActioned).toBe(0);
        expect(res.result.itemsSkipped).toBe(1);
    });
});

describe('isolation', () => {
    it('one failing conversation does not stop the batch', async () => {
        mockQueryRaw.mockResolvedValue([
            { id: 'c1', tenantId: 't1', userId: 'u1' },
            { id: 'c2', tenantId: 't2', userId: 'u2' },
        ]);
        mockExtract.mockRejectedValueOnce(new Error('provider exploded')).mockResolvedValue({ points: [], discarded: [] });
        const res = await runMemoryExtract();
        expect(res.result.itemsScanned).toBe(2);
        expect(res.result.itemsActioned).toBe(1);
        expect(res.result.itemsSkipped).toBe(1);
        expect(res.result.success).toBe(true);
    });

    it('reports success WITH skips, and says how many stayed queued', async () => {
        mockIsFeatureEnabled.mockResolvedValue(false);
        const res = await runMemoryExtract();
        expect(res.result.success).toBe(true);
        expect(res.result.details).toMatchObject({ conversationsLeftQueued: 1 });
    });
});

/*
 * The queue SQL checks both switches when the batch is READ; a person may turn
 * either off while the batch runs. So they are re-read just before each
 * conversation is sent, and a switch that went off skips WITHOUT a stamp.
 */
describe('consent re-read just before the words are sent', () => {
    it.each([
        ['the first switch went off', { ...BOTH_ON, aiConsentAt: null, aiConsentVersion: null }],
        ['the second switch went off', { ...BOTH_ON, aiExtraDataConsentAt: null, aiExtraDataConsentVersion: null }],
        ['the second switch is on an older text', { ...BOTH_ON, aiExtraDataConsentVersion: '2026-12-21' }],
        ['the person is gone', null],
        ['the person was suspended meanwhile', { ...BOTH_ON, suspendedAt: new Date('2026-12-22T09:00:00Z') }],
        ['the person asked to be deleted meanwhile', { ...BOTH_ON, deletionRequestedAt: new Date('2026-12-22T09:00:00Z') }],
    ])('%s → nothing is sent and the conversation stays unstamped', async (_label, row) => {
        mockUserFindUnique.mockResolvedValue(row);
        await runMemoryExtract();
        expect(mockUserFindUnique).toHaveBeenCalledWith(
            expect.objectContaining({
                where: { id: 'u1' },
                select: expect.objectContaining({ suspendedAt: true, deletionRequestedAt: true }),
            }),
        );
        expect(mockExtract).not.toHaveBeenCalled();
        expect(mockConvUpdate).not.toHaveBeenCalled();
    });

    it('control: both still on → the conversation is sent', async () => {
        await runMemoryExtract();
        expect(mockExtract).toHaveBeenCalledTimes(1);
    });
    it('a person skipped at the re-read gives the batch slot back', async () => {
        // Batch of one: the first person withdrew mid-run, so the second
        // must still be extracted in this run rather than waiting a quarter hour.
        mockQueryRaw.mockResolvedValue([
            { id: 'c1', tenantId: 't1', userId: 'u-off' },
            { id: 'c2', tenantId: 't2', userId: 'u-on' },
        ]);
        mockUserFindUnique.mockImplementation(async (q: { where: { id: string } }) =>
            q.where.id === 'u-off' ? { ...BOTH_ON, aiExtraDataConsentAt: null } : BOTH_ON,
        );
        await runMemoryExtract({ limit: 1 });
        expect(mockExtract).toHaveBeenCalledTimes(1);
    });
});
