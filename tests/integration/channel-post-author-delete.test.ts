/**
 * Deleting your own channel post or reply (#3853).
 *
 * Real Postgres, because the write runs in USER context: `channel_post_update`
 * and `channel_post_moderation_guard` are what would refuse it, and the
 * `channel_post_attachment_complete` CHECK is what a half-cleared attachment
 * would trip. A mock answers all three the way the test hopes.
 */
import { randomUUID } from 'crypto';

import sharp from 'sharp';

import { prisma } from '@/lib/prisma';
import { getStorageProvider } from '@/lib/storage';
import { postChannelPhoto, readChannelAttachment } from '@/app-layer/usecases/channel-media';
import {
    deleteOwnChannelPost,
    joinChannel,
    postToChannel,
    readChannelFeed,
    readPostReplies,
    replyToPost,
} from '@/app-layer/usecases/channels';
import { fileNotice } from '@/app-layer/usecases/trust-safety';
import type { UserContext } from '@/app-layer/types';

import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;

const TAG = randomUUID().slice(0, 8);
const AUTHOR = `u-del-author-${TAG}`;
const OTHER = `u-del-other-${TAG}`;
let channelId = '';

const ctxFor = (userId: string): UserContext => ({
    requestId: `req-${randomUUID()}`, userId, email: `${userId}@example.test`,
});

const post = async (body: string) => (await postToChannel(ctxFor(AUTHOR), channelId, { body })).postId;
const row = (id: string) => prisma.channelPost.findUniqueOrThrow({ where: { id } });

describeFn('an author deletes their own channel post (#3853)', () => {
    beforeAll(async () => {
        const c = await prisma.channel.create({
            data: { key: `crop:del-${TAG}`, nameBg: 'Изтриване', nameEn: 'Delete', kind: 'CROP' },
        });
        channelId = c.id;
        await joinChannel(ctxFor(AUTHOR), channelId);
        await joinChannel(ctxFor(OTHER), channelId);
    }, 120_000);

    afterAll(async () => {
        await prisma.contentReport.deleteMany({ where: { reporterUserId: OTHER } });
        await prisma.channelPost.deleteMany({ where: { channelId } });
        await prisma.channelMembership.deleteMany({ where: { channelId } });
        await prisma.channel.delete({ where: { id: channelId } });
        await prisma.$disconnect();
    });

    it('overwrites the words, keeps the row in the feed, and is idempotent', async () => {
        const id = await post('думи, които съжалявам');
        await deleteOwnChannelPost(ctxFor(AUTHOR), id);

        const after = await row(id);
        expect(after.deletedAt).not.toBeNull();
        expect(after.body).toBe('');

        const { posts } = await readChannelFeed(ctxFor(OTHER), channelId, {});
        expect(posts.find((p) => p.id === id)).toMatchObject({ deleted: true, body: '', author: null });

        await deleteOwnChannelPost(ctxFor(AUTHOR), id);
        expect((await row(id)).deletedAt).toEqual(after.deletedAt);
    });

    it('refuses somebody else, and an id that names nothing', async () => {
        const id = await post('моя');
        await expect(deleteOwnChannelPost(ctxFor(OTHER), id))
            .rejects.toMatchObject({ code: 'CHANNEL_NOT_THE_AUTHOR', status: 403 });
        expect(await row(id)).toMatchObject({ deletedAt: null, body: 'моя' });
        await expect(deleteOwnChannelPost(ctxFor(AUTHOR), `none-${TAG}`))
            .rejects.toMatchObject({ code: 'CHANNEL_POST_NOT_FOUND', status: 404 });
    });

    it('a deleted photo post keeps no key and no bytes', async () => {
        const bytes = await sharp({
            create: { width: 16, height: 16, channels: 3, background: { r: 9, g: 90, b: 9 } },
        }).jpeg().toBuffer();
        const { postId } = await postChannelPhoto(ctxFor(AUTHOR), channelId, { bytes });
        const key = (await row(postId)).attachmentKey!;
        // Control: the object was there and served.
        await expect(getStorageProvider().head(key)).resolves.toBeTruthy();
        await expect(readChannelAttachment(ctxFor(OTHER), postId)).resolves.toBeTruthy();

        await deleteOwnChannelPost(ctxFor(AUTHOR), postId);
        expect(await row(postId)).toMatchObject({
            attachmentKey: null, attachmentMime: null, attachmentBytes: null,
            attachmentSha256: null, attachmentDurationMs: null,
        });
        await expect(readChannelAttachment(ctxFor(OTHER), postId)).rejects.toMatchObject({ status: 404 });
        await expect(getStorageProvider().head(key)).rejects.toBeTruthy();
    }, 60_000);

    it('a reply is deleted on its own and its parent is untouched', async () => {
        const parent = await post('въпрос');
        const { postId } = await replyToPost(ctxFor(AUTHOR), parent, { body: 'отговор' });
        await deleteOwnChannelPost(ctxFor(AUTHOR), postId);
        const { replies } = await readPostReplies(ctxFor(OTHER), parent, {});
        expect(replies.find((r) => r.id === postId)).toMatchObject({ deleted: true, body: '' });
        expect(await row(parent)).toMatchObject({ deletedAt: null, body: 'въпрос' });
    });

    it('works on a post a moderator already hid, and for a banned member', async () => {
        const id = await post('скрита');
        const at = new Date('2026-12-01T00:00:00Z');
        await prisma.channelPost.update({ where: { id }, data: { removedByModerationAt: at } });
        await prisma.channelMembership.updateMany({ where: { channelId, userId: AUTHOR }, data: { bannedAt: at } });
        try {
            await deleteOwnChannelPost(ctxFor(AUTHOR), id);
        } finally {
            await prisma.channelMembership.updateMany({ where: { channelId, userId: AUTHOR }, data: { bannedAt: null } });
        }
        const after = await row(id);
        expect(after.deletedAt).not.toBeNull();
        // Moderation's own mark survives the author's act.
        expect(after.removedByModerationAt).toEqual(at);
    });

    it('keeps the copy a notice took before, and says «deleted» for one filed after', async () => {
        const id = await post('докладвани думи');
        const report = async () => {
            const { id: reportId } = await fileNotice(
                { subjectKind: 'CHANNEL_POST', subjectId: id, reasonCode: 'HARASSMENT_OR_HATE' },
                OTHER,
            );
            return prisma.reportSnapshot.findFirstOrThrow({ where: { reportId } });
        };
        const before = await report();
        await deleteOwnChannelPost(ctxFor(AUTHOR), id);
        const kept = await prisma.reportSnapshot.findUniqueOrThrow({ where: { id: before.id } });
        expect(kept.body).toContain('докладвани думи');
        expect((await report()).captureError).toBe('SUBJECT_DELETED');
    });
});
