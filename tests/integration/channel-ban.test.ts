/**
 * A moderator bans one person from one channel, and lifts the ban (#3785).
 *
 * Runs the real usecases, the real policies and the real statement dispatch
 * against the database, because the defect this replaces was a column with a
 * policy, a trigger and a notice on screen, and no writer.
 *
 * Every refusal is paired with the same call by somebody entitled to it: a
 * banned person's refused post next to a colleague's accepted one, and next to
 * the same person's accepted post in ANOTHER channel, since the ban is from one
 * channel and not from all of them.
 */
const sendEmail = jest.fn();
jest.mock('@/lib/mailer', () => ({
    sendEmail: (...a: unknown[]) => sendEmail(...a),
    sendEmailOrFail: (...a: unknown[]) => sendEmail(...a),
    getEmailProvider: jest.fn(),
    ConsoleEmailProvider: class {},
}));

import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';

import { prisma as appPrisma } from '@/lib/prisma';
import { runChannelAutoHide, AUTO_HIDE_THRESHOLD } from '@/app-layer/jobs/channel-auto-hide';
import { runDsaRecordRetention } from '@/app-layer/jobs/dsa-record-retention';
import { runStatementDispatch } from '@/app-layer/jobs/statement-dispatch';
import { eraseAccount } from '@/app-layer/usecases/account-erasure';
import { banNoticeAuthor, liftChannelBan } from '@/app-layer/usecases/channel-bans';
import { joinChannel, leaveChannel, listChannels, postToChannel } from '@/app-layer/usecases/channels';
import { actOnNotice, listNotices, restoreRemovedContent } from '@/app-layer/usecases/moderation';
import { fileNotice } from '@/app-layer/usecases/trust-safety';
import type { UserContext } from '@/app-layer/types';

import { DB_URL, DB_AVAILABLE } from './db-helper';

const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

const TAG = randomUUID().slice(0, 8);
const MOD = { kind: 'user', userId: `u-cban-mod-${TAG}` } as const;
const REPORTER = `u-cban-reporter-${TAG}`;
const users: string[] = [];
const tenantIds: string[] = [];
const raceChannels: string[] = [];
let channelId = '';
let otherChannelId = '';

const ctx = (userId: string): UserContext => ({
    requestId: `req-${randomUUID()}`, userId, email: `${userId}@example.test`,
});

/** Through the extended client, so the address is encrypted and can be mailed. */
async function person(uiLanguage: 'bg' | 'en' = 'bg'): Promise<string> {
    const id = `u-cban-${randomUUID()}`;
    await appPrisma.user.create({ data: { id, email: `${id}@example.test`, name: 'Test', uiLanguage } });
    users.push(id);
    return id;
}

async function post(author: string, channel = channelId): Promise<string> {
    await joinChannel(ctx(author), channel);
    return (await postToChannel(ctx(author), channel, { body: `post ${randomUUID()}` })).postId;
}

const report = async (postId: string, by = REPORTER) =>
    (await fileNotice({ subjectKind: 'CHANNEL_POST', subjectId: postId, reasonCode: 'SPAM' }, by)).id;

const membership = (userId: string, channel = channelId) =>
    db.channelMembership.findUnique({ where: { channelId_userId: { channelId: channel, userId } } });

const memberCount = async () =>
    (await db.channel.findUniqueOrThrow({ where: { id: channelId } })).memberCount;

const actionsOf = (reportId: string) =>
    db.moderationAction.findMany({ where: { reportId }, orderBy: { createdAt: 'asc' } });

const statementsOf = (actionId: string) =>
    db.statementOfReasons.findMany({ where: { actionId } });

const chainOf = (actionId: string) =>
    db.platformAuditLog.findMany({
        where: {
            scope: 'moderation',
            // The statement's own entry carries the same action id.
            action: { not: 'MODERATION_STATEMENT_QUEUED' },
            detailsJson: { path: ['actionId'], equals: actionId },
        },
    });

async function noticeRow(id: string, status: 'RECEIVED' | 'ACTIONED' | 'REJECTED') {
    const page = await listNotices({ status, limit: 200 });
    return page.find((n) => n.id === id);
}

