/**
 * Slowing, closing and reopening a channel (#3858), against a real database:
 * that it takes effect for a member at once, and that the record says who, from
 * what and to what.
 */
import { randomUUID } from 'crypto';

import { listChannelSettings, setChannelSettings } from '@/app-layer/usecases/channel-controls';
import { joinChannel, listChannels, listMyClosedChannels, postToChannel, readChannelFeed } from '@/app-layer/usecases/channels';
import type { UserContext } from '@/app-layer/types';
import { verifyPlatformChain } from '@/lib/audit/platform-audit-writer';
import prisma from '@/lib/prisma';

import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = randomUUID().slice(0, 8);
const MODERATOR = `u-3858-mod-${TAG}`;
const actor = { kind: 'user', userId: MODERATOR } as const;
const member: UserContext = { requestId: 'r', userId: `u-3858-m-${TAG}`, email: 'm@example.test' };
const visitor: UserContext = { ...member, userId: `u-3858-v-${TAG}` };
let channelId = '';

const entries = async () =>
    (await prisma.platformAuditLog.findMany({
        where: { action: 'CHANNEL_SETTINGS_CHANGED', actorUserId: MODERATOR },
        orderBy: { occurredAt: 'asc' },
    })).map((e) => e.detailsJson as { channelId: string; from: object; to: object; moderatorRef: string });

describeFn('channel settings from the moderation console (#3858)', () => {
    beforeAll(async () => {
        channelId = (await prisma.channel.create({
            data: { key: `topic:3858c-${TAG}`, nameBg: 'Тест', nameEn: 'T', kind: 'TOPIC' },
            select: { id: true },
        })).id;
        await joinChannel(member, channelId);
    }, 60_000);
    afterAll(async () => {
        await prisma.channel.deleteMany({ where: { id: channelId } });
        await prisma.$disconnect();
    });

    it('slows a channel, and a member is held to it', async () => {
        await postToChannel(member, channelId, { body: 'първа' });
        await postToChannel(member, channelId, { body: 'втора' });
        expect(await setChannelSettings({ channelId, slowModeSeconds: 300, actor }))
            .toMatchObject({ slowModeSeconds: 300, archivedAt: null });
        await expect(postToChannel(member, channelId, { body: 'трета' }))
            .rejects.toMatchObject({ code: 'CHANNEL_SLOW_MODE' });
    });

    it('closes it: out of the directory, no posts, no joining, still readable', async () => {
        const closed = await setChannelSettings({ channelId, archived: true, actor });
        const again = await setChannelSettings({ channelId, archived: true, actor });
        expect(again.archivedAt).toEqual(closed.archivedAt);

        expect((await listChannels(member)).some((c) => c.id === channelId)).toBe(false);
        expect(await listMyClosedChannels(member)).toEqual([
            { id: channelId, key: `topic:3858c-${TAG}`, nameBg: 'Тест', nameEn: 'T', banned: false },
        ]);
        expect(await listMyClosedChannels(visitor)).toEqual([]);
        expect((await listChannelSettings()).find((c) => c.id === channelId)?.archivedAt).toEqual(closed.archivedAt);
        await expect(postToChannel(member, channelId, { body: 'х' })).rejects.toMatchObject({ code: 'CHANNEL_ARCHIVED' });
        await expect(joinChannel(visitor, channelId)).rejects.toMatchObject({ code: 'CHANNEL_ARCHIVED' });
        expect((await readChannelFeed(member, channelId)).posts).toHaveLength(2);
    });

    it('opens it again with its members, and ends the wait', async () => {
        await setChannelSettings({ channelId, archived: false, slowModeSeconds: 0, actor });
        expect((await listChannels(member)).find((c) => c.id === channelId)).toMatchObject({ joined: true });
        expect(await listMyClosedChannels(member)).toEqual([]);
        await expect(postToChannel(member, channelId, { body: 'отново' })).resolves.toBeTruthy();
    });

    it('records each change once, with who and from what to what', async () => {
        expect(await entries()).toEqual([
            [{ slowModeSeconds: 0, archived: false }, { slowModeSeconds: 300, archived: false }],
            [{ slowModeSeconds: 300, archived: false }, { slowModeSeconds: 300, archived: true }],
            [{ slowModeSeconds: 300, archived: true }, { slowModeSeconds: 0, archived: false }],
        ].map(([from, to]) => expect.objectContaining({
            channelId, from, to, moderatorRef: `user:${MODERATOR}`,
        })));
        expect(await verifyPlatformChain('moderation')).toMatchObject({ intact: true });
    });

    it('refuses a channel that does not exist, and records nothing', async () => {
        const before = (await entries()).length;
        await expect(setChannelSettings({ channelId: 'nope', archived: true, actor }))
            .rejects.toMatchObject({ code: 'CHANNEL_NOT_FOUND' });
        expect(await entries()).toHaveLength(before);
    });
});
