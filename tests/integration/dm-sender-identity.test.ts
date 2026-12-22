/**
 * Who a direct message is from — owner ruling 2026-12-22.
 *
 * A DM shows the sender's PUBLISHED `PersonProfile.displayName` and the farm
 * they speak AS in that conversation (`ConversationParticipant.farmTenantId`),
 * by the same rules a channel post's author line uses
 * (`usecases/person-attribution.ts`). Never `User.name`.
 *
 * What each block below holds, in the order the approval listed them:
 *
 *   - an UNPUBLISHED name appears nowhere — not the inbox row, the header, a
 *     request, or a message. `PersonProfile` has RLS disabled, so the
 *     `published: true` clause is the only thing withholding it; the positive
 *     control (a published name DOES appear) is what makes the absence mean
 *     something.
 *   - the farm is recorded ONCE: at open from the handle (both sides), on a
 *     first send that names one, never overwritten — not by a send under
 *     another farm, not by a reopen through another farm's handle.
 *   - a slug the caller is not an ACTIVE member of refuses the write and
 *     records nothing.
 *   - a blocked person's responses are byte-identical to before: the identity
 *     resolution runs only after the visibility check, so a blocked caller
 *     gets the same not-found and the inbox the same omission.
 *   - erasure NULLs the farm; the Art 15 export carries it.
 *   - the inbox resolves every row's people in a FIXED number of statements,
 *     whatever the page size (counted at the `pg` driver, like P9.10).
 *   - a deleted message keeps `sender`.
 */
const enqueueMock = jest.fn().mockResolvedValue(undefined);
jest.mock('@/app-layer/jobs/queue', () => ({
    __esModule: true,
    enqueue: (...a: unknown[]) => enqueueMock(...a),
}));

import { randomUUID } from 'crypto';
import pg from 'pg';

import prisma from '@/lib/prisma';
import type { UserContext } from '@/app-layer/types';
import {
    openConversationFromHandle,
    sendDirectMessage,
    respondToConversation,
    readConversation,
    deleteDirectMessage,
} from '@/app-layer/usecases/direct-messages';
import { listInbox } from '@/app-layer/usecases/inbox';
import { eraseAccount } from '@/app-layer/usecases/account-erasure';
import { exportPersonalData } from '@/app-layer/usecases/personal-data-export';

import { DB_AVAILABLE } from './db-helper';
import { hardDeleteTenants } from '../helpers/db';

const describeFn = DB_AVAILABLE ? describe : describe.skip;

const SUFFIX = randomUUID().slice(0, 8);

/** Farm A — its owner is reached through HANDLE_A. */
const TENANT_A = `t-dmid-a-${SUFFIX}`;
const SLUG_A = `dmid-a-${SUFFIX}`;
const FARM_A = `Ферма А ${SUFFIX}`;
const HANDLE_A = `dmid-a-${SUFFIX}`;
/** Farm B — the visitor's own farm. */
const TENANT_B = `t-dmid-b-${SUFFIX}`;
const SLUG_B = `dmid-b-${SUFFIX}`;
const FARM_B = `Ферма Б ${SUFFIX}`;
/** Farm C — the visitor's SECOND farm, used to try to relabel. */
const TENANT_C = `t-dmid-c-${SUFFIX}`;
const SLUG_C = `dmid-c-${SUFFIX}`;
const FARM_C = `Ферма В ${SUFFIX}`;
/** Farm D — the owner's second farm with its own handle, for the reopen case. */
const TENANT_D = `t-dmid-d-${SUFFIX}`;
const HANDLE_D = `dmid-d-${SUFFIX}`;
const FARM_D = `Ферма Г ${SUFFIX}`;
/** A farm nobody here belongs to. */
const TENANT_X = `t-dmid-x-${SUFFIX}`;
const SLUG_X = `dmid-x-${SUFFIX}`;

/** The public names of farms A and D — NOT their registered names. */
const PUBLIC_A = `Победа публично ${SUFFIX}`;
const PUBLIC_D = `Изгрев публично ${SUFFIX}`;

