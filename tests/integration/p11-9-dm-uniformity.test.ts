/**
 * P11.9 — direct messages answer ONE way, whichever path asks.
 *
 * Owner rulings 2026-12-21, each asserted against a real database because each
 * is a statement about which rows a path can see:
 *
 *   §1 Block visibility uses the PARTICIPANT list, not the message senders. A
 *      counterparty who never wrote and then blocked the caller must hide the
 *      timeline, the photograph and the answer to a request — the same
 *      not-found the inbox and `sendDirectMessage` already gave.
 *   §2 Reactions and edits wait for ACCEPTED, for both people. A pending
 *      request is a coded refusal (both sides can see the state); a declined
 *      one is the silent not-found. Reactions are capped per (message, person).
 *   §3 A declined request is a not-found to the person who opened it.
 *   §4 Concurrent opens for one pair create ONE conversation.
 *   §5 An animated photograph is refused rather than stored with its metadata.
 *
 * Every refusal that is meant to be silent is asserted as a COMPARISON with a
 * genuinely missing subject, the `person-block-is-silent` shape: "it was
 * refused" is not the property.
 */
jest.mock('@/app-layer/jobs/queue', () => ({
    __esModule: true,
    enqueue: jest.fn().mockResolvedValue(undefined),
}));

import { randomUUID } from 'crypto';

import sharp from 'sharp';

import prisma from '@/lib/prisma';
import { getStorageProvider } from '@/lib/storage';
import type { UserContext } from '@/app-layer/types';
import {
    openConversationFromHandle,
    sendDirectMessage,
    respondToConversation,
    readConversation,
    editDirectMessage,
    addReaction,
    DM_MAX_REACTIONS_PER_MESSAGE,
} from '@/app-layer/usecases/direct-messages';
import { sendDirectPhoto, readDirectPhoto } from '@/app-layer/usecases/direct-message-photos';

import { DB_AVAILABLE } from './db-helper';
import { hardDeleteTenants } from '../helpers/db';

const describeFn = DB_AVAILABLE ? describe : describe.skip;

const SFX = randomUUID().slice(0, 8);
const A = `u-p119-a-${SFX}`;
const B = `u-p119-b-${SFX}`;
const OWNER = `u-p119-owner-${SFX}`;
const USERS = [A, B, OWNER];
const TENANT = `t-p119-${SFX}`;
const HANDLE = `p119-${SFX}`;

function ctxFor(userId: string): UserContext {
    return { requestId: `req-${randomUUID()}`, userId, email: `${userId}@example.test` };
}

async function refusalOf(fn: () => Promise<unknown>): Promise<Record<string, unknown>> {
    try {
        await fn();
        return { threw: false };
    } catch (err) {
        const e = err as { code?: string; status?: number; message?: string; name?: string };
        return { name: e.name, code: e.code, status: e.status, message: e.message };
    }
}

let seq = 0;
/** A conversation between A (who opened it) and B, built directly. */
async function conversation(state: 'REQUEST' | 'ACCEPTED' | 'DECLINED'): Promise<string> {
    const id = `cv-p119-${SFX}-${++seq}`;
    await prisma.conversation.create({
        data: {
            id,
            state,
            initiatedByUserId: A,
            participants: { create: [{ userId: A }, { userId: B }] },
        },
    });
    return id;
}

/** A message written straight to the table, so the fixture does not depend on the send path's rules. */
async function message(conversationId: string, sender: string, body: string): Promise<string> {
    const m = await prisma.directMessage.create({
        data: { conversationId, senderUserId: sender, body },
        select: { id: true, createdAt: true },
    });
    await prisma.conversation.update({
        where: { id: conversationId },
        data: { lastMessageAt: m.createdAt },
    });
    return m.id;
}

async function block(blocker: string, blocked: string): Promise<void> {
    await prisma.$executeRawUnsafe(
        `INSERT INTO "UserBlock"("id","blockerUserId","blockedUserId") VALUES ($1,$2,$3)`,
        `ub-p119-${randomUUID()}`, blocker, blocked,
    );
}

