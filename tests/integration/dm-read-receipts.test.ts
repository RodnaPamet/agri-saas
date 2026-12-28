/**
 * «Видяно» in direct messages (OD19, #3859), against a real database.
 *
 * The rule is symmetric and it is the server's: whoever turns it off neither
 * shows nor sees. Every refusal here sits beside the same call answering, so
 * a receipt that never appeared at all could not pass.
 */
jest.mock('@/app-layer/jobs/queue', () => ({ __esModule: true, enqueue: jest.fn() }));

import { randomUUID } from 'crypto';

import sharp from 'sharp';

import prisma from '@/lib/prisma';
import { updateOwnReadReceipts } from '@/lib/account/read-receipts';
import { sendDirectPhoto } from '@/app-layer/usecases/direct-message-photos';
import { logger } from '@/lib/observability/logger';
import {
    addReaction,
    deleteDirectMessage,
    markConversationRead,
    readConversation,
    respondToConversation,
    sendDirectMessage,
} from '@/app-layer/usecases/direct-messages';

import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const RUN = randomUUID().slice(0, 8);
const A = `rr-a-${RUN}`;
const B = `rr-b-${RUN}`;
const ctx = (userId: string) => ({ requestId: `req-${randomUUID()}`, userId, email: `${userId}@example.test` });

let conversationId: string;

async function open(state: 'REQUEST' | 'ACCEPTED' = 'ACCEPTED') {
    const row = await prisma.conversation.create({
        data: { state, initiatedByUserId: A, participants: { create: [{ userId: A }, { userId: B }] } },
        select: { id: true },
    });
    conversationId = row.id;
}
const send = (from: string, body = 'добър ден') => sendDirectMessage(ctx(from), { conversationId, body });
const receiptFor = async (who: string) => (await readConversation(ctx(who), conversationId)).readReceipt;
const read = (who: string, at: Date) => markConversationRead(ctx(who), conversationId, at);

