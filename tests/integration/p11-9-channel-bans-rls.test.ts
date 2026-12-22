/**
 * P11.9 — channel hardening: bans that survive, moderation columns the
 * database holds, hidden parents, and the slow-mode race (owner rulings
 * 2026-12-21).
 *
 * Every case here was RED before the change it covers:
 *
 *   - a banned member LEAVING deleted the row that carries the ban, and a
 *     rejoin minted a fresh unbanned row;
 *   - the P9.1 policies restrict ROWS, so a member could clear their own
 *     `bannedAt` or delete their own banned row, and an author could set the
 *     moderation and card columns on their own post, all from a user context;
 *   - a reply under a moderated or auto-hidden parent was accepted, and the
 *     thread under such a parent was still served;
 *   - a BANNED member still fetched attachment bytes (`bannedAt` was selected
 *     and never read);
 *   - slow mode was check-then-insert, so two concurrent posts both passed.
 *
 * Each refusal is paired with the same operation by somebody entitled to it
 * (a privileged write, an unbanned member, a member's own read cursor),
 * because a refusal that also fires on the legitimate path proves nothing.
 */
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';

import {
    joinChannel, leaveChannel, postToChannel, readPostReplies, replyToPost,
} from '@/app-layer/usecases/channels';
import { readChannelAttachment } from '@/app-layer/usecases/channel-media';
import { runInUserContext } from '@/lib/db-context';
import type { UserContext } from '@/app-layer/types';

import { DB_URL, DB_AVAILABLE } from './db-helper';

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

const RUN = randomUUID();
const MEMBER = `u-p119-member-${RUN}`;
const BANNED = `u-p119-banned-${RUN}`;
const RACER = `u-p119-racer-${RUN}`;

let channelId = '';
let slowChannelId = '';

function ctxFor(userId: string): UserContext {
    return { requestId: `req-${randomUUID()}`, userId, email: `${userId}@example.test` };
}

/** The guard's own token, so an unrelated failure cannot satisfy a refusal. */
const GUARD = /CHANNEL_MODERATION_COLUMN/;

async function asUser(userId: string, sql: string, ...params: unknown[]): Promise<string | null> {
    try {
        await runInUserContext(ctxFor(userId), (tx) => tx.$executeRawUnsafe(sql, ...params));
        return null;
    } catch (err) {
        return err instanceof Error ? err.message : String(err);
    }
}

/** A fresh banned member per case, so one case's outcome cannot feed another. */
async function freshBanned(tag: string): Promise<string> {
    const who = `u-p119-banned-${tag}-${randomUUID()}`;
    await prisma.channelMembership.create({
        data: { channelId, userId: who, bannedAt: new Date() },
    });
    return who;
}

async function codeOf(p: Promise<unknown>): Promise<string | null> {
    try {
        await p;
        return null;
    } catch (err) {
        return (err as { code?: string }).code ?? (err instanceof Error ? err.message : String(err));
    }
}

