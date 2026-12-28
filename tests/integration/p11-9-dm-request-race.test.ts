/**
 * P11.9 — the DM request rule under CONCURRENCY, and the link-card fetch's
 * place in the order of checks.
 *
 * ## The race
 *
 * "A stranger gets one message until accepted" is enforced in
 * `sendDirectMessage` by reading `Conversation.lastMessageAt` and refusing
 * when it is set. That read and the stamp that follows it run under READ
 * COMMITTED on the privileged client — so `direct_message_insert`'s WITH
 * CHECK, the database half of the rule, never runs on this path. Without a
 * row lock, N parallel sends each read NULL and each commit: P8.2's suite
 * proved the rule SEQUENTIALLY and nothing tried it in parallel.
 *
 * The assertion is on the DATABASE (how many messages exist), paired with the
 * per-call outcomes: exactly one send fulfilled, every other one refused with
 * the request-rule code. "Exactly one" is the control in both directions — a
 * lock that wedged would yield zero, a missing one several.
 *
 * ## The fetch
 *
 * `fetchLinkCard` used to run before any authorisation, so a caller who was
 * not a participant — or named a conversation that does not exist — still had
 * this host fetch their URL before the 404. Mocked here, because the property
 * is whether it is CALLED, not what it would have fetched.
 */
const fetchLinkCardMock = jest.fn().mockResolvedValue({
    url: 'https://example.test/', title: null, description: null, fetchedAt: new Date(),
});
jest.mock('@/app-layer/usecases/direct-message-link-cards', () => ({
    __esModule: true,
    fetchLinkCard: (...a: unknown[]) => fetchLinkCardMock(...a),
}));
const enqueueMock = jest.fn().mockResolvedValue(undefined);
jest.mock('@/app-layer/jobs/queue', () => ({
    __esModule: true,
    enqueue: (...a: unknown[]) => enqueueMock(...a),
}));

import { randomUUID } from 'crypto';

import prisma from '@/lib/prisma';
import type { UserContext } from '@/app-layer/types';
import {
    openConversationFromHandle,
    sendDirectMessage,
} from '@/app-layer/usecases/direct-messages';

import { DB_AVAILABLE } from './db-helper';
import { hardDeleteTenants } from '../helpers/db';

const describeFn = DB_AVAILABLE ? describe : describe.skip;

const SUFFIX = randomUUID().slice(0, 8);
const HANDLE = `race-${SUFFIX}`;
const TENANT = `t-dmrace-${SUFFIX}`;
const OWNER = `u-dmrace-owner-${SUFFIX}`;
const STRANGER = `u-dmrace-stranger-${SUFFIX}`;
const OUTSIDER = `u-dmrace-outsider-${SUFFIX}`;
const USERS = [OWNER, STRANGER, OUTSIDER];

/** Below `PG_POOL_MAX` (12): the property is the lock, not pool exhaustion. */
const PARALLEL = 8;

function ctxFor(userId: string): UserContext {
    return { requestId: `req-${randomUUID()}`, userId, email: `${userId}@example.test` };
}

