/**
 * «Полезно» on a channel post (#3858), against a real database: who may give
 * it, that it is one per person, that every reader carries it, and that it
 * tells nobody.
 */
import { randomUUID } from 'crypto';

import {
    deleteOwnChannelPost, joinChannel, leaveChannel, postToChannel, readChannelFeed, readMyActivity, readPost,
    readPostReplies, replyToPost, searchChannelPosts, setHelpful,
} from '@/app-layer/usecases/channels';
import type { UserContext } from '@/app-layer/types';
import prisma from '@/lib/prisma';

const publish = jest.fn();
jest.mock('@/lib/notifications/notification-bus', () => ({
    ...jest.requireActual('@/lib/notifications/notification-bus'),
    publishChannelActivityEvent: (...a: unknown[]) => publish(...a),
}));

import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = randomUUID().slice(0, 8);
const ctx = (who: string): UserContext => ({
    requestId: 'r', userId: `u-3858h-${who}-${TAG}`, email: `${who}@example.test`,
});
const [author, ana, boris, outsider] = ['author', 'ana', 'boris', 'out'].map(ctx) as [UserContext, UserContext, UserContext, UserContext];
let channelId = '';
let postId = '';
const NONE = { count: 0, mine: false };

describeFn('«Полезно» (#3858)', () => {
    beforeAll(async () => {
        channelId = (await prisma.channel.create({
            data: { key: `topic:3858h-${TAG}`, nameBg: 'Тест', nameEn: 'T', kind: 'TOPIC' },
            select: { id: true },
        })).id;
        for (const c of [author, ana, boris]) await joinChannel(c, channelId);
    }, 60_000);
    beforeEach(async () => {
        await prisma.channel.update({ where: { id: channelId }, data: { archivedAt: null } });
        postId = (await postToChannel(author, channelId, { body: `полезен съвет ${TAG}` })).postId;
        publish.mockClear();
    });
    afterAll(async () => {
        await prisma.channel.deleteMany({ where: { id: channelId } });
        await prisma.$disconnect();
    });

    it('counts each person once, and takes one back', async () => {
        expect(await setHelpful(ana, postId, true)).toEqual({ count: 1, mine: true });
        expect(await setHelpful(ana, postId, true)).toEqual({ count: 1, mine: true });
        expect(await setHelpful(boris, postId, true)).toEqual({ count: 2, mine: true });
        expect(await setHelpful(ana, postId, false)).toEqual({ count: 1, mine: false });
        expect(await setHelpful(ana, postId, false)).toEqual({ count: 1, mine: false });
    });

    it('two presses at once are still one', async () => {
        await Promise.all([1, 2, 3].map(() => setHelpful(ana, postId, true)));
        expect((await readPost(ana, postId)).post.helpful).toEqual({ count: 1, mine: true });
    });

    it('is on every read, as each reader sees it', async () => {
        const reply = await replyToPost(boris, postId, { body: 'благодаря', mentionUserIds: [ana.userId] });
        await setHelpful(ana, postId, true);
        await setHelpful(ana, reply.postId, true);
        const seen = { count: 1, mine: true };
        expect((await readPost(ana, postId)).post.helpful).toEqual(seen);
        expect((await readChannelFeed(ana, channelId)).posts.find((p) => p.id === postId)?.helpful).toEqual(seen);
        expect((await readPostReplies(ana, postId)).replies[0]!.helpful).toEqual(seen);
        expect((await searchChannelPosts(ana, { q: TAG })).hits.find((h) => h.post.id === postId)?.post.helpful).toEqual(seen);
        expect((await readMyActivity(ana)).items.find((i) => i.post.id === reply.postId)?.post.helpful).toEqual(seen);
        // Somebody who only looks sees the number, and that it is not theirs.
        expect((await readPost(outsider, postId)).post.helpful).toEqual({ count: 1, mine: false });
    });

    it('tells nobody', async () => {
        await setHelpful(ana, postId, true);
        expect(publish).not.toHaveBeenCalled();
        expect(await prisma.channelPostMention.count({ where: { postId } })).toBe(0);
        expect((await readMyActivity(author)).items.map((i) => i.post.id)).not.toContain(postId);
    });

    it.each(['deletedAt', 'removedByModerationAt', 'autoHiddenAt'])(
        'a post hidden by %s shows none and takes none, and mine can still be taken back', async (column) => {
            await setHelpful(ana, postId, true);
            await prisma.channelPost.update({ where: { id: postId }, data: { [column]: new Date() } });
            expect((await readPost(ana, postId)).post).toMatchObject({ helpful: NONE, author: null });
            await expect(setHelpful(boris, postId, true)).rejects.toMatchObject({ code: 'CHANNEL_POST_DELETED' });
            expect(await setHelpful(ana, postId, false)).toEqual(NONE);
            expect(await prisma.channelPostReaction.count({ where: { postId } })).toBe(0);
        },
    );

    it('refuses my own post, a non-member, a banned member and a closed channel', async () => {
        const refused = (who: UserContext, code: string) =>
            expect(setHelpful(who, postId, true)).rejects.toMatchObject({ code });
        await refused(author, 'CHANNEL_OWN_POST_HELPFUL');
        await refused(outsider, 'CHANNEL_NOT_A_MEMBER');
        const where = { channelId_userId: { channelId, userId: boris.userId } };
        await prisma.channelMembership.update({ where, data: { bannedAt: new Date() } });
        await refused(boris, 'CHANNEL_BANNED');
        await prisma.channelMembership.update({ where, data: { bannedAt: null } });
        await prisma.channel.update({ where: { id: channelId }, data: { archivedAt: new Date() } });
        await refused(ana, 'CHANNEL_ARCHIVED');
        await expect(setHelpful(ana, 'nope', true)).rejects.toMatchObject({ code: 'CHANNEL_POST_NOT_FOUND' });
        expect(await prisma.channelPostReaction.count({ where: { postId } })).toBe(0);
    });

    it('the channel\'s wait between posts does not hold it back', async () => {
        await postToChannel(ana, channelId, { body: 'току-що' });
        await prisma.channel.update({ where: { id: channelId }, data: { slowModeSeconds: 300 } });
        try {
            expect(await setHelpful(ana, postId, true)).toEqual({ count: 1, mine: true });
        } finally {
            await prisma.channel.update({ where: { id: channelId }, data: { slowModeSeconds: 0 } });
        }
    });

    it('somebody who left can take theirs back', async () => {
        await setHelpful(boris, postId, true);
        await leaveChannel(boris, channelId);
        expect(await setHelpful(boris, postId, false)).toEqual(NONE);
        await joinChannel(boris, channelId);
    });

    it('goes with a post its author deletes', async () => {
        await setHelpful(ana, postId, true);
        await deleteOwnChannelPost(author, postId);
        expect((await readPost(ana, postId)).post.helpful).toEqual(NONE);
    });
});
