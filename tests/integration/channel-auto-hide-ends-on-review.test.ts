/**
 * An automatic hide lasts until a person reviews the post (#3878).
 *
 * The Terms and the DSA page say a channel post reported by several verified
 * farms "can be hidden automatically until a person reviews it". Until #3878
 * nothing ever cleared `ChannelPost.autoHiddenAt`: a moderator deciding NONE
 * left the post hidden, and so did a restore after a removal. This runs the
 * real job and the real moderation usecases against the database:
 *
 *   1. three verified farms report → hidden;
 *   2. a moderator decides NONE → visible, in the same transaction;
 *   3. the job runs again on the notices already reviewed → still visible;
 *   4. three NEW notices after the decision → hidden again;
 *   5. a removal, then a restore → visible (both hides end).
 */
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';

import { prisma as appPrisma } from '@/lib/prisma';
import { runChannelAutoHide, AUTO_HIDE_THRESHOLD } from '@/app-layer/jobs/channel-auto-hide';
import { joinChannel, postToChannel } from '@/app-layer/usecases/channels';
import { fileNotice } from '@/app-layer/usecases/trust-safety';
import { actOnNotice, restoreRemovedContent } from '@/app-layer/usecases/moderation';
import type { UserContext } from '@/app-layer/types';

import { DB_URL, DB_AVAILABLE } from './db-helper';

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

const TAG = randomUUID().slice(0, 8);
const AUTHOR = `u-cahr-author-${TAG}`;
const MODERATOR = { kind: 'platform-key', generation: 'current' } as const;
let channelId = '';
const users: string[] = [AUTHOR];
const tenantIds: string[] = [];

const ctxFor = (userId: string): UserContext => ({
    requestId: `req-${randomUUID()}`,
    userId,
    email: `${userId}@example.test`,
});

/** A member of a farm whose claim is VERIFIED. */
async function verifiedReporter(): Promise<string> {
    const userId = `u-cahr-v-${randomUUID()}`;
    const slug = `cahr-${randomUUID().slice(0, 8)}`;
    const tenant = await prisma.tenant.create({ data: { name: `Farm ${slug}`, slug }, select: { id: true } });
    tenantIds.push(tenant.id);
    await prisma.user.create({
        data: { id: userId, email: `${userId}@example.test`, emailHash: `hash-${userId}`, name: 'R' },
    });
    users.push(userId);
    await prisma.tenantMembership.create({
        data: { tenantId: tenant.id, userId, role: 'EDITOR', status: 'ACTIVE' },
    });
    await prisma.farmIdentityClaim.create({
        data: {
            tenantId: tenant.id,
            eikHash: `hash-${randomUUID()}`,
            status: 'VERIFIED',
            claimedByUserId: userId,
            verifiedAt: new Date(),
        },
    });
    return userId;
}

async function reportFromNewFarms(postId: string, farms = AUTO_HIDE_THRESHOLD): Promise<string[]> {
    const ids: string[] = [];
    for (let i = 0; i < farms; i += 1) {
        const r = await verifiedReporter();
        const filed = await fileNotice({ subjectKind: 'CHANNEL_POST', subjectId: postId, reasonCode: 'SPAM' }, r);
        ids.push(filed.id);
    }
    return ids;
}

const hidden = async (postId: string) => {
    const row = await prisma.channelPost.findUniqueOrThrow({
        where: { id: postId },
        select: { autoHiddenAt: true, removedByModerationAt: true },
    });
    return { auto: row.autoHiddenAt !== null, removed: row.removedByModerationAt !== null };
};