async function unblockAll(): Promise<void> {
    await prisma.$executeRawUnsafe(
        `DELETE FROM "UserBlock" WHERE "blockerUserId" = ANY($1::text[]) OR "blockedUserId" = ANY($1::text[])`,
        USERS,
    );
}

describeFn('P11.9 — direct-message uniformity', () => {
    beforeAll(async () => {
        await prisma.tenant.create({
            data: { id: TENANT, name: `P11.9 ${SFX}`, slug: `p119-${SFX}` },
        });
        for (const id of USERS) {
            await prisma.user.create({ data: { id, email: `${id}@example.test`, name: id } });
        }
        await prisma.tenantMembership.create({
            data: { id: `tm-p119-${SFX}`, tenantId: TENANT, userId: OWNER, role: 'OWNER', status: 'ACTIVE' },
        });
        await prisma.farmBrand.create({ data: { id: `fb-p119-${SFX}`, tenantId: TENANT, handle: HANDLE } });
        await prisma.publicFarmProfile.create({
            data: { handle: HANDLE, displayName: `P11.9 ${SFX}`, projectedAt: new Date() },
        });
    }, 60_000);

    afterEach(unblockAll);

    afterAll(async () => {
        const convs = await prisma.$queryRawUnsafe<Array<{ id: string }>>(
            `SELECT DISTINCT "conversationId" AS id FROM "ConversationParticipant" WHERE "userId" = ANY($1::text[])`,
            USERS,
        );
        const ids = convs.map((c) => c.id);
        const keys = await prisma.directMessage.findMany({
            where: { conversationId: { in: ids } },
            select: { attachmentKey: true },
        });
        for (const k of keys) {
            if (k.attachmentKey) await getStorageProvider().delete(k.attachmentKey).catch(() => undefined);
        }
        if (ids.length > 0) {
            await prisma.$executeRawUnsafe(`DELETE FROM "Conversation" WHERE "id" = ANY($1::text[])`, ids);
        }
        await unblockAll();
        await prisma.$executeRawUnsafe(`DELETE FROM "PublicFarmProfile" WHERE "handle" = $1`, HANDLE);
        await prisma.$executeRawUnsafe(`DELETE FROM "FarmBrand" WHERE "tenantId" = $1`, TENANT);
        await hardDeleteTenants(prisma as never, [TENANT]);
        await prisma.$executeRawUnsafe(`DELETE FROM "User" WHERE "id" = ANY($1::text[])`, USERS);
    }, 60_000);

    describe('§1 a block hides the conversation on every read, whoever has written', () => {
        it('the timeline: a recipient who NEVER WROTE and then blocked the requester hides it', async () => {
            const conv = await conversation('REQUEST');
            await message(conv, A, 'здравейте');

            // Control: before the block the requester reads it.
            expect((await readConversation(ctxFor(A), conv)).messages).toHaveLength(1);

            await block(B, A);
            const blocked = await refusalOf(() => readConversation(ctxFor(A), conv));
            const missing = await refusalOf(() => readConversation(ctxFor(A), `cv-nope-${randomUUID()}`));
            expect(blocked).toMatchObject({ code: 'CONVERSATION_NOT_FOUND' });
            expect(blocked).toEqual(missing);

            // The blocker keeps their history — visibility is one-directional.
            expect((await readConversation(ctxFor(B), conv)).messages).toHaveLength(1);
        });

        it('answering a request: the requester who blocked the recipient has hidden it from them', async () => {
            const conv = await conversation('REQUEST');
            await message(conv, A, 'заявка');
            await block(A, B);

            const blocked = await refusalOf(() => respondToConversation(ctxFor(B), conv, 'ACCEPT'));
            const missing = await refusalOf(() =>
                respondToConversation(ctxFor(B), `cv-nope-${randomUUID()}`, 'ACCEPT'),
            );
            expect(blocked).toMatchObject({ code: 'CONVERSATION_NOT_FOUND' });
            expect(blocked).toEqual(missing);
            const row = await prisma.conversation.findUniqueOrThrow({ where: { id: conv }, select: { state: true } });
            expect(row.state).toBe('REQUEST');
        });

        it('the photograph: a blocked participant cannot fetch the bytes by message id', async () => {
            const conv = await conversation('ACCEPTED');
            const jpeg = await sharp({
                create: { width: 16, height: 12, channels: 3, background: { r: 5, g: 100, b: 30 } },
            }).jpeg().toBuffer();
            const { messageId } = await sendDirectPhoto(ctxFor(B), { conversationId: conv, bytes: jpeg });

            // Control: A can fetch it before the block.
            const before = await readDirectPhoto(ctxFor(A), messageId);
            expect(before.sizeBytes).toBeGreaterThan(0);

            await block(B, A);
            const blocked = await refusalOf(() => readDirectPhoto(ctxFor(A), messageId));
            const missing = await refusalOf(() => readDirectPhoto(ctxFor(A), `dm-nope-${randomUUID()}`));
            expect(blocked).toMatchObject({ code: 'CONVERSATION_NOT_FOUND' });
            expect(blocked).toEqual(missing);

            // The blocker still reads their own photograph.
            const own = await readDirectPhoto(ctxFor(B), messageId);
            expect(own.sizeBytes).toBe(before.sizeBytes);
        });
    });

    describe('§2 reactions and edits wait for ACCEPTED, for both people', () => {
        it('a PENDING request refuses the requester’s edit and both people’s reactions, with a code', async () => {
            const conv = await conversation('REQUEST');
            const first = await message(conv, A, 'първо');

            expect(await refusalOf(() => editDirectMessage(ctxFor(A), first, 'поправено')))
                .toMatchObject({ code: 'DM_REQUEST_NOT_ACCEPTED' });
            expect(await refusalOf(() => addReaction(ctxFor(B), first, '👍')))
                .toMatchObject({ code: 'DM_REQUEST_NOT_ACCEPTED' });
            expect(await refusalOf(() => addReaction(ctxFor(A), first, '👍')))
                .toMatchObject({ code: 'DM_REQUEST_NOT_ACCEPTED' });

            const row = await prisma.directMessage.findUniqueOrThrow({
                where: { id: first }, select: { body: true, editedAt: true },
            });
            expect(row).toEqual({ body: 'първо', editedAt: null });
            expect(await prisma.messageReaction.count({ where: { messageId: first } })).toBe(0);
        });

        it('a DECLINED request answers the silent not-found, the same as a missing message', async () => {
            const conv = await conversation('DECLINED');
            const first = await message(conv, A, 'отказано');
            const nope = `dm-nope-${randomUUID()}`;

            const edit = await refusalOf(() => editDirectMessage(ctxFor(A), first, 'x'));
            expect(edit).toMatchObject({ code: 'MESSAGE_NOT_FOUND' });
            expect(edit).toEqual(await refusalOf(() => editDirectMessage(ctxFor(A), nope, 'x')));

            const react = await refusalOf(() => addReaction(ctxFor(A), first, '👍'));
            expect(react).toMatchObject({ code: 'MESSAGE_NOT_FOUND' });
            expect(react).toEqual(await refusalOf(() => addReaction(ctxFor(A), nope, '👍')));
            expect(await refusalOf(() => addReaction(ctxFor(B), first, '👍')))
                .toMatchObject({ code: 'MESSAGE_NOT_FOUND' });
        });

        it('ACCEPTED admits both — the control for the two refusals above', async () => {
            const conv = await conversation('ACCEPTED');
            const first = await message(conv, A, 'прието');
            await editDirectMessage(ctxFor(A), first, 'прието, поправено');
            await addReaction(ctxFor(B), first, '👍');
            expect(await prisma.messageReaction.count({ where: { messageId: first } })).toBe(1);
        });

        it(`caps one person at ${DM_MAX_REACTIONS_PER_MESSAGE} reactions per message, and a repeat is still idempotent`, async () => {
            const conv = await conversation('ACCEPTED');
            const m = await message(conv, A, 'реакции');
            for (let i = 0; i < DM_MAX_REACTIONS_PER_MESSAGE; i++) {
                await addReaction(ctxFor(B), m, `r${i}`);
            }
            expect(await refusalOf(() => addReaction(ctxFor(B), m, 'отвъд')))
                .toMatchObject({ code: 'DM_REACTION_LIMIT' });
            // Re-adding one already there is the idempotent case, cap or not.
            await addReaction(ctxFor(B), m, 'r0');
            // The cap is per PERSON: the other participant still has their own.
            await addReaction(ctxFor(A), m, 'r0');
            expect(await prisma.messageReaction.count({ where: { messageId: m, userId: B } }))
                .toBe(DM_MAX_REACTIONS_PER_MESSAGE);
        });

        it('the cap holds under CONCURRENT adds', async () => {
            const conv = await conversation('ACCEPTED');
            const m = await message(conv, A, 'едновременно');
            // Warm the pool first: on a cold pool the first transaction commits
            // before the others hold a connection, and the race never happens.
            await Promise.all(Array.from({ length: 8 }, () => prisma.$queryRawUnsafe('SELECT 1')));
            const results = await Promise.allSettled(
                Array.from({ length: DM_MAX_REACTIONS_PER_MESSAGE + 5 }, (_, i) =>
                    addReaction(ctxFor(B), m, `c${i}`),
                ),
            );
            expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(DM_MAX_REACTIONS_PER_MESSAGE);
            expect(await prisma.messageReaction.count({ where: { messageId: m, userId: B } }))
                .toBe(DM_MAX_REACTIONS_PER_MESSAGE);
        });
    });

    describe('§3 a declined request is a not-found to the person who opened it', () => {
        it('the opener reads nothing; the person who declined keeps the record', async () => {
            const conv = await conversation('REQUEST');
            await message(conv, A, 'молба');
            await respondToConversation(ctxFor(B), conv, 'DECLINE');

            const declined = await refusalOf(() => readConversation(ctxFor(A), conv));
            const missing = await refusalOf(() => readConversation(ctxFor(A), `cv-nope-${randomUUID()}`));
            expect(declined).toMatchObject({ code: 'CONVERSATION_NOT_FOUND' });
            expect(declined).toEqual(missing);

            const theirs = await readConversation(ctxFor(B), conv);
            expect(theirs.state).toBe('DECLINED');
        });
    });

    describe('§4 concurrent opens for one pair are ONE conversation', () => {
        it('eight simultaneous opens from the same person return one id and write one row', async () => {
            await Promise.all(Array.from({ length: 10 }, () => prisma.$queryRawUnsafe('SELECT 1')));
            const opened = await Promise.all(
                Array.from({ length: 8 }, () => openConversationFromHandle(ctxFor(A), HANDLE)),
            );
            const ids = new Set(opened.map((o) => o.conversationId));
            expect(ids.size).toBe(1);

            const rows = await prisma.$queryRawUnsafe<Array<{ n: bigint }>>(
                `SELECT count(*)::bigint AS n FROM "Conversation" c
                  WHERE EXISTS (SELECT 1 FROM "ConversationParticipant" p WHERE p."conversationId" = c."id" AND p."userId" = $1)
                    AND EXISTS (SELECT 1 FROM "ConversationParticipant" p WHERE p."conversationId" = c."id" AND p."userId" = $2)`,
                A, OWNER,
            );
            expect(Number(rows[0].n)).toBe(1);
        });
    });

    describe('§5 an animated photograph is refused, not stored with its metadata', () => {
        it('a two-frame WebP carrying EXIF is IMAGE_ANIMATED_NOT_ALLOWED and writes no message', async () => {
            const conv = await conversation('ACCEPTED');
            const frame = (r: number) => sharp({
                create: { width: 16, height: 16, channels: 3, background: { r, g: 90, b: 40 } },
            }).png().toBuffer();
            const animated = await sharp([await frame(10), await frame(200)], { join: { animated: true } })
                .withMetadata({ exif: { IFD0: { Software: 'p119-animated-fixture' } } })
                .webp()
                .toBuffer();
            // The fixture really is multi-page and really does carry the tag.
            expect((await sharp(animated).metadata()).pages).toBe(2);
            expect(animated.includes(Buffer.from('p119-animated-fixture'))).toBe(true);

            expect(await refusalOf(() => sendDirectPhoto(ctxFor(A), { conversationId: conv, bytes: animated })))
                .toMatchObject({ code: 'IMAGE_ANIMATED_NOT_ALLOWED' });
            expect(await prisma.directMessage.count({ where: { conversationId: conv } })).toBe(0);
        });
    });
});
