/**
 * OD65: a direct conversation, and everything in it, is deleted 24 calendar
 * months after its last message (#3676).
 *
 * Real rows, real foreign keys and real files: what has to hold is that a file
 * and the row naming it never part company the wrong way round, and only the
 * database and the storage together can show that. Every rule has a row on each
 * side of it.
 */
const mockFlag = jest.fn<Promise<boolean>, [string, string | null]>();
jest.mock('@/lib/feature-flags', () => ({
    ...jest.requireActual('@/lib/feature-flags'),
    isFeatureEnabled: (key: string, userId: string | null) => mockFlag(key, userId),
}));

import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';

import { deleteDirectConversation } from '@/app-layer/jobs/direct-conversation-retention';
import {
    monthsBefore,
    RETENTION_FLAGS,
    runPersonalDataRetention,
    type PersonalDataRetentionOptions,
} from '@/app-layer/jobs/personal-data-retention';
import { DIRECT_CONVERSATION_RETENTION_MONTHS } from '@/lib/privacy/retention-periods';
import { getStorageProvider } from '@/lib/storage';
import { Prisma } from '@prisma/client';

import { DB_URL, DB_AVAILABLE } from './db-helper';

const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

const SFX = randomUUID().slice(0, 8);
const ALICE = `u-dcr-a-${SFX}`;
const BORIS = `u-dcr-b-${SFX}`;
const NOW = new Date();
const DAY = 86_400_000;
const LIMIT = monthsBefore(NOW, DIRECT_CONVERSATION_RETENTION_MONTHS);
const DUE = new Date(LIMIT.getTime() - DAY);
const NOT_YET = new Date(LIMIT.getTime() + DAY);
const LONG_AGO = new Date(LIMIT.getTime() - 400 * DAY);

let seq = 0;
const next = (prefix: string) => `${prefix}-${SFX}-${String(++seq).padStart(4, '0')}`;
const files: string[] = [];

/** `lastMessageAt` is what a send stamps; `null` is a conversation nobody wrote in. */
async function conversation(opts: { createdAt?: Date; lastMessageAt: Date | null }): Promise<string> {
    const id = next('dcr');
    await db.conversation.create({
        data: {
            id, state: 'ACCEPTED', initiatedByUserId: ALICE,
            createdAt: opts.createdAt ?? LONG_AGO, lastMessageAt: opts.lastMessageAt,
            participants: { create: [{ userId: ALICE }, { userId: BORIS }] },
        },
    });
    return id;
}
async function message(conversationId: string, createdAt: Date, extra: Partial<Prisma.DirectMessageUncheckedCreateInput> = {}) {
    return (await db.directMessage.create({
        data: { conversationId, senderUserId: ALICE, body: 'synthetic', createdAt, ...extra },
    })).id;
}
async function photo(conversationId: string, createdAt: Date) {
    const attachmentKey = `dm/${conversationId}/${randomUUID()}.jpg`;
    await getStorageProvider().write(attachmentKey, Buffer.from('synthetic photo'), { mimeType: 'image/jpeg' });
    files.push(attachmentKey);
    const id = await message(conversationId, createdAt, {
        body: null, attachmentKey, attachmentMime: 'image/jpeg', attachmentBytes: 15, attachmentSha256: 'x',
    });
    return { id, attachmentKey };
}
async function report(subjectId: string, status: string, subjectKind = 'DIRECT_MESSAGE') {
    const id = next('cr-dcr');
    await db.$executeRawUnsafe(
        `INSERT INTO "ContentReport"("id","subjectKind","subjectId","reasonCode","status","reporterUserId")
         VALUES ($1,$2::"ReportSubjectKind",$3,'MISLEADING_LISTING'::"ReportReasonCode",$4::"ReportStatus",$5)`,
        id, subjectKind, subjectId, status, BORIS,
    );
    await db.reportSnapshot.create({
        data: { reportId: id, subjectKind: subjectKind as 'DIRECT_MESSAGE', subjectId, body: 'copy' },
    });
    return id;
}