describeFn('an automatic hide ends when a person reviews the post (#3878)', () => {
    beforeAll(async () => {
        await prisma.user.create({
            data: { id: AUTHOR, email: `${AUTHOR}@example.test`, emailHash: `hash-${AUTHOR}`, name: 'A', uiLanguage: 'bg' },
        });
        channelId = (await prisma.channel.create({
            data: { key: `crop:cahr-${TAG}`, nameBg: 'Тест', nameEn: 'T', kind: 'CROP' },
            select: { id: true },
        })).id;
        await joinChannel(ctxFor(AUTHOR), channelId);
    });

    afterAll(async () => {
        const ids = (await prisma.channelPost.findMany({ where: { channelId }, select: { id: true } })).map((p) => p.id);
        const actions = (await prisma.moderationAction.findMany({ where: { subjectId: { in: ids } }, select: { id: true } })).map((a) => a.id);
        await prisma.statementOfReasons.deleteMany({ where: { actionId: { in: actions } } });
        await prisma.moderationAction.deleteMany({ where: { id: { in: actions } } });
        const reports = (await prisma.contentReport.findMany({ where: { subjectId: { in: ids } }, select: { id: true } })).map((r) => r.id);
        await prisma.reportSnapshot.deleteMany({ where: { reportId: { in: reports } } });
        await prisma.contentReport.deleteMany({ where: { id: { in: reports } } });
        await prisma.channel.deleteMany({ where: { id: channelId } });
        await prisma.farmIdentityClaim.deleteMany({ where: { tenantId: { in: tenantIds } } });
        await prisma.tenantMembership.deleteMany({ where: { tenantId: { in: tenantIds } } });
        await prisma.tenant.deleteMany({ where: { id: { in: tenantIds } } });
        await prisma.user.deleteMany({ where: { id: { in: users } } });
        await prisma.$disconnect();
        await appPrisma.$disconnect();
    });

    it('NONE ends the hide, the reviewed notices do not hide it again, new ones do', async () => {
        const { postId } = await postToChannel(ctxFor(AUTHOR), channelId, { body: 'спорно' });
        // One farm MORE than the threshold, so that after one notice is
        // decided the rest still reach it: the case where only the
        // "reviewed already" rule keeps the post visible.
        const first = await reportFromNewFarms(postId, AUTO_HIDE_THRESHOLD + 1);
        await runChannelAutoHide();
        expect(await hidden(postId)).toEqual({ auto: true, removed: false });

        // A person reads ONE of the notices and leaves the post up.
        await actOnNotice({ reportId: first[0], actionKind: 'NONE', rationale: 'reviewed: no breach', actor: MODERATOR });
        expect(await hidden(postId)).toEqual({ auto: false, removed: false });

        // The other notices are still RECEIVED, from enough verified farms,
        // and were filed before the review: they must not hide it again. And
        // the reviewed post must not take the batch's slot either: with a
        // batch of ONE, a newer post that does qualify is still reached
        // (#3184's window-fill shape, one post at a time).
        const other = await postToChannel(ctxFor(AUTHOR), channelId, { body: 'друго' });
        await reportFromNewFarms(other.postId);
        await runChannelAutoHide({ limit: 1 });
        expect(await hidden(postId)).toEqual({ auto: false, removed: false });
        expect((await hidden(other.postId)).auto).toBe(true);
        await runChannelAutoHide();
        expect(await hidden(postId)).toEqual({ auto: false, removed: false });

        // Three new farms report after the decision: that is new evidence.
        await reportFromNewFarms(postId);
        await runChannelAutoHide();
        expect(await hidden(postId)).toEqual({ auto: true, removed: false });
        // And only the new evidence is counted in the record of why: three
        // farms, not the reviewed ones as well. Read through the extended
        // client, because `rationale` is encrypted at rest.
        const latest = await appPrisma.moderationAction.findFirstOrThrow({
            where: { subjectId: postId, actionKind: 'CONTENT_AUTO_HIDDEN' },
            orderBy: { createdAt: 'desc' },
            select: { rationale: true },
        });
        expect(latest.rationale).toContain(`after ${AUTO_HIDE_THRESHOLD} reports`);
    }, 120_000);

    it('a restore after a removal ends the automatic hide too', async () => {
        const { postId } = await postToChannel(ctxFor(AUTHOR), channelId, { body: 'спорно 2' });
        const notices = await reportFromNewFarms(postId);
        await runChannelAutoHide();
        expect((await hidden(postId)).auto).toBe(true);

        const { actionId } = await actOnNotice({
            reportId: notices[0], actionKind: 'CONTENT_REMOVED', rationale: 'removed', actor: MODERATOR,
        });
        expect(await hidden(postId)).toEqual({ auto: true, removed: true });

        const { restored } = await restoreRemovedContent({ actionId, rationale: 'appeal upheld', actor: MODERATOR });
        expect(restored).toBe(true);
        expect(await hidden(postId)).toEqual({ auto: false, removed: false });

        // And the reviewed notices do not bring it back.
        await runChannelAutoHide();
        expect(await hidden(postId)).toEqual({ auto: false, removed: false });
    }, 120_000);
});
