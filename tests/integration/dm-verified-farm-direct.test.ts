/**
 * OD13 (#3859): an active member of a VERIFIED farm writes directly; everybody
 * else keeps the one-message request. Against a real database, because the
 * request rule is the database's and this must not have touched it.
 */
jest.mock('@/app-layer/jobs/queue', () => ({ __esModule: true, enqueue: jest.fn() }));

import { randomUUID } from 'crypto';

import prisma from '@/lib/prisma';
import { runInUserContext } from '@/lib/db-context';
import {
    markConversationRead,
    openConversationFromHandle,
    readConversation,
    respondToConversation,
    sendDirectMessage,
} from '@/app-layer/usecases/direct-messages';

import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const RUN = randomUUID().slice(0, 8);
const WRITER = `vd-writer-${RUN}`;
const READER = `vd-reader-${RUN}`;
/** WRITER belongs to MINE and OTHER; READER owns THEIRS, the farm written to. */
const MINE = `vd-mine-${RUN}`;
const OTHER = `vd-other-${RUN}`;
const THEIRS = `vd-theirs-${RUN}`;
const ctx = (userId: string) => ({ requestId: `req-${randomUUID()}`, userId, email: `${userId}@example.test` });

const verify = (tenantId: string, status: 'VERIFIED' | 'PENDING' | 'DISPUTED' = 'VERIFIED') =>
    prisma.farmIdentityClaim.create({
        data: { tenantId, eikHash: `hash-${randomUUID()}`, status, claimedByUserId: WRITER },
    });
const open = (slug?: string) => openConversationFromHandle(ctx(WRITER), THEIRS, slug);
const say = (who: string, conversationId: string, body = 'добър ден') =>
    sendDirectMessage(ctx(who), { conversationId, body });
const stateOf = async (id: string) =>
    (await prisma.conversation.findUniqueOrThrow({ where: { id }, select: { state: true } })).state;

