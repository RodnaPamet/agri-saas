/**
 * #3758, part 2 — the photo or voice note of a reported item is copied, and the
 * copy outlives the original.
 *
 * Real database, real file storage and the real send/delete/erase usecases,
 * because the claim is about what they do to the ORIGINAL: a test that wrote its
 * own rows would never show that an author's deletion removes the bytes a
 * notice used to point at. Each "still there" is paired with the original
 * being gone.
 */
import { randomUUID } from 'crypto';

import sharp from 'sharp';

let mockFailAppend = false;
jest.mock('@/lib/audit/platform-audit-writer', () => {
    const actual = jest.requireActual('@/lib/audit/platform-audit-writer');
    return {
        ...actual,
        appendPlatformAuditEntry: jest.fn((...args: unknown[]) =>
            mockFailAppend
                ? Promise.reject(new Error('chain writer down'))
                : actual.appendPlatformAuditEntry(...args),
        ),
    };
});

import { eraseAccount } from '@/app-layer/usecases/account-erasure';
import { postChannelPhoto, postChannelVoiceNote } from '@/app-layer/usecases/channel-media';
import { deleteOwnChannelPost, joinChannel } from '@/app-layer/usecases/channels';
import { deleteDirectMessage } from '@/app-layer/usecases/direct-messages';
import { sendDirectPhoto } from '@/app-layer/usecases/direct-message-photos';
import { openNoticeEvidence, openNoticeEvidenceMedia } from '@/app-layer/usecases/moderation-evidence';
import {
    fileNotice, MEDIA_COPY_FAILED, MEDIA_COPY_OVER_LIMIT, MEDIA_COPY_PENDING, MEDIA_COPY_WAIT_MS,
} from '@/app-layer/usecases/trust-safety';
import type { UserContext } from '@/app-layer/types';
import { logger } from '@/lib/observability/logger';
import { prisma } from '@/lib/prisma';
import { getStorageProvider } from '@/lib/storage';
import { PERSON_CHAT_MEDIA_LIMIT_BYTES } from '@/lib/upload/person-media-quota';

import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;

const TAG = randomUUID().slice(0, 8);
const ALICE = `u-3758m-alice-${TAG}`;
const BORIS = `u-3758m-boris-${TAG}`;
const STRANGER = `u-3758m-stranger-${TAG}`;
const LEAVER = `u-3758m-leaver-${TAG}`;
const PEOPLE = [ALICE, BORIS, STRANGER, LEAVER];
const CONV = `cv-3758m-${TAG}`;
const MODERATOR = { kind: 'user', userId: `u-3758m-mod-${TAG}` } as const;
let channelId = '';
const notices: string[] = [];

const ctxFor = (userId: string): UserContext =>
    ({ requestId: `req-${randomUUID()}`, userId, email: `${userId}@example.test` });

const jpeg = () => sharp({
    create: { width: 48, height: 32, channels: 3, background: { r: Math.floor(Math.random() * 255), g: 110, b: 60 } },
}).jpeg().toBuffer();

/** The magic number an m4a is accepted by, then filler. */
function m4a(): Buffer {
    const head = Buffer.alloc(12);
    head.writeUInt32BE(2060, 0);
    head.write('ftyp', 4, 'latin1');
    head.write('M4A ', 8, 'latin1');
    return Buffer.concat([head, Buffer.alloc(2048, randomUUID())]);
}

async function drain(stream: NodeJS.ReadableStream): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const c of stream) chunks.push(Buffer.from(c as Buffer));
    return Buffer.concat(chunks);
}
const stored = (key: string) => getStorageProvider().head(key).then(() => true, () => false);
const bytesAt = (key: string) => drain(getStorageProvider().readStream(key));