async function codeOf(p: Promise<unknown>): Promise<string | null> {
    try {
        await p;
        return null;
    } catch (err) {
        return (err as { code?: string }).code ?? String(err);
    }
}

/** Report, and decide the ban as the notice's own outcome. */
async function banByDecision(postId: string) {
    const reportId = await report(postId);
    const { actionId } = await actOnNotice({
        reportId, actionKind: 'CHANNEL_BANNED', rationale: 'repeated spam', actor: MOD,
    });
    return { reportId, actionId };
}

/** Lift `first`, then a new post by the same author. */
async function post2(author: string, first: { actionId: string }): Promise<string> {
    await liftChannelBan({ actionId: first.actionId, rationale: 'ok', actor: MOD });
    return post(author);
}

/** `AUTO_HIDE_THRESHOLD` verified farms report the post. */
async function reportFromVerifiedFarms(postId: string) {
    for (let i = 0; i < AUTO_HIDE_THRESHOLD; i += 1) {
        const reporter = await person();
        const slug = `cban-${randomUUID().slice(0, 8)}`;
        const tenant = await db.tenant.create({ data: { name: slug, slug } });
        tenantIds.push(tenant.id);
        await db.tenantMembership.create({ data: { tenantId: tenant.id, userId: reporter, role: 'EDITOR', status: 'ACTIVE' } });
        await db.farmIdentityClaim.create({
            data: { tenantId: tenant.id, eikHash: `h-${slug}`, status: 'VERIFIED', claimedByUserId: reporter, verifiedAt: new Date() },
        });
        await report(postId, reporter);
    }
}

const autoHidden = async (id: string) =>
    (await db.channelPost.findUniqueOrThrow({ where: { id } })).autoHiddenAt !== null;