describeFn('a member of a verified farm writes directly (OD13)', () => {
    beforeAll(async () => {
        for (const id of [WRITER, READER]) {
            await prisma.user.create({ data: { id, email: `${id}@example.test`, name: id } });
        }
        for (const id of [MINE, OTHER, THEIRS]) {
            await prisma.tenant.create({ data: { id, name: `Farm ${id}`, slug: id } });
        }
        await prisma.tenantMembership.createMany({
            data: [
                { tenantId: MINE, userId: WRITER, role: 'EDITOR', status: 'ACTIVE' },
                { tenantId: OTHER, userId: WRITER, role: 'EDITOR', status: 'ACTIVE' },
                { tenantId: THEIRS, userId: READER, role: 'OWNER', status: 'ACTIVE' },
            ],
        });
        await prisma.farmBrand.create({ data: { tenantId: THEIRS, handle: THEIRS, published: true } });
        await prisma.publicFarmProfile.create({
            data: { handle: THEIRS, displayName: `Farm ${THEIRS}`, projectedAt: new Date() },
        });
    });
    afterEach(async () => {
        await prisma.userBlock.deleteMany({ where: { blockerUserId: { in: [WRITER, READER] } } });
        await prisma.conversation.deleteMany({ where: { initiatedByUserId: { in: [WRITER, READER] } } });
        await prisma.farmIdentityClaim.deleteMany({ where: { tenantId: { in: [MINE, OTHER, THEIRS] } } });
        await prisma.tenantMembership.updateMany({
            where: { tenantId: MINE, userId: WRITER }, data: { status: 'ACTIVE' },
        });
    });
    afterAll(async () => {
        await prisma.publicFarmProfile.deleteMany({ where: { handle: THEIRS } });
        await prisma.farmBrand.deleteMany({ where: { tenantId: THEIRS } });
        await prisma.$transaction(async (tx) => {
            await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = 'replica'`);
            await tx.tenantMembership.deleteMany({ where: { tenantId: { in: [MINE, OTHER, THEIRS] } } });
        });
        await prisma.tenant.deleteMany({ where: { id: { in: [MINE, OTHER, THEIRS] } } });
        await prisma.user.deleteMany({ where: { id: { in: [WRITER, READER] } } });
    });

    it('needs no answer first, and the other person can write straight back', async () => {
        await verify(MINE);
        const { conversationId, state } = await open(MINE);
        expect(state).toBe('ACCEPTED');
        await say(WRITER, conversationId);
        await say(WRITER, conversationId, 'и още нещо');
        await say(READER, conversationId, 'здравейте');
        expect(await prisma.directMessage.count({ where: { conversationId } })).toBe(3);
    });

    it.each([
        ['a farm nobody has checked', async () => MINE],
        ['a farm still waiting', async () => { await verify(MINE, 'PENDING'); return MINE; }],
        ['a disputed farm', async () => { await verify(MINE, 'DISPUTED'); return MINE; }],
        ['no farm named, though one of theirs is verified', async () => { await verify(MINE); return undefined; }],
        ['another of their farms, not verified', async () => { await verify(OTHER); return MINE; }],
        ['only the farm written to being verified', async () => { await verify(THEIRS); return MINE; }],
    ])('still asks first with %s', async (_which, arrange) => {
        const { conversationId, state } = await open(await arrange());
        expect(state).toBe('REQUEST');
        await say(WRITER, conversationId);
        await expect(say(WRITER, conversationId, 'пак аз')).rejects.toMatchObject({ code: 'DM_REQUEST_AWAITING_REPLY' });
    });

    it('is refused to somebody who no longer works there', async () => {
        await verify(MINE);
        await prisma.tenantMembership.updateMany({
            where: { tenantId: MINE, userId: WRITER }, data: { status: 'REMOVED' },
        });
        await expect(open(MINE)).rejects.toMatchObject({ code: 'NOT_A_MEMBER_OF_THAT_FARM' });
    });

    it('a block wins, whoever made it and whenever', async () => {
        await verify(MINE);
        const block = (blockerUserId: string, blockedUserId: string) =>
            prisma.userBlock.create({ data: { blockerUserId, blockedUserId } });
        const { conversationId } = await open(MINE);
        await block(READER, WRITER);
        await expect(say(WRITER, conversationId)).rejects.toMatchObject({ code: 'CONVERSATION_NOT_FOUND' });
        await expect(open(MINE)).rejects.toMatchObject({ code: 'CONVERSATION_NOT_FOUND' });
        await prisma.userBlock.deleteMany({ where: { blockerUserId: READER } });
        await block(WRITER, READER);
        await expect(open(MINE)).rejects.toMatchObject({ code: 'CONVERSATION_NOT_FOUND' });
    });

    describe('a request sent before the farm was verified', () => {
        const request = async () => {
            const { conversationId } = await open(MINE);
            await say(WRITER, conversationId);
            return conversationId;
        };

        it('becomes direct when its sender opens it again', async () => {
            const id = await request();
            await verify(MINE);
            // Verification alone changes nothing that is already waiting.
            expect(await stateOf(id)).toBe('REQUEST');
            expect(await open(MINE)).toEqual({ conversationId: id, state: 'ACCEPTED' });
            await say(WRITER, id, 'пак аз');
        });

        it('and a no pressed while it was still on their screen is still a no', async () => {
            const id = await request();
            await verify(MINE);
            await open(MINE);
            expect(await respondToConversation(ctx(READER), id, 'DECLINE')).toEqual({ state: 'DECLINED' });
            await expect(say(WRITER, id, 'пак аз')).rejects.toMatchObject({ code: 'CONVERSATION_NOT_FOUND' });
        });

        it('which somebody who has already written back can no longer say', async () => {
            const id = await request();
            await verify(MINE);
            await open(MINE);
            await say(READER, id, 'здравейте');
            await expect(respondToConversation(ctx(READER), id, 'DECLINE'))
                .rejects.toMatchObject({ code: 'DM_REQUEST_ALREADY_ANSWERED' });
        });

        it('but not through a farm other than the one it was sent as', async () => {
            const id = await request();
            await verify(OTHER);
            expect((await open(OTHER)).state).toBe('REQUEST');
            expect(await stateOf(id)).toBe('REQUEST');
        });

        it('and not once it was declined', async () => {
            const id = await request();
            await respondToConversation(ctx(READER), id, 'DECLINE');
            await verify(MINE);
            expect((await open(MINE)).state).toBe('DECLINED');
            await expect(say(WRITER, id, 'пак аз')).rejects.toMatchObject({ code: 'CONVERSATION_NOT_FOUND' });
        });
    });

    it('never answers a request the OTHER person sent', async () => {
        const row = await prisma.conversation.create({
            data: {
                initiatedByUserId: READER,
                participants: { create: [{ userId: READER }, { userId: WRITER }] },
            },
        });
        await verify(MINE);
        expect(await open(MINE)).toEqual({ conversationId: row.id, state: 'REQUEST' });
    });

    it('shows its opener no «Видяно» until the other person has written', async () => {
        await verify(MINE);
        const { conversationId } = await open(MINE);
        const { createdAt, messageId } = await say(WRITER, conversationId);
        await markConversationRead(ctx(READER), conversationId, createdAt);
        const receipt = async () => (await readConversation(ctx(WRITER), conversationId)).readReceipt;
        expect(await receipt()).toBeNull();
        await say(READER, conversationId, 'здравейте');
        expect(await receipt()).toMatchObject({ messageId });
    });

    it('leaves the database rule as it was: a second message in a request is refused there too', async () => {
        const { conversationId } = await open(MINE);
        const insert = () => runInUserContext(ctx(WRITER), (db) => db.directMessage.create({
            data: { conversationId, senderUserId: WRITER, body: 'направо в базата' },
        }));
        await insert();
        await prisma.conversation.update({ where: { id: conversationId }, data: { lastMessageAt: new Date() } });
        await expect(insert()).rejects.toThrow(/row-level security|42501/);
        // And a person cannot declare their own request accepted.
        await runInUserContext(ctx(WRITER), (db) =>
            db.conversation.updateMany({ where: { id: conversationId }, data: { state: 'ACCEPTED' } }),
        ).catch(() => undefined);
        expect(await stateOf(conversationId)).toBe('REQUEST');
    });
});