const OWNER = `u-dmid-owner-${SUFFIX}`;
const VISITOR = `u-dmid-visitor-${SUFFIX}`;
/** Writes with an UNPUBLISHED profile. */
const SHY = `u-dmid-shy-${SUFFIX}`;
const BLOCKER = `u-dmid-blocker-${SUFFIX}`;
const ERASED = `u-dmid-erased-${SUFFIX}`;
const PAGER = `u-dmid-pager-${SUFFIX}`;
const PEERS = Array.from({ length: 6 }, (_, i) => `u-dmid-peer${i}-${SUFFIX}`);

const ALL_USERS = [OWNER, VISITOR, SHY, BLOCKER, ERASED, PAGER, ...PEERS];
const ALL_TENANTS = [TENANT_A, TENANT_B, TENANT_C, TENANT_D, TENANT_X];

/** The account names — what must NEVER be shown. */
const accountName = (id: string) => `ACCOUNT-NAME-${id}`;
const OWNER_PUBLISHED = `Иван Петров ${SUFFIX}`;
const VISITOR_PUBLISHED = `Мария Георгиева ${SUFFIX}`;
const SHY_UNPUBLISHED = `Тайно име ${SUFFIX}`;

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

async function farmOf(conversationId: string, userId: string): Promise<string | null> {
    const row = await prisma.conversationParticipant.findFirst({
        where: { conversationId, userId },
        select: { farmTenantId: true },
    });
    return row?.farmTenantId ?? null;
}

/** A conversation made directly, for the cases that are not about opening. */
async function makeDm(
    a: string,
    b: string,
    at: Date,
    farms: { a?: string | null; b?: string | null } = {},
    state: 'REQUEST' | 'ACCEPTED' = 'ACCEPTED',
): Promise<string> {
    const c = await prisma.conversation.create({
        data: {
            initiatedByUserId: a,
            state,
            lastMessageAt: at,
            participants: {
                create: [
                    { userId: a, farmTenantId: farms.a ?? null },
                    { userId: b, farmTenantId: farms.b ?? null },
                ],
            },
        },
        select: { id: true },
    });
    await prisma.directMessage.create({
        data: { conversationId: c.id, senderUserId: b, body: `hello from ${b}`, createdAt: at },
    });
    return c.id;
}

async function countStatements<T>(fn: () => Promise<T>): Promise<number> {
    const spy = jest.spyOn(pg.Client.prototype, 'query');
    try {
        await fn();
        return spy.mock.calls.length;
    } finally {
        spy.mockRestore();
    }
}