describeFn('#3785 — a channel ban', () => {
    beforeAll(async () => {
        for (const [key, nameBg, nameEn] of [
            ['cban', 'Пробен канал', 'Trial channel'], ['cban-other', 'Друг канал', 'Other channel'],
        ]) {
            const row = await db.channel.create({
                data: { key: `crop:${key}-${TAG}`, nameBg: `${nameBg} ${TAG}`, nameEn: `${nameEn} ${TAG}`, kind: 'CROP' },
            });
            if (key === 'cban') channelId = row.id;
            else otherChannelId = row.id;
        }
    });

    beforeEach(() => { sendEmail.mockReset().mockResolvedValue(undefined); });

    afterAll(async () => {
        const channels = [channelId, otherChannelId, ...raceChannels];
        const posts = (await db.channelPost.findMany({ where: { channelId: { in: channels } } })).map((p) => p.id);
        const acts = (await db.moderationAction.findMany({ where: { subjectId: { in: posts } } })).map((a) => a.id);
        const reports = (await db.contentReport.findMany({ where: { subjectId: { in: posts } } })).map((r) => r.id);
        await db.statementOfReasons.deleteMany({ where: { actionId: { in: acts } } });
        await db.moderationAction.deleteMany({ where: { id: { in: acts } } });
        await db.reportSnapshot.deleteMany({ where: { reportId: { in: reports } } });
        await db.contentReport.deleteMany({ where: { id: { in: reports } } });
        await db.channel.deleteMany({ where: { id: { in: channels } } });
        await db.farmIdentityClaim.deleteMany({ where: { tenantId: { in: tenantIds } } });
        await db.tenantMembership.deleteMany({ where: { tenantId: { in: tenantIds } } });
        await db.tenant.deleteMany({ where: { id: { in: tenantIds } } });
        await db.user.deleteMany({ where: { id: { in: users } } });
        await db.$disconnect();
        await appPrisma.$disconnect();
    });

    it('as the notice’s decision: the author cannot post there, others can, and they can elsewhere', async () => {
        const author = await person();
        const colleague = await person();
        const postId = await post(author);
        await post(colleague);
        await post(author, otherChannelId);
        const before = await memberCount();
        const start = Date.now();

        const { reportId, actionId } = await banByDecision(postId);

        expect(await codeOf(postToChannel(ctx(author), channelId, { body: 'again' }))).toBe('CHANNEL_BANNED');
        expect(await codeOf(postToChannel(ctx(colleague), channelId, { body: 'fine' }))).toBeNull();
        expect(await codeOf(postToChannel(ctx(author), otherChannelId, { body: 'fine' }))).toBeNull();

        // The date is real UTC, not shifted by the session's time zone.
        const row = await membership(author);
        expect(Math.abs(row!.bannedAt!.getTime() - start)).toBeLessThan(60_000);
        expect(await memberCount()).toBe(before);

        // The post is untouched: a ban judges the person.
        const kept = await db.channelPost.findUniqueOrThrow({ where: { id: postId } });
        expect(kept.removedByModerationAt).toBeNull();
        expect(kept.deletedAt).toBeNull();

        expect((await db.contentReport.findUniqueOrThrow({ where: { id: reportId } })).status).toBe('ACTIONED');
        const [chain] = await chainOf(actionId);
        expect(chain).toMatchObject({ action: 'MODERATION_ACTION_RECORDED', actorUserId: MOD.userId });
        expect(JSON.stringify(chain.detailsJson)).not.toContain('repeated spam');
        expect(await statementsOf(actionId)).toMatchObject([{ recipientUserId: author, deliveredAt: null }]);

        // What the banned person's own directory says.
        const mine = (await listChannels(ctx(author))).find((c) => c.id === channelId);
        expect(mine).toMatchObject({ banned: true });
    });

    it.each([['bg', 'Пробен канал'], ['en', 'Trial channel']] as const)(
        'the statement and the lift reach the author in %s, naming the channel', async (lang, name) => {
            const author = await person(lang);
            const { actionId } = await banByDecision(await post(author));
            const { liftActionId } = await liftChannelBan({ actionId, rationale: 'appeal upheld', actor: MOD });

            // The queue is global: other suites' rows may be ahead of these two.
            for (let i = 0; i < 40; i += 1) {
                await runStatementDispatch();
                if (!await db.statementOfReasons.count({
                    where: { actionId: { in: [actionId, liftActionId!] }, deliveredAt: null },
                })) break;
            }

            for (const [id, reason] of [[actionId, 'repeated spam'], [liftActionId!, 'appeal upheld']] as const) {
                const [st] = await appPrisma.statementOfReasons.findMany({ where: { actionId: id } });
                expect(st.deliveredAt).not.toBeNull();
                expect(st.locale).toBe(lang);
                expect(st.bodyRendered).toContain(`${name} ${TAG}`);
                expect(st.bodyRendered).toContain(reason);
                // `translateFor` answers a missing string with its key.
                expect(st.bodyRendered).not.toContain('statementOfReasons.');
                expect(st.bodyRendered).not.toMatch(/\{\w+\}/);
            }
            const mails = sendEmail.mock.calls.filter(([m]) => (m as { to: string }).to === `${author}@example.test`);
            expect(mails).toHaveLength(2);
        });

    it('cannot be decided on a notice that is not about a channel post', async () => {
        const id = `cr-cban-${randomUUID()}`;
        await db.contentReport.create({
            data: { id, subjectKind: 'LISTING', subjectId: `el-${id}`, reasonCode: 'SPAM' },
        });
        const act = () => actOnNotice({ reportId: id, actionKind: 'CHANNEL_BANNED', rationale: 'r', actor: MOD });
        expect(await codeOf(act())).toBe('MODERATION_ACTION_NOT_PERFORMABLE');
        await db.contentReport.update({ where: { id }, data: { status: 'ACTIONED' } });
        expect(await codeOf(banNoticeAuthor({ reportId: id, rationale: 'r', actor: MOD })))
            .toBe('MODERATION_ACTION_NOT_PERFORMABLE');
        expect(await actionsOf(id)).toHaveLength(0);
        await db.contentReport.delete({ where: { id } });
    });

    it('after a removal: a second action on the case, and «Възстанови» still gets the removal', async () => {
        const author = await person();
        const postId = await post(author);
        const reportId = await report(postId);

        // Undecided: the ban is the decision's, not an addition to one.
        expect(await codeOf(banNoticeAuthor({ reportId, rationale: 'r', actor: MOD })))
            .toBe('CHANNEL_BAN_NEEDS_ACTIONED_NOTICE');
        expect((await membership(author))!.bannedAt).toBeNull();

        const removal = await actOnNotice({ reportId, actionKind: 'CONTENT_REMOVED', rationale: 'spam', actor: MOD });
        const ban = await banNoticeAuthor({ reportId, rationale: 'third time', actor: MOD });
        expect(ban).toEqual({ actionId: expect.any(String), alreadyBanned: false });
        expect(await statementsOf(ban.actionId!)).toMatchObject([{ recipientUserId: author }]);
        expect(await chainOf(ban.actionId!)).toHaveLength(1);

        // Twice is one ban: no second action, no second letter.
        const at = (await membership(author))!.bannedAt;
        expect(await banNoticeAuthor({ reportId, rationale: 'again', actor: MOD }))
            .toEqual({ actionId: null, alreadyBanned: true });
        expect((await membership(author))!.bannedAt).toEqual(at);
        expect(await actionsOf(reportId)).toHaveLength(2);

        const row = await noticeRow(reportId, 'ACTIONED');
        expect(row?.latestAction).toEqual({ id: removal.actionId, actionKind: 'CONTENT_REMOVED' });
        expect(row?.channelBan).toEqual({
            channelNameBg: `Пробен канал ${TAG}`, channelNameEn: `Trial channel ${TAG}`,
            banned: true, banActionId: ban.actionId,
        });

        // The two are lifted separately: the post comes back, the ban stays.
        expect((await restoreRemovedContent({ actionId: removal.actionId, rationale: 'ok', actor: MOD })).restored).toBe(true);
        expect((await membership(author))!.bannedAt).toEqual(at);
    });

    it('a REJECTED notice cannot carry a ban', async () => {
        const reportId = await report(await post(await person()));
        await actOnNotice({ reportId, actionKind: 'NONE', rationale: 'fine', actor: MOD });
        expect(await codeOf(banNoticeAuthor({ reportId, rationale: 'r', actor: MOD })))
            .toBe('CHANNEL_BAN_NEEDS_ACTIONED_NOTICE');
    });

    it('a second notice shows the same ban, can be closed with it, and can lift it', async () => {
        const author = await person();
        const first = await post(author);
        const second = await post(author);
        const other = await report(second);
        const { actionId } = await banByDecision(first);
        expect((await noticeRow(other, 'RECEIVED'))?.channelBan).toMatchObject({ banned: true, banActionId: actionId });

        const at = (await membership(author))!.bannedAt;
        const again = await actOnNotice({ reportId: other, actionKind: 'CHANNEL_BANNED', rationale: 'same', actor: MOD });
        expect((await membership(author))!.bannedAt).toEqual(at);

        expect((await liftChannelBan({ actionId: again.actionId, rationale: 'ok', actor: MOD })).lifted).toBe(true);
        expect((await noticeRow(other, 'ACTIONED'))?.channelBan).toMatchObject({ banned: false });
    });

    it('the lift lets them post again, records itself once, and refuses other decisions', async () => {
        const author = await person();
        const postId = await post(author);
        const { reportId, actionId } = await banByDecision(postId);
        const before = await memberCount();

        const { liftActionId, lifted } = await liftChannelBan({ actionId, rationale: 'appeal upheld', actor: MOD });
        expect(lifted).toBe(true);
        expect(await codeOf(postToChannel(ctx(author), channelId, { body: 'back' }))).toBeNull();
        expect(await memberCount()).toBe(before);
        const [chain] = await chainOf(liftActionId!);
        expect(chain).toMatchObject({ action: 'MODERATION_CHANNEL_BAN_LIFTED', actorUserId: MOD.userId });
        expect(chain.detailsJson).toMatchObject({ reversedActionId: actionId, reportId });

        expect(await liftChannelBan({ actionId, rationale: 'x', actor: MOD })).toEqual({ liftActionId: null, lifted: false });
        expect((await actionsOf(reportId)).map((a) => a.actionKind)).toEqual(['CHANNEL_BANNED', 'CHANNEL_BAN_LIFTED']);

        expect(await codeOf(liftChannelBan({ actionId: liftActionId!, rationale: 'x', actor: MOD }))).toBe('CHANNEL_BAN_NOT_A_BAN');
        expect(await codeOf(liftChannelBan({ actionId: 'ma-none', rationale: 'x', actor: MOD }))).toBe('MODERATION_ACTION_NOT_FOUND');
    });

    it('leaving or joining at the same moment never loses the ban, nor the count', async () => {
        const mine = await db.channel.create({
            data: { key: `crop:cban-race-${randomUUID()}`, nameBg: 'Р', nameEn: 'R', kind: 'CROP' },
        });
        raceChannels.push(mine.id);
        for (let i = 0; i < 12; i += 1) {
            const author = await person();
            const reportId = await report(await post(author, mine.id));
            // Even rounds: leaves while being banned. Odd: had left, and rejoins.
            if (i % 2) await leaveChannel(ctx(author), mine.id);
            await Promise.all([
                actOnNotice({ reportId, actionKind: 'CHANNEL_BANNED', rationale: 'r', actor: MOD }),
                (i % 2 ? joinChannel : leaveChannel)(ctx(author), mine.id).catch(() => undefined),
            ]);
            expect((await membership(author, mine.id))?.bannedAt ?? null).not.toBeNull();
            await joinChannel(ctx(author), mine.id).catch(() => undefined);
            expect(await codeOf(postToChannel(ctx(author), mine.id, { body: 'x' }))).toBe('CHANNEL_BANNED');
        }
        // The count is what members joined and did not leave, not the ban rows.
        const rows = await db.channelMembership.findMany({ where: { channelId: mine.id } });
        const counted = rows.filter((r) => r.joinedAt.getTime() !== r.bannedAt?.getTime()).length;
        expect((await db.channel.findUniqueOrThrow({ where: { id: mine.id } })).memberCount).toBe(counted);
    });

    it('a member row that a leave would delete is kept when the ban lands in between', async () => {
        // The order made certain: the ban is written, uncommitted, before the
        // leave reads, and commits while the leave waits on the row.
        const author = await person();
        await post(author);
        let leaving!: Promise<string | null>;
        await db.$transaction(async (tx) => {
            await tx.channelMembership.update({
                where: { channelId_userId: { channelId, userId: author } }, data: { bannedAt: new Date() },
            });
            leaving = codeOf(leaveChannel(ctx(author), channelId));
            await new Promise((r) => setTimeout(r, 400));
        });
        await leaving;
        expect((await membership(author))?.bannedAt ?? null).not.toBeNull();
    });

    it('a ban that waited for the author’s erasure writes nothing under their old id', async () => {
        const author = await person();
        const postId = await post(author);
        await leaveChannel(ctx(author), channelId);
        const reportId = await report(postId);
        let banning!: Promise<string | null>;
        await db.$transaction(async (tx) => {
            await tx.$queryRawUnsafe(`SELECT id FROM "User" WHERE id = $1 FOR UPDATE`, author);
            banning = codeOf(actOnNotice({ reportId, actionKind: 'CHANNEL_BANNED', rationale: 'r', actor: MOD }));
            await new Promise((r) => setTimeout(r, 400));
            await tx.channelPost.updateMany({
                where: { authorUserId: author }, data: { authorUserId: `erased-${randomUUID()}` },
            });
        });
        expect(await banning).toBe('CHANNEL_BAN_TARGET_NOT_FOUND');
        expect(await membership(author)).toBeNull();
    });

    it('the id of a ban already lifted does not lift a later one', async () => {
        const author = await person();
        const first = await banByDecision(await post(author));
        const second = await report(await post2(author, first));
        const later = await actOnNotice({ reportId: second, actionKind: 'CHANNEL_BANNED', rationale: 'r', actor: MOD });
        expect(await liftChannelBan({ actionId: first.actionId, rationale: 'stale tab', actor: MOD }))
            .toEqual({ liftActionId: null, lifted: false });
        expect((await membership(author))!.bannedAt).not.toBeNull();
        expect((await liftChannelBan({ actionId: later.actionId, rationale: 'ok', actor: MOD })).lifted).toBe(true);
    });

    it('decided notices come newest first, waiting ones oldest first', async () => {
        const author = await person();
        const ids = [await report(await post(author)), await report(await post(author))];
        const order = async (status: 'RECEIVED' | 'REJECTED') =>
            (await listNotices({ status, limit: 200 })).map((n) => n.id).filter((id) => ids.includes(id));
        expect(await order('RECEIVED')).toEqual(ids);
        for (const reportId of ids) await actOnNotice({ reportId, actionKind: 'NONE', rationale: 'r', actor: MOD });
        expect(await order('REJECTED')).toEqual([...ids].reverse());
    });

    it('two moderators at once record one ban, and one lift', async () => {
        const author = await person();
        const reportId = await report(await post(author));
        await actOnNotice({ reportId, actionKind: 'CONTENT_REMOVED', rationale: 'spam', actor: MOD });

        const bans = await Promise.all([1, 2, 3].map(() => banNoticeAuthor({ reportId, rationale: 'r', actor: MOD })));
        const made = bans.filter((b) => b.actionId !== null);
        expect(made).toHaveLength(1);

        const lifts = await Promise.all([1, 2, 3].map(() =>
            liftChannelBan({ actionId: made[0].actionId!, rationale: 'r', actor: MOD })));
        expect(lifts.filter((l) => l.lifted)).toHaveLength(1);
        expect(await actionsOf(reportId)).toHaveLength(3);
    });

    it('somebody who LEFT is still banned, is not counted, and is not a member after the lift', async () => {
        const author = await person();
        const postId = await post(author);
        await leaveChannel(ctx(author), channelId);
        expect(await membership(author)).toBeNull();
        const before = await memberCount();

        const { actionId } = await banByDecision(postId);
        expect(await memberCount()).toBe(before);
        await joinChannel(ctx(author), channelId).catch(() => undefined);
        expect(await memberCount()).toBe(before);
        expect(await codeOf(postToChannel(ctx(author), channelId, { body: 'back' }))).toBe('CHANNEL_BANNED');
        expect(await codeOf(leaveChannel(ctx(author), channelId))).toBe('CHANNEL_BANNED_CANNOT_LEAVE');

        await liftChannelBan({ actionId, rationale: 'ok', actor: MOD });
        expect(await membership(author)).toBeNull();
        expect(await memberCount()).toBe(before);
        // And the ordinary way in works, counting them once.
        await post(author);
        expect(await memberCount()).toBe(before + 1);
    });

    it('a card, and a post whose author was erased, have nobody to ban', async () => {
        const card = `cp-cban-card-${randomUUID()}`;
        const orphan = `cp-cban-gone-${randomUUID()}`;
        const author = await person();
        await db.channelPost.create({ data: { id: card, channelId, authorUserId: author, kind: 'CARD', body: 'card' } });
        await db.channelPost.create({ data: { id: orphan, channelId, authorUserId: `erased-${randomUUID()}`, body: 'old' } });
        for (const id of [card, orphan]) {
            const reportId = await report(id);
            expect((await noticeRow(reportId, 'RECEIVED'))?.channelBan).toBeNull();
            expect(await codeOf(actOnNotice({ reportId, actionKind: 'CHANNEL_BANNED', rationale: 'r', actor: MOD })))
                .toBe('CHANNEL_BAN_TARGET_NOT_FOUND');
            // The refusal rolled the decision back with it.
            expect((await db.contentReport.findUniqueOrThrow({ where: { id: reportId } })).status).toBe('RECEIVED');
            expect(await actionsOf(reportId)).toHaveLength(0);
        }
    });

    it('neither lifting a ban nor adding one is a review of the post: reports still hide it', async () => {
        const lifted = await post(await person());
        const { actionId } = await banByDecision(lifted);
        await reportFromVerifiedFarms(lifted);
        await liftChannelBan({ actionId, rationale: 'ok', actor: MOD });

        // Removed, restored, reported by three farms, and only then a ban on
        // the OLD notice.
        const added = await post(await person());
        const reportId = await report(added);
        const removal = await actOnNotice({ reportId, actionKind: 'CONTENT_REMOVED', rationale: 'r', actor: MOD });
        await restoreRemovedContent({ actionId: removal.actionId, rationale: 'r', actor: MOD });
        await reportFromVerifiedFarms(added);
        expect((await banNoticeAuthor({ reportId, rationale: 'r', actor: MOD })).alreadyBanned).toBe(false);

        // Control: a ban that IS a decision on the newest notice does review it.
        const decided = await post(await person());
        await reportFromVerifiedFarms(decided);
        await reportFromVerifiedFarms(decided);
        await banByDecision(decided);

        await runChannelAutoHide();
        expect(await autoHidden(lifted)).toBe(true);
        expect(await autoHidden(added)).toBe(true);
        expect(await autoHidden(decided)).toBe(false);
    });

    it('a ban on the very notice that hid the post is a review of it, and is what the console shows', async () => {
        const postId = await post(await person());
        await reportFromVerifiedFarms(postId);
        await runChannelAutoHide();
        expect(await autoHidden(postId)).toBe(true);
        const [auto] = await db.moderationAction.findMany({ where: { subjectId: postId } });
        await reportFromVerifiedFarms(postId);

        const { actionId } = await actOnNotice({
            reportId: auto.reportId!, actionKind: 'CHANNEL_BANNED', rationale: 'r', actor: MOD,
        });
        expect(await autoHidden(postId)).toBe(false);
        expect((await noticeRow(auto.reportId!, 'ACTIONED'))?.latestAction)
            .toEqual({ id: actionId, actionKind: 'CHANNEL_BANNED' });

        // Enough verified notices are still open, all filed before the decision.
        await runChannelAutoHide();
        expect(await autoHidden(postId)).toBe(false);
    });

    it('a ban decided while a lift holds the lock can itself be lifted', async () => {
        const author = await person();
        const [one, two] = [await post(author), await post(author)];
        const second = await report(two);
        await banByDecision(one);
        let banning!: ReturnType<typeof actOnNotice>;
        await db.$transaction(async (tx) => {
            await tx.$queryRawUnsafe(`SELECT id FROM "User" WHERE id = $1 FOR UPDATE`, author);
            banning = actOnNotice({ reportId: second, actionKind: 'CHANNEL_BANNED', rationale: 'r', actor: MOD });
            await new Promise((r) => setTimeout(r, 400));
            await tx.channelMembership.update({
                where: { channelId_userId: { channelId, userId: author } }, data: { bannedAt: null },
            });
            await tx.moderationAction.create({
                data: {
                    id: `ma-cban-${randomUUID()}`, moderatorRef: 'user:test', actionKind: 'CHANNEL_BAN_LIFTED',
                    subjectKind: 'CHANNEL_POST', subjectId: one, rationale: 'r',
                },
            });
        });
        const { actionId } = await banning;
        expect((await membership(author))!.bannedAt).not.toBeNull();
        expect((await liftChannelBan({ actionId, rationale: 'ok', actor: MOD })).lifted).toBe(true);
    });

    it('retention keeps a ban in force past six years, and lets a lifted or erased one go', async () => {
        const cases = await Promise.all(['inForce', 'lifted', 'erased'].map(async (name) => {
            const author = await person();
            return { name, author, ...(await banByDecision(await post(author))) };
        }));
        await liftChannelBan({ actionId: cases[1].actionId, rationale: 'ok', actor: MOD });
        // Banned again, on another notice, which must not hold the first case.
        await banByDecision(await post(cases[1].author));
        await db.user.update({
            where: { id: cases[2].author }, data: { deletionRequestedAt: new Date('2020-01-01T00:00:00.000Z') },
        });
        expect((await eraseAccount(cases[2].author)).applied).toBe(true);
        // The statements are delivered, so only «in force» can hold a case.
        const acts = (await db.moderationAction.findMany({
            where: { reportId: { in: cases.map((c) => c.reportId) } },
        })).map((a) => a.id);
        const old = new Date('2020-01-01T00:00:00.000Z');
        await db.statementOfReasons.updateMany({ where: { actionId: { in: acts } }, data: { createdAt: old, deliveredAt: old } });
        await db.moderationAction.updateMany({ where: { id: { in: acts } }, data: { createdAt: old } });
        await db.reportSnapshot.updateMany({
            where: { reportId: { in: cases.map((c) => c.reportId) } }, data: { capturedAt: old },
        });
        await db.contentReport.updateMany({ where: { id: { in: cases.map((c) => c.reportId) } }, data: { createdAt: old } });

        await runDsaRecordRetention({ now: new Date('2027-01-01T00:00:00.000Z'), db: db as never });

        const left = await db.contentReport.findMany({ where: { id: { in: cases.map((c) => c.reportId) } } });
        expect(left.map((r) => r.id)).toEqual([cases[0].reportId]);
    });
});