async function file(subjectKind: 'CHANNEL_POST' | 'DIRECT_MESSAGE', subjectId: string, reporter: string | null) {
    const filed = await fileNotice({ subjectKind, subjectId, reasonCode: 'HARASSMENT_OR_HATE' }, reporter);
    notices.push(filed.id);
    return filed;
}
const snapshotOf = (reportId: string) => prisma.reportSnapshot.findFirstOrThrow({ where: { reportId } });
const postKey = async (id: string) =>
    (await prisma.channelPost.findUniqueOrThrow({ where: { id }, select: { attachmentKey: true } })).attachmentKey!;
const messageKey = async (id: string) =>
    (await prisma.directMessage.findUniqueOrThrow({ where: { id }, select: { attachmentKey: true } })).attachmentKey!;
const openings = (reportId: string) => prisma.platformAuditLog.findMany({
    where: { scope: 'moderation', action: 'MODERATION_EVIDENCE_OPENED', detailsJson: { path: ['reportId'], equals: reportId } },
    select: { detailsJson: true, actorUserId: true },
});
const photoPost = async (author = ALICE) =>
    (await postChannelPhoto(ctxFor(author), channelId, { bytes: await jpeg() })).postId;

describeFn('#3758 — the reported photo or voice note is kept', () => {
    beforeAll(async () => {
        for (const id of PEOPLE) await prisma.user.create({ data: { id, email: `${id}@example.test` } });
        channelId = (await prisma.channel.create({
            data: { key: `crop:3758m-${TAG}`, nameBg: 'Тест', nameEn: 'Test', kind: 'CROP' }, select: { id: true },
        })).id;
        await joinChannel(ctxFor(ALICE), channelId);
        await joinChannel(ctxFor(LEAVER), channelId);
        await prisma.conversation.create({
            data: {
                id: CONV, state: 'ACCEPTED', initiatedByUserId: ALICE, lastMessageAt: new Date(),
                participants: { create: [{ userId: ALICE }, { userId: BORIS }] },
            },
        });
    }, 120_000);

    afterEach(() => { mockFailAppend = false; jest.restoreAllMocks(); });

    afterAll(async () => {
        const keys = [
            ...(await prisma.reportSnapshot.findMany({ where: { reportId: { in: notices } }, select: { mediaKey: true } })).map((r) => r.mediaKey),
            ...(await prisma.channelPost.findMany({ where: { channelId }, select: { attachmentKey: true } })).map((r) => r.attachmentKey),
            ...(await prisma.directMessage.findMany({ where: { conversationId: CONV }, select: { attachmentKey: true } })).map((r) => r.attachmentKey),
        ];
        for (const k of keys) if (k) await getStorageProvider().delete(k);
        await prisma.reportSnapshot.deleteMany({ where: { reportId: { in: notices } } });
        await prisma.contentReport.deleteMany({ where: { id: { in: notices } } });
        await prisma.channelPost.deleteMany({ where: { channelId } });
        await prisma.channelMembership.deleteMany({ where: { channelId } });
        await prisma.channel.delete({ where: { id: channelId } });
        await prisma.directMessage.deleteMany({ where: { conversationId: CONV } });
        await prisma.conversationParticipant.deleteMany({ where: { conversationId: CONV } });
        await prisma.conversation.deleteMany({ where: { id: CONV } });
        await prisma.user.deleteMany({ where: { id: { in: PEOPLE } } });
    }, 60_000);

    it('a channel photo is still there after its author deletes the post', async () => {
        const postId = await photoPost();
        const original = await postKey(postId);
        const was = await bytesAt(original);

        const filed = await file('CHANNEL_POST', postId, BORIS);
        await deleteOwnChannelPost(ctxFor(ALICE), postId);
        expect(await stored(original)).toBe(false);

        const copy = await openNoticeEvidenceMedia({ noticeId: filed.id, actor: MODERATOR });
        expect(copy.mime).toBe('image/jpeg');
        expect((await drain(copy.open())).equals(was)).toBe(true);
    });

    it('a voice note is kept too, with its length', async () => {
        const { postId } = await postChannelVoiceNote(ctxFor(ALICE), channelId, { bytes: m4a(), durationMs: 7_000 });
        const was = await bytesAt(await postKey(postId));
        const filed = await file('CHANNEL_POST', postId, null);
        await deleteOwnChannelPost(ctxFor(ALICE), postId);

        const evidence = await openNoticeEvidence({ noticeId: filed.id, actor: MODERATOR });
        expect(evidence.media).toMatchObject({ kind: 'voice', mime: 'audio/mp4', durationMs: 7_000, captureError: null });
        const copy = await openNoticeEvidenceMedia({ noticeId: filed.id, actor: MODERATOR });
        expect((await drain(copy.open())).equals(was)).toBe(true);
    });

    it('a direct photo is still there after its sender deletes it', async () => {
        const { messageId } = await sendDirectPhoto(ctxFor(ALICE), { conversationId: CONV, bytes: await jpeg() });
        const original = await messageKey(messageId);
        const was = await bytesAt(original);
        const filed = await file('DIRECT_MESSAGE', messageId, BORIS);
        await deleteDirectMessage(ctxFor(ALICE), messageId);
        expect(await stored(original)).toBe(false);

        const copy = await openNoticeEvidenceMedia({ noticeId: filed.id, actor: MODERATOR });
        expect((await drain(copy.open())).equals(was)).toBe(true);
    });

    it('the copy survives the erasure of the author’s account', async () => {
        const postId = await photoPost(LEAVER);
        const original = await postKey(postId);
        const filed = await file('CHANNEL_POST', postId, BORIS);
        await prisma.user.update({
            where: { id: LEAVER }, data: { deletionRequestedAt: new Date(Date.now() - 40 * 86_400_000) },
        });
        expect((await eraseAccount(LEAVER)).applied).toBe(true);
        expect(await stored(original)).toBe(false);

        const copy = await openNoticeEvidenceMedia({ noticeId: filed.id, actor: MODERATOR });
        expect((await drain(copy.open())).length).toBeGreaterThan(0);
    });

    it('a stranger’s notice about a direct photo copies nothing and reads no private column', async () => {
        const { messageId } = await sendDirectPhoto(ctxFor(ALICE), { conversationId: CONV, bytes: await jpeg() });
        const copySpy = jest.spyOn(getStorageProvider(), 'copy');

        const reads = jest.spyOn(prisma.directMessage, 'findUnique');
        const privateReads = () => reads.mock.calls.filter(([a]) => {
            const select = a.select as Record<string, unknown>;
            return select.body || select.attachmentKey || select.attachmentSha256;
        }).length;

        const theirs = await file('DIRECT_MESSAGE', messageId, STRANGER);
        expect(reads).toHaveBeenCalledTimes(1);
        expect(privateReads()).toBe(0);
        expect(copySpy).not.toHaveBeenCalled();
        expect(await snapshotOf(theirs.id)).toMatchObject({
            captureError: 'SUBJECT_NOT_VISIBLE_TO_REPORTER', body: '',
            mediaKey: null, mediaMime: null, mediaSha256: null, mediaCaptureError: null,
        });
        // The control: the same call by a participant does copy, and the two
        // answers are the same shape.
        const mine = await file('DIRECT_MESSAGE', messageId, BORIS);
        expect(copySpy).toHaveBeenCalledTimes(1);
        expect(privateReads()).toBe(1);
        expect(Object.keys(theirs).sort()).toEqual(Object.keys(mine).sort());
        expect(Object.keys(mine).sort()).toEqual(['id', 'status']);
    });

    it('a second notice about the same photo shares the first one’s copy', async () => {
        const postId = await photoPost();
        const copySpy = jest.spyOn(getStorageProvider(), 'copy');
        const first = await snapshotOf((await file('CHANNEL_POST', postId, null)).id);
        const second = await snapshotOf((await file('CHANNEL_POST', postId, null)).id);
        expect(copySpy).toHaveBeenCalledTimes(1);
        expect(second.mediaKey).toBe(first.mediaKey);
        expect(second.mediaCaptureError).toBeNull();
        // Never a copy that retention could be about to delete.
        await prisma.reportSnapshot.updateMany({
            where: { mediaKey: first.mediaKey }, data: { capturedAt: new Date(Date.now() - 366 * 86_400_000) },
        });
        const third = await snapshotOf((await file('CHANNEL_POST', postId, null)).id);
        expect(third.mediaKey).not.toBe(first.mediaKey);
        expect(third.mediaCaptureError).toBeNull();
    });

    it('one author’s copies stop at a limit, so posting, reporting and deleting in a loop cannot fill the disk', async () => {
        const kept = await file('CHANNEL_POST', await photoPost(), BORIS);
        await prisma.reportSnapshot.updateMany({
            where: { reportId: kept.id }, data: { mediaBytes: PERSON_CHAT_MEDIA_LIMIT_BYTES },
        });
        const copySpy = jest.spyOn(getStorageProvider(), 'copy');

        const { messageId } = await sendDirectPhoto(ctxFor(ALICE), { conversationId: CONV, bytes: await jpeg() });
        for (const [kind, id] of [['CHANNEL_POST', await photoPost()], ['DIRECT_MESSAGE', messageId]] as const) {
            const over = await file(kind, id, BORIS);
            expect(await openNoticeEvidence({ noticeId: over.id, actor: MODERATOR })).toMatchObject({
                state: 'captured', media: { kind: 'photo', captureError: MEDIA_COPY_OVER_LIMIT },
            });
            expect((await snapshotOf(over.id)).mediaKey).toBeNull();
        }
        expect(copySpy).not.toHaveBeenCalled();

        // The control: it is per author. BORIS has no copies yet.
        const theirs = await sendDirectPhoto(ctxFor(BORIS), { conversationId: CONV, bytes: await jpeg() });
        const other = await file('DIRECT_MESSAGE', theirs.messageId, ALICE);
        expect((await snapshotOf(other.id)).mediaCaptureError).toBeNull();
        expect(copySpy).toHaveBeenCalledTimes(1);
        await prisma.reportSnapshot.updateMany({ where: { reportId: kept.id }, data: { mediaBytes: 1 } });
    });

    it('a failed look for an earlier copy costs the copy, not the text', async () => {
        const postId = await photoPost();
        const lookup = jest.spyOn(prisma.reportSnapshot, 'findFirst').mockRejectedValueOnce(new Error('db said no') as never);
        const filed = await file('CHANNEL_POST', postId, BORIS);
        expect(lookup).toHaveBeenCalled();
        expect(await snapshotOf(filed.id)).toMatchObject({
            captureError: null, body: expect.stringContaining('attachment: image/jpeg'),
            mediaKey: null, mediaCaptureError: MEDIA_COPY_FAILED,
        });
    });

    it('a copy that fails keeps the notice, its text, and says so', async () => {
        const postId = await photoPost();
        const original = await postKey(postId);
        await getStorageProvider().delete(original);

        const warn = jest.spyOn(logger, 'warn');
        const filed = await file('CHANNEL_POST', postId, BORIS);
        const line = warn.mock.calls.find(([m]) => m === 'trust-safety.media_copy_failed');
        expect(line?.[1]).toMatchObject({ reportId: filed.id, error: 'ENOENT' });
        expect(JSON.stringify(line)).not.toContain(original);
        expect(filed.status).toBe('RECEIVED');
        const evidence = await openNoticeEvidence({ noticeId: filed.id, actor: MODERATOR });
        expect(evidence).toMatchObject({ state: 'captured', media: { kind: 'photo', captureError: MEDIA_COPY_FAILED } });
        await expect(openNoticeEvidenceMedia({ noticeId: filed.id, actor: MODERATOR }))
            .rejects.toMatchObject({ code: 'MODERATION_EVIDENCE_MEDIA_NOT_FOUND', status: 404 });
    });

    it('a copy cut short is not shown as the item', async () => {
        const postId = await photoPost();
        const storage = getStorageProvider();
        jest.spyOn(storage, 'copy').mockImplementation(async (_from, to) => {
            await storage.write(to, Buffer.from('half'));
        });
        const filed = await file('CHANNEL_POST', postId, BORIS);
        expect((await snapshotOf(filed.id)).mediaCaptureError).toBe(MEDIA_COPY_FAILED);
        await expect(openNoticeEvidenceMedia({ noticeId: filed.id, actor: MODERATOR }))
            .rejects.toMatchObject({ code: 'MODERATION_EVIDENCE_MEDIA_NOT_FOUND' });
    });

    it('slow storage holds the filing up for the bounded wait only, and the copy still lands', async () => {
        const postId = await photoPost();
        const storage = getStorageProvider();
        const real = storage.copy.bind(storage);
        let release!: () => void;
        const gate = new Promise<void>((r) => { release = r; });
        jest.spyOn(storage, 'copy').mockImplementation(async (a, b) => { await gate; await real(a, b); });

        const started = Date.now();
        const filed = await file('CHANNEL_POST', postId, BORIS);
        const took = Date.now() - started;
        expect(took).toBeGreaterThanOrEqual(MEDIA_COPY_WAIT_MS - 50);
        expect(took).toBeLessThan(MEDIA_COPY_WAIT_MS + 3_000);
        // The row already names where the copy will be, so nothing can be orphaned.
        expect(await snapshotOf(filed.id)).toMatchObject({
            mediaCaptureError: MEDIA_COPY_PENDING, mediaKey: expect.stringMatching(/^dsa-evidence\//),
        });
        release();
        for (let i = 0; i < 50 && (await snapshotOf(filed.id)).mediaCaptureError !== null; i++) {
            await new Promise((r) => setTimeout(r, 50));
        }
        expect((await snapshotOf(filed.id)).mediaCaptureError).toBeNull();
    });

    it('a snapshot that cannot be stored does not fail the notice', async () => {
        const postId = await photoPost();
        const spy = jest.spyOn(prisma.reportSnapshot, 'create').mockRejectedValueOnce(new Error('db said no') as never);
        const filed = await file('CHANNEL_POST', postId, BORIS);
        expect(spy).toHaveBeenCalled();
        expect(filed.status).toBe('RECEIVED');
        expect(await prisma.reportSnapshot.count({ where: { reportId: filed.id } })).toBe(0);
        expect(await openNoticeEvidence({ noticeId: filed.id, actor: MODERATOR }))
            .toMatchObject({ state: 'not_captured', captureError: 'NO_SNAPSHOT', media: null });
    });

    describe('opening it', () => {
        it('is recorded under the person, as media, and never names the storage key', async () => {
            const filed = await file('CHANNEL_POST', await photoPost(), BORIS);
            const { mediaKey } = await snapshotOf(filed.id);
            const evidence = await openNoticeEvidence({ noticeId: filed.id, actor: MODERATOR });
            await openNoticeEvidenceMedia({ noticeId: filed.id, actor: MODERATOR });

            const rows = await openings(filed.id);
            expect(rows).toHaveLength(2);
            const media = rows.find((r) => (r.detailsJson as { part?: string }).part === 'media');
            expect(media).toMatchObject({
                actorUserId: MODERATOR.userId,
                detailsJson: { subjectKind: 'CHANNEL_POST', captured: true, moderatorRef: `user:${MODERATOR.userId}` },
            });
            expect(mediaKey).toBeTruthy();
            expect(JSON.stringify([evidence, rows])).not.toContain(mediaKey!);
        });

        it('is refused when it cannot be recorded, before the file is opened', async () => {
            const filed = await file('CHANNEL_POST', await photoPost(), BORIS);
            const read = jest.spyOn(getStorageProvider(), 'readStream');
            mockFailAppend = true;
            await expect(openNoticeEvidenceMedia({ noticeId: filed.id, actor: MODERATOR }))
                .rejects.toMatchObject({ code: 'MODERATION_EVIDENCE_UNRECORDED', status: 503 });
            expect(read).not.toHaveBeenCalled();
            expect(await openings(filed.id)).toHaveLength(0);
        });
    });
});