describeFn('DM sender identity (owner ruling 2026-12-22)', () => {
    beforeAll(async () => {
        for (const [id, name, slug] of [
            [TENANT_A, FARM_A, SLUG_A],
            [TENANT_B, FARM_B, SLUG_B],
            [TENANT_C, FARM_C, SLUG_C],
            [TENANT_D, FARM_D, `dmid-d-${SUFFIX}`],
            [TENANT_X, `X ${SUFFIX}`, SLUG_X],
        ] as const) {
            await prisma.tenant.create({ data: { id, name, slug } });
        }
        for (const id of ALL_USERS) {
            await prisma.user.create({
                data: { id, email: `${id}@example.test`, name: accountName(id) },
            });
        }
        const member = (tenantId: string, userId: string, role: 'OWNER' | 'EDITOR' = 'OWNER') =>
            prisma.tenantMembership.create({
                data: { id: `tm-${tenantId}-${userId}`, tenantId, userId, role, status: 'ACTIVE' },
            });
        await member(TENANT_A, OWNER);
        await member(TENANT_D, OWNER);
        await member(TENANT_B, VISITOR);
        await member(TENANT_C, VISITOR, 'EDITOR');
        await member(TENANT_B, SHY, 'EDITOR');
        await member(TENANT_B, ERASED, 'EDITOR');

        // PUBLISHED pages whose public names DIFFER from the registered
        // `Tenant.name` — the difference is the whole point of the rule.
        for (const [tenantId, handle, name] of [
            [TENANT_A, HANDLE_A, PUBLIC_A],
            [TENANT_D, HANDLE_D, PUBLIC_D],
        ] as const) {
            await prisma.farmBrand.create({
                data: {
                    id: `fb-${tenantId}`, tenantId, handle, displayName: name,
                    published: true, projectedHandle: handle,
                },
            });
            await prisma.publicFarmProfile.create({
                data: { handle, displayName: name, projectedAt: new Date() },
            });
        }

        await prisma.personProfile.create({
            data: { userId: OWNER, displayName: OWNER_PUBLISHED, published: true },
        });
        await prisma.personProfile.create({
            data: { userId: VISITOR, displayName: VISITOR_PUBLISHED, published: true },
        });
        // The case the whole rule is for: a name that exists and was never
        // published.
        await prisma.personProfile.create({
            data: { userId: SHY, displayName: SHY_UNPUBLISHED, published: false },
        });
    });

    afterAll(async () => {
        const convs = await prisma.$queryRawUnsafe<Array<{ id: string }>>(
            `SELECT DISTINCT p."conversationId" AS id FROM "ConversationParticipant" p
             WHERE p."userId" = ANY($1::text[]) OR p."farmTenantId" = ANY($2::text[])`,
            ALL_USERS, ALL_TENANTS,
        );
        if (convs.length > 0) {
            await prisma.$executeRawUnsafe(
                `DELETE FROM "Conversation" WHERE "id" = ANY($1::text[])`,
                convs.map((c) => c.id),
            );
        }
        await prisma.$executeRawUnsafe(
            `DELETE FROM "UserBlock" WHERE "blockerUserId" = ANY($1::text[]) OR "blockedUserId" = ANY($1::text[])`,
            ALL_USERS,
        );
        await prisma.$executeRawUnsafe(`DELETE FROM "PersonProfile" WHERE "userId" = ANY($1::text[])`, ALL_USERS);
        await prisma.$executeRawUnsafe(
            `DELETE FROM "PublicFarmProfile" WHERE "handle" = ANY($1::text[])`, [HANDLE_A, HANDLE_D]);
        await prisma.$executeRawUnsafe(
            `DELETE FROM "FarmBrand" WHERE "tenantId" = ANY($1::text[])`, ALL_TENANTS);
        await hardDeleteTenants(prisma as never, ALL_TENANTS);
        await prisma.$executeRawUnsafe(`DELETE FROM "User" WHERE "id" = ANY($1::text[])`, ALL_USERS);
    });

    describe('recording the farm', () => {
        it('records BOTH farms at open: the opener\u2019s slug and the handle\u2019s farm', async () => {
            const { conversationId } = await openConversationFromHandle(ctxFor(VISITOR), HANDLE_A, SLUG_B);
            expect(await farmOf(conversationId, VISITOR)).toBe(TENANT_B);
            expect(await farmOf(conversationId, OWNER)).toBe(TENANT_A);
        });

        it('a reopen under another farm and through another handle changes NEITHER', async () => {
            const first = await openConversationFromHandle(ctxFor(VISITOR), HANDLE_A, SLUG_B);
            // Same pair, so the same conversation — through farm D's handle,
            // and as farm C.
            const again = await openConversationFromHandle(ctxFor(VISITOR), HANDLE_D, SLUG_C);
            expect(again.conversationId).toBe(first.conversationId);
            expect(await farmOf(first.conversationId, VISITOR)).toBe(TENANT_B);
            expect(await farmOf(first.conversationId, OWNER)).toBe(TENANT_A);
        });

        it('fills a NULL farm once on send, and a later send under another farm does not move it', async () => {
            const id = await makeDm(OWNER, VISITOR, new Date(), { a: TENANT_A, b: null });
            await sendDirectMessage(ctxFor(VISITOR), { conversationId: id, body: 'first', tenantSlug: SLUG_C });
            expect(await farmOf(id, VISITOR)).toBe(TENANT_C);

            await sendDirectMessage(ctxFor(VISITOR), { conversationId: id, body: 'second', tenantSlug: SLUG_B });
            expect(await farmOf(id, VISITOR)).toBe(TENANT_C);
            // Only the caller's own row: the other side is untouched.
            expect(await farmOf(id, OWNER)).toBe(TENANT_A);
        });

        it('a send naming NO farm records nothing and still sends', async () => {
            const id = await makeDm(OWNER, VISITOR, new Date());
            const sent = await sendDirectMessage(ctxFor(VISITOR), { conversationId: id, body: 'no farm' });
            expect(sent.messageId).toBeTruthy();
            expect(await farmOf(id, VISITOR)).toBeNull();
        });

        it('refuses a slug the caller is not an ACTIVE member of, and writes nothing', async () => {
            const id = await makeDm(OWNER, VISITOR, new Date());
            const before = await prisma.directMessage.count({ where: { conversationId: id } });
            const refusal = await refusalOf(() =>
                sendDirectMessage(ctxFor(VISITOR), { conversationId: id, body: 'x', tenantSlug: SLUG_X }));
            expect(refusal.code).toBe('NOT_A_MEMBER_OF_THAT_FARM');
            expect(await prisma.directMessage.count({ where: { conversationId: id } })).toBe(before);
            expect(await farmOf(id, VISITOR)).toBeNull();

            const openRefusal = await refusalOf(() =>
                openConversationFromHandle(ctxFor(PAGER), HANDLE_A, SLUG_X));
            expect(openRefusal.code).toBe('NOT_A_MEMBER_OF_THAT_FARM');
            const opened = await prisma.conversationParticipant.count({
                where: { userId: PAGER, conversation: { participants: { some: { userId: OWNER } } } },
            });
            expect(opened).toBe(0);
        });
    });

    describe('what is shown', () => {
        it('a PUBLISHED name and the recorded farm reach the header, the message and the inbox', async () => {
            // The positive control every absence below needs.
            const { conversationId } = await openConversationFromHandle(ctxFor(VISITOR), HANDLE_A, SLUG_B);
            await prisma.directMessage.create({
                data: { conversationId, senderUserId: VISITOR, body: 'hi' },
            });
            await prisma.conversation.update({ where: { id: conversationId }, data: { lastMessageAt: new Date() } });

            const asOwner = await readConversation(ctxFor(OWNER), conversationId);
            expect(asOwner.counterparty).toEqual({
                userId: VISITOR, displayName: VISITOR_PUBLISHED, farmName: FARM_B,
            });
            const mine = asOwner.messages.find((m) => m.senderUserId === VISITOR);
            expect(mine?.sender).toEqual({ displayName: VISITOR_PUBLISHED, farmName: FARM_B });

            const inbox = await listInbox(ctxFor(OWNER), { sources: ['dm'] });
            const row = inbox.items.find((i) => i.id === conversationId);
            expect(row?.counterparty).toEqual({
                userId: VISITOR, displayName: VISITOR_PUBLISHED, farmName: FARM_B,
            });
        });

        it('an UNPUBLISHED name appears nowhere — request, header, message or inbox', async () => {
            // A REQUEST, opened by the shy person as farm B.
            const { conversationId } = await openConversationFromHandle(ctxFor(SHY), HANDLE_A, SLUG_B);
            await sendDirectMessage(ctxFor(SHY), { conversationId, body: 'a first message' });

            const asOwner = await readConversation(ctxFor(OWNER), conversationId);
            expect(asOwner.state).toBe('REQUEST');
            // The farm alone — the name is withheld, not replaced by the
            // account name.
            expect(asOwner.counterparty).toEqual({ userId: SHY, displayName: null, farmName: FARM_B });
            const inbox = await listInbox(ctxFor(OWNER), { sources: ['dm'] });

            const everything = JSON.stringify({ asOwner, inbox });
            expect(everything).not.toContain(SHY_UNPUBLISHED);
            expect(everything).not.toContain(accountName(SHY));
            expect(everything).not.toContain(accountName(OWNER));
        });

        it('with neither a name nor a farm, both fields are null — the client shows its neutral label', async () => {
            const id = await makeDm(PAGER, PEERS[0], new Date());
            const view = await readConversation(ctxFor(PAGER), id);
            expect(view.counterparty).toEqual({ userId: PEERS[0], displayName: null, farmName: null });
            expect(JSON.stringify(view)).not.toContain(accountName(PEERS[0]));
        });

        it('a DELETED message keeps its sender', async () => {
            const id = await makeDm(OWNER, VISITOR, new Date(), { a: TENANT_A, b: TENANT_B });
            const sent = await sendDirectMessage(ctxFor(VISITOR), { conversationId: id, body: 'to be retracted' });
            await deleteDirectMessage(ctxFor(VISITOR), sent.messageId);
            const view = await readConversation(ctxFor(OWNER), id);
            const gone = view.messages.find((m) => m.id === sent.messageId);
            expect(gone?.body).toBeNull();
            expect(gone?.sender).toEqual({ displayName: VISITOR_PUBLISHED, farmName: FARM_B });
        });
    });

    describe('the farm a stranger is shown, and the owner id they are not', () => {
        it('names the recipient\u2019s farm by its PUBLIC name, never the registered one, and withholds their id', async () => {
            const { conversationId } = await openConversationFromHandle(ctxFor(PEERS[4]), HANDLE_A);
            await sendDirectMessage(ctxFor(PEERS[4]), { conversationId, body: 'здравейте' });

            const asOpener = await readConversation(ctxFor(PEERS[4]), conversationId);
            expect(asOpener.counterparty).toEqual({
                userId: null, displayName: OWNER_PUBLISHED, farmName: PUBLIC_A,
            });
            const inbox = await listInbox(ctxFor(PEERS[4]), { sources: ['dm'] });
            const row = inbox.items.find((i) => i.id === conversationId);
            expect(row?.counterparty).toEqual({
                userId: null, displayName: OWNER_PUBLISHED, farmName: PUBLIC_A,
            });
            const everything = JSON.stringify({ asOpener, inbox });
            expect(everything).not.toContain(FARM_A);
            expect(everything).not.toContain(OWNER);

            // Once the owner answers, their id is on their message anyway.
            await respondToConversation(ctxFor(OWNER), conversationId, 'ACCEPT');
            await sendDirectMessage(ctxFor(OWNER), { conversationId, body: 'добър ден' });
            const after = await readConversation(ctxFor(PEERS[4]), conversationId);
            expect(after.counterparty?.userId).toBe(OWNER);
        });

        it('a page withdrawn after the conversation opened names no farm until the owner has written', async () => {
            const { conversationId } = await openConversationFromHandle(ctxFor(PEERS[3]), HANDLE_D);
            await sendDirectMessage(ctxFor(PEERS[3]), { conversationId, body: 'въпрос' });
            await prisma.farmBrand.update({ where: { tenantId: TENANT_D }, data: { published: false } });
            try {
                const before = await readConversation(ctxFor(PEERS[3]), conversationId);
                // Not the public name (withdrawn), not the registered one
                // (the owner has said nothing): the neutral label.
                expect(before.counterparty?.farmName).toBeNull();
                expect(JSON.stringify(before)).not.toContain(FARM_D);

                await respondToConversation(ctxFor(OWNER), conversationId, 'ACCEPT');
                await sendDirectMessage(ctxFor(OWNER), { conversationId, body: 'отговор' });
                const after = await readConversation(ctxFor(PEERS[3]), conversationId);
                // Having written as that farm, the owner is named by it, as a
                // channel author is.
                expect(after.counterparty?.farmName).toBe(FARM_D);
            } finally {
                await prisma.farmBrand.update({ where: { tenantId: TENANT_D }, data: { published: true } });
            }
        });

        it('the recipient is not withheld from: the opener\u2019s id is visible on their own request', async () => {
            const { conversationId } = await openConversationFromHandle(ctxFor(PEERS[2]), HANDLE_A, undefined);
            await sendDirectMessage(ctxFor(PEERS[2]), { conversationId, body: 'първо' });
            const asOwner = await readConversation(ctxFor(OWNER), conversationId);
            expect(asOwner.counterparty?.userId).toBe(PEERS[2]);
        });
    });

    describe('a person awaiting deletion', () => {
        it('loses their published name at once, and gets it back when they cancel', async () => {
            const id = await makeDm(OWNER, VISITOR, new Date(), { a: TENANT_A, b: TENANT_B });
            await prisma.$executeRawUnsafe(
                `UPDATE "User" SET "deletionRequestedAt" = NOW() WHERE "id" = $1`, VISITOR);
            try {
                const during = await readConversation(ctxFor(OWNER), id);
                expect(during.counterparty?.displayName).toBeNull();
                expect(JSON.stringify(during)).not.toContain(VISITOR_PUBLISHED);
            } finally {
                await prisma.$executeRawUnsafe(
                    `UPDATE "User" SET "deletionRequestedAt" = NULL WHERE "id" = $1`, VISITOR);
            }
            const cancelled = await readConversation(ctxFor(OWNER), id);
            expect(cancelled.counterparty?.displayName).toBe(VISITOR_PUBLISHED);
        });
    });

    describe('a block', () => {
        it('leaves the blocked person\u2019s responses identical to before', async () => {
            const id = await makeDm(BLOCKER, VISITOR, new Date(), { a: TENANT_A, b: TENANT_B });
            const missing = `conv-missing-${randomUUID()}`;
            await prisma.userBlock.create({ data: { blockerUserId: BLOCKER, blockedUserId: VISITOR } });

            // Hidden from the blocked party exactly as a conversation that does
            // not exist — the identity work never runs for them.
            const blockedRead = await refusalOf(() => readConversation(ctxFor(VISITOR), id));
            const missingRead = await refusalOf(() => readConversation(ctxFor(VISITOR), missing));
            expect(blockedRead).toEqual(missingRead);
            expect(blockedRead.threw).toBeUndefined();

            const inbox = await listInbox(ctxFor(VISITOR), { sources: ['dm'], limit: 50 });
            expect(inbox.items.map((i) => i.id)).not.toContain(id);
            // And the blocker keeps sight of who it was.
            const blockerView = await readConversation(ctxFor(BLOCKER), id);
            expect(blockerView.counterparty?.displayName).toBe(VISITOR_PUBLISHED);
        });
    });

    describe('Art 15 and Art 17', () => {
        it('the export carries the recorded farm', async () => {
            const id = await makeDm(OWNER, ERASED, new Date(), { a: TENANT_A, b: TENANT_B });
            const out = await exportPersonalData(ERASED);
            const rows = JSON.stringify(out);
            expect(rows).toContain(id);
            expect(rows).toContain(`"farmTenantId":"${TENANT_B}"`);
        });

        it('erasure NULLs the farm, and the counterparty\u2019s row keeps theirs', async () => {
            const id = await makeDm(OWNER, ERASED, new Date(), { a: TENANT_A, b: TENANT_B });
            await prisma.$executeRawUnsafe(
                `UPDATE "User" SET "deletionRequestedAt" = NOW() - INTERVAL '40 days' WHERE "id" = $1`, ERASED);
            await eraseAccount(ERASED);

            const rows = await prisma.conversationParticipant.findMany({
                where: { conversationId: id },
                select: { userId: true, farmTenantId: true },
            });
            const theirs = rows.find((r) => r.userId === OWNER);
            const erased = rows.find((r) => r.userId !== OWNER);
            expect(theirs?.farmTenantId).toBe(TENANT_A);
            expect(erased).toBeDefined();
            expect(erased?.farmTenantId).toBeNull();
            // And the owner's view no longer names the erased person's farm.
            const view = await readConversation(ctxFor(OWNER), id);
            expect(view.counterparty?.farmName).toBeNull();
        });
    });

    describe('the inbox', () => {
        it('resolves every row\u2019s people in a FIXED number of statements, whatever the page size', async () => {
            const base = Date.now() - 60_000;
            await makeDm(PAGER, PEERS[1], new Date(base + 1), { a: TENANT_B, b: TENANT_A });
            await makeDm(PAGER, PEERS[2], new Date(base + 2), { a: TENANT_B, b: TENANT_C });

            const small = await countStatements(() => listInbox(ctxFor(PAGER), { sources: ['dm'] }));
            // The control: the counter sees the app's driver at all.
            expect(small).toBeGreaterThan(0);

            for (let i = 3; i < PEERS.length; i += 1) {
                await makeDm(PAGER, PEERS[i], new Date(base + i), { a: TENANT_B, b: TENANT_D });
            }
            const page = await listInbox(ctxFor(PAGER), { sources: ['dm'] });
            expect(page.items.length).toBeGreaterThanOrEqual(PEERS.length - 1);
            expect(page.items.every((i) => i.counterparty !== null)).toBe(true);

            const large = await countStatements(() => listInbox(ctxFor(PAGER), { sources: ['dm'] }));
            expect(large).toBe(small);
        });
    });

    it('accepting a request leaves both recorded farms alone', async () => {
        const { conversationId } = await openConversationFromHandle(ctxFor(PEERS[5]), HANDLE_D);
        await sendDirectMessage(ctxFor(PEERS[5]), { conversationId, body: 'hello' });
        await respondToConversation(ctxFor(OWNER), conversationId, 'ACCEPT');
        expect(await farmOf(conversationId, OWNER)).toBe(TENANT_D);
        expect(await farmOf(conversationId, PEERS[5])).toBeNull();
    });
});
