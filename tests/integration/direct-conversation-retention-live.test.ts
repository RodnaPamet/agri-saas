/**
 * The direct-conversation sweep against the real send, photo and report paths,
 * with the real flag table (#3676, OD65).
 *
 * `direct-conversation-retention.test.ts` holds the rule. This holds what
 * happens when somebody acts WHILE the sweep is inside a conversation, which is
 * the only time it could delete something that has just become somebody's.
 */
jest.mock('@/app-layer/jobs/queue', () => ({ __esModule: true, enqueue: jest.fn().mockResolvedValue(undefined) }));

import { randomUUID } from 'crypto';
import sharp from 'sharp';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';

import { monthsBefore, RETENTION_FLAGS, runPersonalDataRetention, runPersonalDataRetentionJob } from '@/app-layer/jobs/personal-data-retention';
import { sendDirectPhoto } from '@/app-layer/usecases/direct-message-photos';
import { sendDirectMessage } from '@/app-layer/usecases/direct-messages';
import { fileNotice } from '@/app-layer/usecases/trust-safety';
import { invalidateFlagCache } from '@/lib/feature-flags';
import prisma from '@/lib/prisma';
import { DIRECT_CONVERSATION_RETENTION_MONTHS } from '@/lib/privacy/retention-periods';
import { getStorageProvider } from '@/lib/storage';
import type { UserContext } from '@/app-layer/types';