const there = async (id: string) => (await db.conversation.count({ where: { id } })) === 1;
const fileThere = (key: string) => getStorageProvider().head(key).then(() => true, () => false);
const sweep = (opts: PersonalDataRetentionOptions = {}) => runPersonalDataRetention({ db, now: NOW, ...opts });
/** A due date that is always true, to reach the deletion itself. */
const ALWAYS = Prisma.sql`true`;

describeFn('direct conversations, 24 months after the last message (OD65)', () => {
    beforeEach(() => mockFlag.mockImplementation(async (k) => k === RETENTION_FLAGS.directConversations));
    afterEach(async () => {
        jest.restoreAllMocks();
        mockFlag.mockReset();
        await db.conversation.deleteMany({ where: { initiatedByUserId: ALICE } });
    });
    afterAll(async () => {
        if (DB_AVAILABLE) {
            await db.$executeRawUnsafe(`DELETE FROM "ReportSnapshot" WHERE "reportId" LIKE $1`, `cr-dcr-${SFX}-%`);
            await db.$executeRawUnsafe(`DELETE FROM "ContentReport" WHERE "id" LIKE $1`, `cr-dcr-${SFX}-%`);
            for (const key of files) await getStorageProvider().delete(key).catch(() => undefined);
        }
        await db.$disconnect();
    });

    it('counts from the last message: a day past goes, a day short stays', async () => {
        const due = await conversation({ lastMessageAt: DUE });
        await message(due, LONG_AGO);
        await message(due, DUE);
        const notYet = await conversation({ lastMessageAt: NOT_YET });
        await message(notYet, LONG_AGO);
        await message(notYet, NOT_YET);

        const r = await sweep();
        expect(r.failed).toEqual([]);
        expect(r.enforced).toEqual(['directConversations']);
        expect(r.directConversations).toBeGreaterThanOrEqual(1);
        expect([await there(due), await there(notYet)]).toEqual([false, true]);
        // The old message of a conversation still in use stays with it.
        expect(await db.directMessage.count({ where: { conversationId: notYet } })).toBe(2);
    });

    it('counts from the opening when nobody wrote', async () => {
        const due = await conversation({ createdAt: DUE, lastMessageAt: null });
        const notYet = await conversation({ createdAt: NOT_YET, lastMessageAt: null });
        await sweep();
        expect([await there(due), await there(notYet)]).toEqual([false, true]);
    });

    it('a younger message holds the conversation whatever lastMessageAt says', async () => {
        const unstamped = await conversation({ lastMessageAt: null });
        await message(unstamped, NOT_YET);
        const stale = await conversation({ lastMessageAt: DUE });
        await message(stale, NOT_YET);
        await sweep();
        expect([await there(unstamped), await there(stale)]).toEqual([true, true]);
    });

    it('takes everything in it, and nothing of another conversation', async () => {
        const due = await conversation({ lastMessageAt: DUE });
        const first = await message(due, LONG_AGO);
        await message(due, DUE, { senderUserId: BORIS, replyToMessageId: first });
        await db.messageReaction.create({ data: { messageId: first, userId: BORIS, emoji: 'x' } });
        const gonePhoto = await photo(due, DUE);

        const kept = await conversation({ lastMessageAt: NOT_YET });
        const keptMessage = await message(kept, NOT_YET);
        await db.messageReaction.create({ data: { messageId: keptMessage, userId: BORIS, emoji: 'x' } });
        const keptPhoto = await photo(kept, NOT_YET);
        expect(await fileThere(gonePhoto.attachmentKey)).toBe(true);

        const r = await sweep();
        expect(r.directMessagesCascaded).toBeGreaterThanOrEqual(3);
        expect(r.directMessagePhotos).toBeGreaterThanOrEqual(1);

        const left = async (conversationId: string, messageId: string) => ({
            messages: await db.directMessage.count({ where: { conversationId } }),
            participants: await db.conversationParticipant.count({ where: { conversationId } }),
            reactions: await db.messageReaction.count({ where: { messageId } }),
        });
        expect(await left(due, first)).toEqual({ messages: 0, participants: 0, reactions: 0 });
        expect(await left(kept, keptMessage)).toEqual({ messages: 2, participants: 2, reactions: 1 });
        expect(await fileThere(gonePhoto.attachmentKey)).toBe(false);
        expect(await fileThere(keptPhoto.attachmentKey)).toBe(true);
    });

    it('an open report keeps the conversation; a decided one does not; the copy is never touched', async () => {
        const reported = async (status: string, kind?: string) => {
            const id = await conversation({ lastMessageAt: DUE });
            const { id: messageId, attachmentKey } = await photo(id, DUE);
            await message(id, DUE);
            return { id, attachmentKey, reportId: await report(messageId, status, kind) };
        };
        const received = await reported('RECEIVED');
        const triaged = await reported('TRIAGED');
        const actioned = await reported('ACTIONED');
        const rejected = await reported('REJECTED');
        // An EXCHANGE message that happens to carry the same id is another matter.
        const otherKind = await reported('RECEIVED', 'MESSAGE');

        const r = await sweep();
        expect(r.directConversationsHeld).toBeGreaterThanOrEqual(2);
        for (const c of [received, triaged]) {
            expect([await there(c.id), await fileThere(c.attachmentKey)]).toEqual([true, true]);
        }
        for (const c of [actioned, rejected, otherKind]) {
            expect([await there(c.id), await fileThere(c.attachmentKey)]).toEqual([false, false]);
        }
        const ids = [received, triaged, actioned, rejected, otherKind].map((c) => c.reportId);
        expect(await db.contentReport.count({ where: { id: { in: ids } } })).toBe(5);
        expect(await db.reportSnapshot.count({ where: { reportId: { in: ids } } })).toBe(5);

        // Decided: the next run takes it.
        await db.contentReport.update({ where: { id: received.reportId }, data: { status: 'REJECTED' } });
        await sweep();
        expect(await there(received.id)).toBe(false);
    });

    it.each([['the switch off', {}, false], ['a payload that asks for a dry run', { dryRun: true }, true]] as const)(
        'with %s it counts the same rows and changes nothing', async (_name, opts, flag) => {
            mockFlag.mockResolvedValue(flag);
            const before = await sweep(opts);
            const id = await conversation({ lastMessageAt: DUE });
            const { attachmentKey } = await photo(id, DUE);
            await message(id, DUE);
            const del = jest.spyOn(getStorageProvider(), 'delete');

            const r = await sweep(opts);
            expect(r.dryRun).toBe(true);
            expect(r.directConversations).toBe(before.directConversations + 1);
            expect(r.directMessagesCascaded).toBe(before.directMessagesCascaded + 2);
            expect(r.directMessagePhotos).toBe(before.directMessagePhotos + 1);
            expect(del).not.toHaveBeenCalled();
            expect(await db.directMessage.count({ where: { conversationId: id } })).toBe(2);
            expect(await fileThere(attachmentKey)).toBe(true);
        });

    it('a file that cannot be deleted keeps its message and its conversation, and tomorrow finishes', async () => {
        const id = await conversation({ lastMessageAt: DUE });
        const stuck = await photo(id, DUE);
        const loose = await photo(id, DUE);
        const other = await conversation({ lastMessageAt: DUE });

        const real = getStorageProvider().delete.bind(getStorageProvider());
        jest.spyOn(getStorageProvider(), 'delete').mockImplementation(async (key) => {
            if (key === stuck.attachmentKey) throw new Error('disk');
            return real(key);
        });
        const r = await sweep();
        expect(r.failed).toEqual(['directConversations']);
        // No message is left showing a photograph that is gone, and no file is
        // left without the row that says where it is.
        const rows = await db.directMessage.findMany({ where: { conversationId: id }, select: { attachmentKey: true } });
        expect(rows).toEqual([{ attachmentKey: stuck.attachmentKey }]);
        expect([await fileThere(stuck.attachmentKey), await fileThere(loose.attachmentKey)]).toEqual([true, false]);
        // It did not stop the next conversation.
        expect(await there(other)).toBe(false);

        jest.restoreAllMocks();
        expect((await sweep()).failed).toEqual([]);
        expect([await there(id), await fileThere(stuck.attachmentKey)]).toEqual([false, false]);
    });

    it('passes over a conversation it could not delete, one at a time', async () => {
        const stuckId = await conversation({ lastMessageAt: DUE });
        const stuck = await photo(stuckId, DUE);
        const behind = await conversation({ lastMessageAt: DUE });
        const real = getStorageProvider().delete.bind(getStorageProvider());
        jest.spyOn(getStorageProvider(), 'delete').mockImplementation(async (key) => {
            if (key === stuck.attachmentKey) throw new Error('disk');
            return real(key);
        });
        await sweep({ conversationChunk: 1, maxChunks: 1_000 });
        expect([await there(stuckId), await there(behind)]).toEqual([true, false]);
    });

    it('finishes a conversation whose file went but whose row did not', async () => {
        const id = await conversation({ lastMessageAt: DUE });
        const { attachmentKey } = await photo(id, DUE);
        await getStorageProvider().delete(attachmentKey); // the process stopped here
        const r = await sweep();
        expect(r.failed).toEqual([]);
        expect(await there(id)).toBe(false);
    });

    it('works through more photographs than one transaction takes', async () => {
        const id = await conversation({ lastMessageAt: DUE });
        const photos = [await photo(id, DUE), await photo(id, DUE), await photo(id, DUE)];
        expect(await deleteDirectConversation(db as never, id, ALWAYS, 1)).toBe('deleted');
        expect(await there(id)).toBe(false);
        for (const p of photos) expect(await fileThere(p.attachmentKey)).toBe(false);
    });

    it('asks again under the lock: one revived since it was chosen keeps its photographs', async () => {
        const id = await conversation({ lastMessageAt: DUE });
        const { attachmentKey } = await photo(id, DUE);
        const due = Prisma.sql`"lastMessageAt" < ${LIMIT}`;
        // Chosen while due; then somebody writes.
        await db.conversation.update({ where: { id }, data: { lastMessageAt: NOW } });
        expect(await deleteDirectConversation(db as never, id, due)).toBe('kept');
        expect([await there(id), await fileThere(attachmentKey)]).toEqual([true, true]);
    });

    it('a message being sent at that moment wins', async () => {
        const id = await conversation({ lastMessageAt: DUE });
        const { attachmentKey } = await photo(id, DUE);
        const due = Prisma.sql`"lastMessageAt" < ${LIMIT}`;
        let deleting!: Promise<string>;
        await db.$transaction(async (tx) => {
            // The send's own lock, held while the sweep arrives.
            await tx.$queryRaw`SELECT 1 AS one FROM "Conversation" WHERE "id" = ${id} FOR UPDATE`;
            deleting = deleteDirectConversation(db as never, id, due);
            await new Promise((resolve) => setTimeout(resolve, 300));
            await tx.conversation.update({ where: { id }, data: { lastMessageAt: NOW } });
        });
        expect(await deleting).toBe('kept');
        expect(await fileThere(attachmentKey)).toBe(true);
    });

    it('is bounded, and says when it stopped early', async () => {
        for (let i = 0; i < 2; i++) await conversation({ lastMessageAt: DUE });
        const r = await sweep({ conversationChunk: 1, maxChunks: 1 });
        expect(r.directConversations).toBe(1);
        expect(r.reachedCap).toEqual(['directConversations']);
    });

    it('nothing that hangs from a conversation or a message can stop the delete', async () => {
        const fks = await db.$queryRaw<{ child: string; parent: string; onDelete: string }[]>`
            SELECT c.conrelid::regclass::text AS child, c.confrelid::regclass::text AS parent,
                   c.confdeltype::text AS "onDelete"
            FROM pg_constraint c
            WHERE c.contype = 'f'
              AND c.confrelid IN ('"Conversation"'::regclass, '"DirectMessage"'::regclass)`;
        // Control: the three this was written against are found.
        expect(fks.map((f) => f.child)).toEqual(
            expect.arrayContaining(['"ConversationParticipant"', '"DirectMessage"', '"MessageReaction"']));
        // `c` cascades. `n` clears, allowed only for a reply's own quote.
        const wrong = fks.filter((f) => f.onDelete !== 'c'
            && !(f.onDelete === 'n' && f.child === '"DirectMessage"' && f.parent === '"DirectMessage"'));
        expect(wrong).toEqual([]);
    });
});