describeFn('P11.9 — the DM request rule holds under concurrent sends', () => {
    beforeAll(async () => {
        await prisma.tenant.create({
            data: { id: TENANT, name: `DM race ${SUFFIX}`, slug: `dm-race-${SUFFIX}` },
        });
        for (const id of USERS) {
            await prisma.user.create({ data: { id, email: `${id}@example.test`, name: id } });
        }
        await prisma.tenantMembership.create({
            data: { id: `tm-${SUFFIX}`, tenantId: TENANT, userId: OWNER, role: 'OWNER', status: 'ACTIVE' },
        });
        await prisma.farmBrand.create({ data: { id: `fb-${SUFFIX}`, tenantId: TENANT, handle: HANDLE } });
        await prisma.publicFarmProfile.create({
            data: { handle: HANDLE, displayName: `Race ${SUFFIX}`, projectedAt: new Date() },
        });
    });

    afterAll(async () => {
        const convs = await prisma.$queryRawUnsafe<Array<{ id: string }>>(
            `SELECT DISTINCT c."id" FROM "Conversation" c
             JOIN "ConversationParticipant" p ON p."conversationId" = c."id"
             WHERE p."userId" = ANY($1::text[])`,
            USERS,
        );
        if (convs.length > 0) {
            await prisma.$executeRawUnsafe(
                `DELETE FROM "Conversation" WHERE "id" = ANY($1::text[])`,
                convs.map((c) => c.id),
            );
        }
        await prisma.$executeRawUnsafe(`DELETE FROM "PublicFarmProfile" WHERE "handle" = $1`, HANDLE);
        await prisma.$executeRawUnsafe(`DELETE FROM "FarmBrand" WHERE "tenantId" = $1`, TENANT);
        await hardDeleteTenants(prisma as never, [TENANT]);
        await prisma.$executeRawUnsafe(`DELETE FROM "User" WHERE "id" = ANY($1::text[])`, USERS);
    });

    it(`admits exactly ONE of ${PARALLEL} parallel first messages from a stranger`, async () => {
        const { conversationId } = await openConversationFromHandle(ctxFor(STRANGER), HANDLE);

        // WARM the pool first. `pg` opens connections lazily, and measured
        // with `log_statement=all`: on a cold pool the first send held the
        // only open connection and COMMITTED before the other seven had a
        // connection at all — so the race never happened and the unfixed code
        // passed. Production's pool is warm, which is where it bites.
        await Promise.all(
            Array.from({ length: PARALLEL }, () =>
                prisma.$transaction(async (tx) => {
                    await tx.$queryRaw`SELECT 1 AS warm FROM pg_sleep(0.05)`;
                }),
            ),
        );

        const outcomes = await Promise.allSettled(
            Array.from({ length: PARALLEL }, (_, i) =>
                sendDirectMessage(ctxFor(STRANGER), { conversationId, body: `Здравейте ${i}` }),
            ),
        );

        const fulfilled = outcomes.filter((o) => o.status === 'fulfilled');
        const refusedCodes = outcomes
            .filter((o): o is PromiseRejectedResult => o.status === 'rejected')
            .map((o) => (o.reason as { code?: string }).code);

        expect(fulfilled).toHaveLength(1);
        expect(refusedCodes).toEqual(Array(PARALLEL - 1).fill('DM_REQUEST_AWAITING_REPLY'));
        const stored = await prisma.directMessage.count({ where: { conversationId } });
        expect(stored).toBe(1);
    });

    it('takes the same message asked twice at once as ONE, and tells the other person once (#4079)', async () => {
        const conversation = await prisma.conversation.create({
            data: {
                initiatedByUserId: STRANGER,
                participants: { create: [{ userId: STRANGER }, { userId: OUTSIDER }] },
            },
            select: { id: true },
        });
        enqueueMock.mockClear();
        // Both past the first check before either has stored anything: the
        // page the card is made from answers only once both are waiting on it.
        let waiting = 0;
        let answer!: () => void;
        const bothWait = new Promise<void>((resolve) => { answer = resolve; });
        const slowPage = async () => {
            waiting += 1;
            if (waiting === 2) answer();
            await bothWait;
            return { url: 'https://example.test/', title: null, description: null, fetchedAt: null };
        };
        fetchLinkCardMock.mockImplementationOnce(slowPage).mockImplementationOnce(slowPage);

        const send = () => sendDirectMessage(ctxFor(STRANGER), {
            conversationId: conversation.id,
            body: 'виж',
            linkUrl: 'https://example.test/',
            idempotencyKey: `same-${SUFFIX}`,
        });
        const [one, two] = await Promise.all([send(), send()]);

        expect(one.messageId).toBe(two.messageId);
        expect([one.deduplicated, two.deduplicated].sort()).toEqual([false, true]);
        expect(await prisma.directMessage.count({ where: { conversationId: conversation.id } })).toBe(1);
        expect(enqueueMock).toHaveBeenCalledTimes(1);
    });

    it('does not fetch a link for a conversation the caller is not in', async () => {
        const { conversationId } = await openConversationFromHandle(ctxFor(STRANGER), HANDLE);
        fetchLinkCardMock.mockClear();

        for (const [ctx, id] of [
            [ctxFor(OUTSIDER), conversationId],
            [ctxFor(STRANGER), `no-such-conversation-${SUFFIX}`],
        ] as const) {
            await expect(
                sendDirectMessage(ctx, { conversationId: id, body: 'виж', linkUrl: 'https://example.test/x' }),
            ).rejects.toMatchObject({ code: 'CONVERSATION_NOT_FOUND' });
        }
        expect(fetchLinkCardMock).not.toHaveBeenCalled();
    });

    it('CONTROL — a participant’s link IS fetched', async () => {
        const opened = await openConversationFromHandle(ctxFor(STRANGER), HANDLE);
        fetchLinkCardMock.mockClear();
        // The request slot may already be used by the race case above; the
        // fetch happens before that check either way, which is the point.
        await sendDirectMessage(ctxFor(OWNER), {
            conversationId: opened.conversationId,
            body: 'виж',
            linkUrl: 'https://example.test/y',
        }).catch(() => undefined);
        expect(fetchLinkCardMock).toHaveBeenCalledTimes(1);
    });
});