import { DB_URL, DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const SFX = randomUUID().slice(0, 8);
const ALICE = `u-dca-a-${SFX}`;
const BORIS = `u-dca-b-${SFX}`;
const DAY = 86_400_000;
const NOW = new Date();
const LIMIT = monthsBefore(NOW, DIRECT_CONVERSATION_RETENTION_MONTHS);
const DUE = new Date(LIMIT.getTime() - DAY);
const LONG_AGO = new Date(LIMIT.getTime() - 400 * DAY);
const ctx = (userId: string): UserContext => ({ requestId: `req-${randomUUID()}`, userId, email: `${userId}@example.test` });

async function conversation(lastMessageAt: Date | null = DUE): Promise<string> {
    const { id } = await prisma.conversation.create({
        data: {
            state: 'ACCEPTED', initiatedByUserId: ALICE, createdAt: LONG_AGO, lastMessageAt,
            participants: { create: [{ userId: ALICE }, { userId: BORIS }] },
        },
        select: { id: true },
    });
    return id;
}
const text = async (conversationId: string, createdAt = DUE) => (await prisma.directMessage.create({
    data: { conversationId, senderUserId: ALICE, body: 'synthetic', createdAt }, select: { id: true },
})).id;
async function photo(conversationId: string, createdAt = DUE) {
    const attachmentKey = `dm/${conversationId}/${randomUUID()}.jpg`;
    await getStorageProvider().write(attachmentKey, Buffer.from('synthetic'), { mimeType: 'image/jpeg' });
    const { id } = await prisma.directMessage.create({
        data: { conversationId, senderUserId: ALICE, createdAt, attachmentKey, attachmentMime: 'image/jpeg', attachmentBytes: 9, attachmentSha256: 'x' },
        select: { id: true },
    });
    return { id, attachmentKey };
}
const there = async (id: string) => (await prisma.conversation.count({ where: { id } })) === 1;
const fileThere = (key: string) => getStorageProvider().head(key).then(() => true, () => false);
/** Every message left that names a photograph has its file. */
async function noBrokenPhotos(conversationId: string) {
    const rows = await prisma.directMessage.findMany({ where: { conversationId, attachmentKey: { not: null } }, select: { attachmentKey: true } });
    for (const r of rows) expect(await fileThere(r.attachmentKey!)).toBe(true);
}
async function flag(key: string, enabled: boolean | null) {
    await prisma.featureFlag.deleteMany({ where: { key } });
    if (enabled !== null) await prisma.featureFlag.create({ data: { key, enabled } });
    await invalidateFlagCache();
}
/** Runs `act` once, from inside the sweep, while it holds the conversation and is deleting its first file. */
function duringTheFirstFile<T>(act: () => Promise<T>) {
    const real = getStorageProvider().delete.bind(getStorageProvider());
    const started: { p?: Promise<PromiseSettledResult<T>> } = {};
    jest.spyOn(getStorageProvider(), 'delete').mockImplementation(async (key) => {
        if (!started.p) {
            started.p = act().then((value) => ({ status: 'fulfilled' as const, value }), (reason) => ({ status: 'rejected' as const, reason }));
            await Promise.race([started.p, new Promise((r) => setTimeout(r, 700))]);
        }
        return real(key);
    });
    return started;
}

describeFn('direct-conversation sweep, against live activity', () => {
    beforeEach(() => flag(RETENTION_FLAGS.directConversations, true));
    afterEach(async () => {
        jest.restoreAllMocks();
        await flag(RETENTION_FLAGS.directConversations, null);
        await flag(RETENTION_FLAGS.noticeScores, null);
        await prisma.conversation.deleteMany({ where: { initiatedByUserId: ALICE } });
    });
    afterAll(async () => {
        if (!DB_AVAILABLE) return;
        const reports = await prisma.contentReport.findMany({ where: { reporterUserId: { in: [ALICE, BORIS] } }, select: { id: true } });
        const ids = reports.map((r) => r.id);
        await prisma.reportSnapshot.deleteMany({ where: { reportId: { in: ids } } });
        await prisma.noticeScore.deleteMany({ where: { reportId: { startsWith: `cr-dca-${SFX}` } } });
        await prisma.contentReport.deleteMany({ where: { id: { in: ids } } });
    });

    it.each([['no flag row', null], ['the row off', false]] as const)('%s: the job deletes nothing and touches no file', async (_n, state) => {
        await flag(RETENTION_FLAGS.directConversations, state);
        const id = await conversation();
        const p = await photo(id);
        const reportId = `cr-dca-${SFX}-${state}`;
        await prisma.noticeScore.create({ data: { reportId, score: 1, rationale: 'r', model: 'm', createdAt: LONG_AGO } });
        const del = jest.spyOn(getStorageProvider(), 'delete');
        const { result } = await runPersonalDataRetentionJob({});
        const d = result.details as unknown as { enforced: string[]; directConversations: number; noticeScores: number };
        expect(d.enforced).not.toContain('directConversations');
        expect(d.enforced).not.toContain('noticeScores');
        expect(d.directConversations).toBeGreaterThanOrEqual(1);
        expect(d.noticeScores).toBeGreaterThanOrEqual(1);
        expect(del).not.toHaveBeenCalled();
        expect([await there(id), await fileThere(p.attachmentKey)]).toEqual([true, true]);
        expect(await prisma.noticeScore.count({ where: { reportId } })).toBe(1);
    });

    // One photograph is the last file, so only the statement that deletes the
    // rows can still stop; three show that the files after it are spared too.
    it.each([1, 3])('a report filed while the first of %d photographs is going keeps the rest', async (n) => {
        const id = await conversation();
        for (let i = 0; i < n; i++) await photo(id);
        const reported = await text(id);
        const other = await text(id);
        const filed = duringTheFirstFile(() => fileNotice({ subjectKind: 'DIRECT_MESSAGE', subjectId: reported, reasonCode: 'MISLEADING_LISTING' }, BORIS));
        const r = await runPersonalDataRetention({ now: NOW });
        const f = await filed.p!;
        expect(f.status).toBe('fulfilled');
        expect(r.failed).toEqual([]);
        expect(await there(id)).toBe(true);
        expect(await prisma.directMessage.count({ where: { id: { in: [reported, other] } } })).toBe(2);
        // Only the file that was going at that moment is gone, with its row.
        expect(await prisma.directMessage.count({ where: { conversationId: id, attachmentKey: { not: null } } })).toBe(n - 1);
        await noBrokenPhotos(id);
        const reportId = (f as PromiseFulfilledResult<{ id: string }>).value.id;
        expect(await prisma.reportSnapshot.findFirst({ where: { reportId }, select: { captureError: true } })).toEqual({ captureError: null });
    }, 60_000);

    it('a message sent while the sweep is inside is refused, not lost', async () => {
        const id = await conversation();
        await photo(id);
        const sent = duringTheFirstFile(() => sendDirectMessage(ctx(BORIS), { conversationId: id, body: 'synthetic' }));
        await runPersonalDataRetention({ now: NOW });
        const s = await sent.p!;
        expect(s.status).toBe(await there(id) ? 'fulfilled' : 'rejected');
        if (s.status === 'rejected') expect(s.reason).toMatchObject({ status: 404 });
    }, 60_000);

    it('a photo sent while the sweep is inside is refused and leaves no file', async () => {
        const id = await conversation();
        await photo(id);
        const bytes = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#123' } }).jpeg().toBuffer();
        const write = jest.spyOn(getStorageProvider(), 'write');
        const sent = duringTheFirstFile(() => sendDirectPhoto(ctx(BORIS), { conversationId: id, bytes }));
        await runPersonalDataRetention({ now: NOW });
        const s = await sent.p!;
        expect(s.status).toBe(await there(id) ? 'fulfilled' : 'rejected');
        expect(write).toHaveBeenCalledTimes(1);
        expect(await fileThere(write.mock.calls[0]![0])).toBe(await there(id));
    }, 60_000);

    it('sends racing the sweep: each is kept whole or refused', async () => {
        await prisma.$transaction(async (tx) => { await tx.$queryRaw`SELECT 1 AS one`; });
        const ids: string[] = [];
        for (let i = 0; i < 40; i++) { const id = await conversation(); await photo(id); ids.push(id); }
        let sends: Promise<(string | null)[]> | undefined;
        const real = getStorageProvider().delete.bind(getStorageProvider());
        jest.spyOn(getStorageProvider(), 'delete').mockImplementation(async (key) => {
            // From inside the first deletion, so the sends meet the sweep half way.
            sends ??= Promise.all([...ids].reverse().map((id) =>
                sendDirectMessage(ctx(BORIS), { conversationId: id, body: 'synthetic' }).then((m) => m.messageId, () => null)));
            return real(key);
        });
        await runPersonalDataRetention({ now: NOW });
        const outcomes = (await sends!).reverse();
        for (const [i, id] of ids.entries()) {
            const messageId = outcomes[i] ?? null;
            expect(await there(id)).toBe(messageId !== null);
            if (messageId) { expect(await prisma.directMessage.count({ where: { conversationId: id } })).toBe(2); await noBrokenPhotos(id); }
        }
    }, 120_000);

    it('a dry run works on a connection that cannot write, and its count is what the real run deletes', async () => {
        for (let i = 0; i < 3; i++) await photo(await conversation());
        const readOnly = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL, options: '-c default_transaction_read_only=on' }) });
        try {
            // Control: this connection does refuse a write.
            await expect(readOnly.$executeRawUnsafe(`DELETE FROM "NoticeScore" WHERE false`)).rejects.toThrow(/read-only/);
            const dry = await runPersonalDataRetention({ now: NOW, dryRun: true, db: readOnly as never });
            expect([dry.dryRun, dry.failed]).toEqual([true, []]);
            // Capped at two today; the rest go on the next run.
            const first = await runPersonalDataRetention({ now: NOW, conversationChunk: 1, maxChunks: 2 });
            expect([first.directConversations, first.reachedCap]).toEqual([2, ['directConversations']]);
            const second = await runPersonalDataRetention({ now: NOW });
            expect(first.directConversations + second.directConversations).toBe(dry.directConversations);
        } finally { await readOnly.$disconnect(); }
    });

    it('people and time zone: the other conversation of the same two stays; a Sofia session counts the same', async () => {
        const due = await conversation();
        const young = await conversation(new Date(LIMIT.getTime() + 60_000));
        const old = await conversation(new Date(LIMIT.getTime() - 60_000));
        const unstamped = await conversation(null);
        await text(unstamped, new Date(LIMIT.getTime() + 60_000));
        const url = new URL(DB_URL);
        for (const tz of ['Europe/Sofia', 'America/Los_Angeles']) {
            const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.toString(), options: `-c TimeZone=${tz}` }) });
            try {
                expect(await db.$queryRawUnsafe('SHOW TimeZone')).toEqual([{ TimeZone: tz }]);
                const a = await runPersonalDataRetention({ now: NOW, dryRun: true, db: db as never });
                const b = await runPersonalDataRetention({ now: NOW, dryRun: true });
                expect(a.directConversations).toBe(b.directConversations);
                expect(a.noticeScores).toBe(b.noticeScores);
            } finally { await db.$disconnect(); }
        }
        await runPersonalDataRetention({ now: NOW });
        expect([await there(due), await there(old), await there(young), await there(unstamped)]).toEqual([false, false, true, true]);
        expect(await prisma.conversationParticipant.count({ where: { conversationId: { in: [young, unstamped] } } })).toBe(4);
    });

    it.each([
        ['2028-02-29T04:35:00Z', '2026-02-28T04:35:00.000Z'],
        ['2030-02-28T04:35:00Z', '2028-02-28T04:35:00.000Z'],
        ['2028-12-31T23:59:59Z', '2026-12-31T23:59:59.000Z'],
        ['2027-03-31T00:00:00Z', '2025-03-31T00:00:00.000Z'],
        ['2028-03-01T00:30:00Z', '2026-03-01T00:30:00.000Z'],
    ])('24 months before %s is %s', (now, expected) => {
        expect(monthsBefore(new Date(now), 24).toISOString()).toBe(expected);
    });
});