describeFn('P11.9 — channel bans, moderation columns and slow mode', () => {
    beforeAll(async () => {
        await prisma.$connect();
        channelId = (await prisma.channel.create({
            data: { key: `crop:p119-${RUN}`, nameBg: 'Тест', nameEn: 'Test', kind: 'CROP' },
            select: { id: true },
        })).id;
        slowChannelId = (await prisma.channel.create({
            data: {
                key: `crop:p119-slow-${RUN}`, nameBg: 'Бавен', nameEn: 'Slow',
                kind: 'CROP', slowModeSeconds: 3600,
            },
            select: { id: true },
        })).id;
        await joinChannel(ctxFor(MEMBER), channelId);
        await joinChannel(ctxFor(RACER), slowChannelId);
        // Privileged, as the moderation path writes it.
        await prisma.channelMembership.create({
            data: { channelId, userId: BANNED, bannedAt: new Date() },
        });
    });

    afterAll(async () => {
        await prisma.channel.deleteMany({ where: { id: { in: [channelId, slowChannelId] } } });
        await prisma.$disconnect();
    });

    describe('a ban survives leave and rejoin', () => {
        it('a banned member cannot leave, and the row that carries the ban is kept', async () => {
            expect(await codeOf(leaveChannel(ctxFor(BANNED), channelId)))
                .toBe('CHANNEL_BANNED_CANNOT_LEAVE');
            const row = await prisma.channelMembership.findUnique({
                where: { channelId_userId: { channelId, userId: BANNED } },
                select: { bannedAt: true },
            });
            expect(row?.bannedAt).not.toBeNull();

            // Rejoining is then "already a member", still banned, still refused.
            const again = await joinChannel(ctxFor(BANNED), channelId);
            expect(again.alreadyMember).toBe(true);
            expect(await codeOf(postToChannel(ctxFor(BANNED), channelId, { body: 'тук съм' })))
                .toBe('CHANNEL_BANNED');
        }, 60_000);

        it('control: an unbanned member still leaves', async () => {
            const who = `u-p119-leaver-${RUN}`;
            await joinChannel(ctxFor(who), channelId);
            await leaveChannel(ctxFor(who), channelId);
            expect(await prisma.channelMembership.count({ where: { channelId, userId: who } })).toBe(0);
        }, 60_000);
    });

    describe('the database refuses app_user writes to the moderation columns', () => {
        it('a member cannot clear their own bannedAt', async () => {
            const BANNED = await freshBanned('clear');
            const msg = await asUser(
                BANNED,
                `UPDATE "ChannelMembership" SET "bannedAt" = NULL WHERE "channelId" = $1 AND "userId" = $2`,
                channelId, BANNED,
            );
            expect(msg).toMatch(GUARD);
        }, 60_000);

        it('a member cannot delete their own banned row', async () => {
            const BANNED = await freshBanned('delete');
            const msg = await asUser(
                BANNED,
                `DELETE FROM "ChannelMembership" WHERE "channelId" = $1 AND "userId" = $2`,
                channelId, BANNED,
            );
            expect(msg).toMatch(GUARD);
            expect(await prisma.channelMembership.count({ where: { channelId, userId: BANNED } })).toBe(1);
        }, 60_000);

        it('control: a member still moves their own read cursor and mute', async () => {
            const msg = await asUser(
                MEMBER,
                `UPDATE "ChannelMembership" SET "lastReadAt" = now(), "mutedAt" = now() WHERE "channelId" = $1 AND "userId" = $2`,
                channelId, MEMBER,
            );
            expect(msg).toBeNull();
        }, 60_000);

        it('an author cannot set removedByModerationAt, autoHiddenAt or card columns on their own post', async () => {
            const posted = await postToChannel(ctxFor(MEMBER), channelId, { body: 'моя публикация' });
            for (const set of [
                `"removedByModerationAt" = now()`,
                `"autoHiddenAt" = now()`,
                `"cardKind" = 'NEWS'`,
                `"cardPayloadJson" = '{}'::jsonb`,
                `"kind" = 'CARD'`,
            ]) {
                const msg = await asUser(
                    MEMBER, `UPDATE "ChannelPost" SET ${set} WHERE "id" = $1`, posted.postId,
                );
                expect({ set, msg }).toEqual({ set, msg: expect.stringMatching(GUARD) });
            }
            // Control: the author's own edit of the body still works.
            expect(await asUser(
                MEMBER, `UPDATE "ChannelPost" SET "body" = 'поправено' WHERE "id" = $1`, posted.postId,
            )).toBeNull();
            // Control: a privileged removal (the moderation path) still works.
            await prisma.channelPost.update({
                where: { id: posted.postId }, data: { removedByModerationAt: new Date() },
            });
        }, 60_000);

        it('a member cannot INSERT a card, or a post born hidden', async () => {
            for (const extra of [
                { cols: `, "kind"`, vals: `, 'CARD'` },
                { cols: `, "autoHiddenAt"`, vals: `, now()` },
            ]) {
                const msg = await asUser(
                    MEMBER,
                    `INSERT INTO "ChannelPost" ("id", "channelId", "authorUserId", "body", "updatedAt"${extra.cols})
                     VALUES ($1, $2, $3, 'x', now()${extra.vals})`,
                    `p119-${randomUUID()}`, channelId, MEMBER,
                );
                expect(msg).toMatch(GUARD);
            }
        }, 60_000);
    });

    describe('a moderated parent takes no reply and serves no thread', () => {
        it.each(['removedByModerationAt', 'autoHiddenAt'] as const)(
            'a parent with %s set refuses a reply, as a deleted one does',
            async (column) => {
                const parent = await postToChannel(ctxFor(MEMBER), channelId, { body: 'родител' });
                await replyToPost(ctxFor(MEMBER), parent.postId, { body: 'отговор преди' });
                await prisma.channelPost.update({
                    where: { id: parent.postId }, data: { [column]: new Date() },
                });

                expect(await codeOf(replyToPost(ctxFor(MEMBER), parent.postId, { body: 'отговор след' })))
                    .toBe('CHANNEL_POST_DELETED');

                const thread = await readPostReplies(ctxFor(MEMBER), parent.postId);
                expect(thread).toEqual({ replies: [], hasMore: false, parentHidden: true });
            },
            60_000,
        );

        it('control: a parent the AUTHOR retracted still serves its thread', async () => {
            const parent = await postToChannel(ctxFor(MEMBER), channelId, { body: 'ще изтрия' });
            await replyToPost(ctxFor(MEMBER), parent.postId, { body: 'чужди думи' });
            await prisma.channelPost.update({
                where: { id: parent.postId }, data: { deletedAt: new Date() },
            });
            const thread = await readPostReplies(ctxFor(MEMBER), parent.postId);
            expect(thread.replies).toHaveLength(1);
            expect(thread.parentHidden).toBeUndefined();
        }, 60_000);
    });

    describe('attachment bytes', () => {
        it('a BANNED member gets the same not-found a non-member gets; a member does not', async () => {
            const post = await prisma.channelPost.create({
                data: {
                    channelId, authorUserId: MEMBER, body: null,
                    attachmentKey: `channel/p119-${RUN}.jpg`, attachmentMime: 'image/jpeg',
                    attachmentBytes: 10, attachmentSha256: 'a'.repeat(64),
                },
                select: { id: true },
            });
            const ok = await readChannelAttachment(ctxFor(MEMBER), post.id);
            // Admitted, and nothing is opened until the route asks: the key
            // does not exist on disk, and the read neither touched it nor
            // failed — the size is the one recorded at upload.
            expect(ok.mime).toBe('image/jpeg');
            expect(ok.sizeBytes).toBe(10);

            const BANNED = await freshBanned('bytes');
            const err = await codeOf(readChannelAttachment(ctxFor(BANNED), post.id));
            expect(err).not.toBeNull();
            const outsider = await codeOf(
                readChannelAttachment(ctxFor(`u-p119-outsider-${RUN}`), post.id),
            );
            expect(err).toBe(outsider);
        }, 60_000);
    });

    describe('slow mode is serialised', () => {
        it('of N concurrent posts by one author in a slowed channel, exactly one lands', async () => {
            const N = 8;
            // Warm the pool: on a cold pool the first transaction commits
            // before the others get a connection, and the race never happens.
            await Promise.all(
                Array.from({ length: N }, () => prisma.$queryRawUnsafe('SELECT 1')),
            );
            await Promise.all(
                Array.from({ length: N }, () =>
                    runInUserContext(ctxFor(RACER), (tx) => tx.$queryRawUnsafe('SELECT 1'))),
            );
            const results = await Promise.allSettled(
                Array.from({ length: N }, (_, i) =>
                    postToChannel(ctxFor(RACER), slowChannelId, { body: `бързам ${i}` })),
            );
            const landed = results.filter((r) => r.status === 'fulfilled').length;
            const slowed = results.filter(
                (r) => r.status === 'rejected'
                    && (r.reason as { code?: string }).code === 'CHANNEL_SLOW_MODE',
            ).length;
            expect({ landed, slowed }).toEqual({ landed: 1, slowed: N - 1 });
            expect(await prisma.channelPost.count({
                where: { channelId: slowChannelId, authorUserId: RACER },
            })).toBe(1);
        }, 60_000);
    });
});