describeFn('«Видяно» (OD19)', () => {
    beforeAll(async () => {
        for (const id of [A, B]) {
            await prisma.user.create({ data: { id, email: `${id}@example.test`, name: id } });
        }
    });
    beforeEach(async () => {
        await prisma.userBlock.deleteMany({ where: { blockerUserId: { in: [A, B] } } });
        await prisma.user.updateMany({
            where: { id: { in: [A, B] } },
            data: { readReceiptsEnabled: true, deletionRequestedAt: null },
        });
        await open();
    });
    afterAll(async () => {
        await prisma.userBlock.deleteMany({ where: { blockerUserId: { in: [A, B] } } });
        await prisma.conversation.deleteMany({ where: { initiatedByUserId: A } });
        await prisma.user.deleteMany({ where: { id: { in: [A, B] } } });
    });

    it('is on for a new person, and names the newest message seen, by the server clock', async () => {
        const first = await send(A);
        expect(await receiptFor(A)).toBeNull();

        const before = Date.now();
        await read(B, first.createdAt);
        const receipt = await receiptFor(A);
        expect(receipt?.messageId).toBe(first.messageId);
        expect(receipt!.readAt.getTime()).toBeGreaterThanOrEqual(before);
        expect(receipt!.readAt.getTime()).toBeLessThanOrEqual(Date.now());

        // The one after it has not been seen, and the receipt stays put.
        await send(A, 'още нещо');
        expect((await receiptFor(A))?.messageId).toBe(first.messageId);
        // Nor does B, who wrote nothing, have anything to be shown.
        expect(await receiptFor(B)).toBeNull();
    });

    it('does not move when somebody merely comes back: it never tells when they were here', async () => {
        const first = await send(A);
        await read(B, first.createdAt);
        const seen = (await receiptFor(A))!.readAt;
        await new Promise((r) => setTimeout(r, 20));
        await read(B, new Date());
        expect((await receiptFor(A))!.readAt).toEqual(seen);
        // The cursor itself did move, so the visit was real.
        const mine = await readConversation(ctx(B), conversationId);
        expect(mine.lastReadAt!.getTime()).toBeGreaterThan(first.createdAt.getTime());
    });

    it('a phone whose clock is wrong says nothing false', async () => {
        const first = await send(A);
        await read(B, new Date(first.createdAt.getTime() - 60_000));
        expect(await receiptFor(A)).toBeNull();
        const now = Date.now();
        await read(B, new Date(now + 86_400_000));
        expect((await receiptFor(A))!.readAt.getTime()).toBeLessThan(now + 60_000);
    });

    it.each([['the one asking', A], ['the one who read', B]])('off for %s hides it from both, and on again shows it', async (_which, who) => {
        const mine = await send(A);
        await read(B, mine.createdAt);
        const theirs = await send(B);
        await read(A, theirs.createdAt);
        expect(await receiptFor(A)).not.toBeNull();
        expect(await receiptFor(B)).not.toBeNull();

        await updateOwnReadReceipts(who, false);
        expect(await receiptFor(A)).toBeNull();
        expect(await receiptFor(B)).toBeNull();

        await updateOwnReadReceipts(who, true);
        expect(await receiptFor(A)).not.toBeNull();
    });

    it.each([['the writer', A], ['the reader', B]])('what was read while %s had it off is not revealed by turning it on', async (_which, who) => {
        const mine = await send(A);
        await updateOwnReadReceipts(who, false);
        await read(B, mine.createdAt);
        await updateOwnReadReceipts(who, true);
        expect(await receiptFor(A)).toBeNull();
        // Nor by coming back to it: that would be today's time on an old
        // reading, and would say when they were here.
        await read(B, new Date());
        expect(await receiptFor(A)).toBeNull();
        // The control: a new message, read with it on.
        const next = await send(A);
        await read(B, next.createdAt);
        expect((await receiptFor(A))?.messageId).toBe(next.messageId);
    });

    it('a message read before receipts existed gets none when it is opened again', async () => {
        const old = await send(A);
        await prisma.conversationParticipant.updateMany({
            where: { conversationId, userId: B }, data: { lastReadAt: old.createdAt },
        });
        await read(B, new Date());
        expect(await receiptFor(A)).toBeNull();
    });

    it('writing leaves one\'s own message read, but never passes over what was not', async () => {
        const cursor = async (userId: string) => (await prisma.conversationParticipant.findFirstOrThrow({
            where: { conversationId, userId }, select: { lastReadAt: true },
        })).lastReadAt;
        const first = await send(A);
        expect(await cursor(A)).toEqual(first.createdAt);
        await send(B);
        // B had not read the first one, and answering does not say they had.
        expect(await cursor(B)).toBeNull();
        expect(await receiptFor(A)).toBeNull();
        await read(B, first.createdAt);
        expect((await receiptFor(A))?.messageId).toBe(first.messageId);
    });

    it('a photograph leaves its sender caught up too, and the words after it', async () => {
        const cursor = async (userId: string) => (await prisma.conversationParticipant.findFirstOrThrow({
            where: { conversationId, userId }, select: { lastReadAt: true },
        })).lastReadAt;
        const bytes = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#0a0' } }).jpeg().toBuffer();
        const photo = await sendDirectPhoto(ctx(A), { conversationId, bytes });
        expect(await cursor(A)).toEqual(photo.createdAt);
        const words = await send(A);
        expect(await cursor(A)).toEqual(words.createdAt);
        // B has read none of it, and a photograph of theirs does not say so.
        await sendDirectPhoto(ctx(B), { conversationId, bytes });
        expect(await cursor(B)).toBeNull();
    });

    describe('when the database fails half way', () => {
        afterEach(() => jest.restoreAllMocks());

        it('a reading is recorded whole or not at all, so asking again records it', async () => {
            const mine = await send(A);
            jest.spyOn(prisma.user, 'count').mockRejectedValueOnce(new Error('no database'));
            await expect(read(B, mine.createdAt)).rejects.toThrow('no database');
            const row = await prisma.conversationParticipant.findFirstOrThrow({
                where: { conversationId, userId: B }, select: { lastReadAt: true },
            });
            expect(row.lastReadAt).toBeNull();
            await read(B, mine.createdAt);
            expect((await receiptFor(A))?.messageId).toBe(mine.messageId);
        });

        it('an answer to a request stands, and the lost receipt is logged', async () => {
            await open('REQUEST');
            const mine = await send(A);
            await read(B, mine.createdAt);
            const logged = jest.spyOn(logger, 'error').mockImplementation(() => undefined);
            jest.spyOn(prisma.user, 'count').mockRejectedValueOnce(new Error('no database'));
            expect(await respondToConversation(ctx(B), conversationId, 'ACCEPT')).toEqual({ state: 'ACCEPTED' });
            expect(logged).toHaveBeenCalledWith('dm.receipt_not_recorded', expect.objectContaining({ conversationId }));
            expect(await receiptFor(A)).toBeNull();
        });
    });

    it('an unanswered request tells nothing, even though it was read', async () => {
        await open('REQUEST');
        const first = await send(A);
        await read(B, first.createdAt);
        expect(await receiptFor(A)).toBeNull();
        const stored = await prisma.conversationParticipant.findFirst({
            where: { conversationId, userId: B }, select: { receiptAt: true, lastReadAt: true },
        });
        expect(stored).toEqual({ receiptAt: null, lastReadAt: first.createdAt });

        // Accepting is what tells it, with the time of accepting.
        const before = Date.now();
        await respondToConversation(ctx(B), conversationId, 'ACCEPT');
        expect((await receiptFor(A))!.readAt.getTime()).toBeGreaterThanOrEqual(before);
        expect((await receiptFor(A))?.messageId).toBe(first.messageId);
    });

    it('a block hides it from the blocker, and nothing is recorded under one', async () => {
        const mine = await send(A);
        await read(B, mine.createdAt);
        expect(await receiptFor(A)).not.toBeNull();
        await prisma.userBlock.create({ data: { blockerUserId: A, blockedUserId: B } });
        // A keeps the history and loses the receipt; B sees no conversation.
        expect(await receiptFor(A)).toBeNull();
        await expect(readConversation(ctx(B), conversationId)).rejects.toMatchObject({ code: 'CONVERSATION_NOT_FOUND' });

        await open();
        const later = await send(A).catch(() => null);
        expect(later).toBeNull();
        await prisma.userBlock.deleteMany({ where: { blockerUserId: A } });
        const after = await send(A);
        await prisma.userBlock.create({ data: { blockerUserId: B, blockedUserId: A } });
        await read(B, after.createdAt);
        await prisma.userBlock.deleteMany({ where: { blockerUserId: B } });
        expect(await receiptFor(A)).toBeNull();
    });

    it('is hidden for somebody who asked to be deleted, and never names a deleted message', async () => {
        await send(A);
        const second = await send(A);
        await read(B, second.createdAt);
        await deleteDirectMessage(ctx(A), second.messageId);
        // Not on the one before it either: that was seen at another time.
        expect(await receiptFor(A)).toBeNull();

        const third = await send(A);
        await read(B, third.createdAt);
        expect((await receiptFor(A))?.messageId).toBe(third.messageId);
        await prisma.user.update({ where: { id: B }, data: { deletionRequestedAt: new Date() } });
        expect(await receiptFor(A)).toBeNull();
    });

    it('nobody outside the conversation can record one', async () => {
        const mine = await send(A);
        await markConversationRead(ctx(`outsider-${RUN}`), conversationId, new Date());
        expect(await receiptFor(A)).toBeNull();
        // Reacting is not reading.
        await addReaction(ctx(B), mine.messageId, '👍');
        expect(await receiptFor(A)).toBeNull();
    });
});
