/**
 * One person's photos and recordings in messages and channels have a total.
 */
import { randomUUID } from 'crypto';

import sharp from 'sharp';

import { postChannelPhoto } from '@/app-layer/usecases/channel-media';
import { joinChannel } from '@/app-layer/usecases/channels';
import { sendDirectPhoto } from '@/app-layer/usecases/direct-message-photos';
import { deleteDirectMessage } from '@/app-layer/usecases/direct-messages';
import type { UserContext } from '@/app-layer/types';
import { prisma } from '@/lib/prisma';
import { getStorageProvider } from '@/lib/storage';
import { PERSON_CHAT_MEDIA_LIMIT_BYTES } from '@/lib/upload/person-media-quota';

import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = randomUUID().slice(0, 8);
const ANA = `u-cmq-ana-${TAG}`;
const BORIS = `u-cmq-boris-${TAG}`;
const CONV = `cv-cmq-${TAG}`;
const ctx = (userId: string): UserContext => ({ requestId: randomUUID(), userId, email: `${userId}@example.test` });
const FULL = expect.objectContaining({ code: 'CHAT_MEDIA_QUOTA_EXCEEDED', status: 413 });

describeFn('chat media ceiling per person', () => {
    let channelId = '';
    let photo: Buffer;
    let stored: string[] = [];

    beforeAll(async () => {
        photo = await sharp({ create: { width: 64, height: 48, channels: 3, background: '#3a5' } }).jpeg().toBuffer();
        channelId = (await prisma.channel.create({
            data: { key: `topic:cmq-${TAG}`, nameBg: 'Тест', nameEn: 'Test', kind: 'TOPIC' },
        })).id;
        await joinChannel(ctx(ANA), channelId);
        await joinChannel(ctx(BORIS), channelId);
        await prisma.conversation.create({
            data: {
                id: CONV, state: 'ACCEPTED', initiatedByUserId: ANA, lastMessageAt: new Date(),
                participants: { create: [{ userId: ANA }, { userId: BORIS }] },
            },
        });
        const storage = getStorageProvider();
        const write = storage.write.bind(storage);
        jest.spyOn(storage, 'write').mockImplementation(async (key, ...rest) => {
            stored.push(key);
            return write(key, ...rest);
        });
    });
    beforeEach(async () => {
        stored = [];
        await prisma.directMessage.deleteMany({ where: { conversationId: CONV } });
        await prisma.channelPost.deleteMany({ where: { channelId } });
    });
    afterAll(async () => {
        jest.restoreAllMocks();
        await prisma.conversation.deleteMany({ where: { id: CONV } });
        await prisma.channel.deleteMany({ where: { id: channelId } });
        await prisma.$disconnect();
    });

    /** Ana's existing media, half in each place, leaving `room` bytes. */
    async function anaHas(room: number): Promise<string> {
        const half = Math.floor((PERSON_CHAT_MEDIA_LIMIT_BYTES - room) / 2);
        await prisma.channelPost.create({
            data: { channelId, authorUserId: ANA, attachmentKey: `t/${randomUUID()}`, attachmentMime: 'image/jpeg', attachmentSha256: 'x', attachmentBytes: half },
        });
        return (await prisma.directMessage.create({
            data: {
                conversationId: CONV, senderUserId: ANA, attachmentKey: `t/${randomUUID()}`, attachmentMime: 'image/jpeg', attachmentSha256: 'x',
                attachmentBytes: PERSON_CHAT_MEDIA_LIMIT_BYTES - room - half,
            },
        })).id;
    }
    const inDm = () => sendDirectPhoto(ctx(ANA), { conversationId: CONV, bytes: photo });
    const inChannel = () => postChannelPhoto(ctx(ANA), channelId, { bytes: photo });

    it('a full person is refused in both places, and another person is not', async () => {
        await anaHas(0);
        await expect(inDm()).rejects.toEqual(FULL);
        await expect(inChannel()).rejects.toEqual(FULL);
        // Refused before anything was written.
        expect(stored).toEqual([]);

        await expect(postChannelPhoto(ctx(BORIS), channelId, { bytes: photo })).resolves.toHaveProperty('postId');
    });

    it('deleting a message gives its space back', async () => {
        const old = await anaHas(0);
        await expect(inDm()).rejects.toEqual(FULL);
        await deleteDirectMessage(ctx(ANA), old);
        await expect(inDm()).resolves.toHaveProperty('messageId');
    });

    it('uploads arriving together cannot share the last space, and a refused one leaves no object', async () => {
        await anaHas(Math.floor(photo.length * 1.5));
        const results = await Promise.allSettled([inDm(), inChannel(), inDm(), inChannel()]);
        const refused = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
        expect(results.length - refused.length).toBe(1);
        for (const r of refused) expect(r.reason).toEqual(FULL);

        // The control: the refusals came AFTER the write, so there was
        // something to delete.
        expect(stored.length).toBeGreaterThan(1);
        const left = await Promise.all(stored.map((k) => getStorageProvider().head(k).then(() => true, () => false)));
        expect(left.filter(Boolean)).toHaveLength(1);
    });
});
