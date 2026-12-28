/**
 * The «@» picker's lookup and a mention under a photo, against a real database
 * (#3858).
 *
 * The lookup is PRIVILEGED, so its `WHERE` is the only fence. Every person here
 * who must not appear has the SAME searched name as the ones who must, so an
 * empty answer cannot pass for a correct one.
 */
import { randomUUID } from 'crypto';
import sharp from 'sharp';

import { findMentionable } from '@/app-layer/usecases/channel-mentionable';
import { postChannelPhoto } from '@/app-layer/usecases/channel-media';
import type { UserContext } from '@/app-layer/types';
import prisma from '@/lib/prisma';
import { getStorageProvider } from '@/lib/storage';

import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = randomUUID().slice(0, 8);
const NAME = `Ралица ${TAG}`;
const id = (who: string) => `u-3858-${who}-${TAG}`;
const ctx = (who: string): UserContext => ({
    requestId: `req-${randomUUID()}`, userId: id(who), email: `${id(who)}@example.test`,
});

/** Everybody but `me` and `plain` is somebody the picker must not name. */
const PEOPLE = {
    me: {},
    plain: {},
    unpublished: { published: false },
    outsider: { member: false },
    banned: { bannedAt: new Date() },
    blockedByMe: {},
    blockedMe: {},
    suspended: { user: { suspendedAt: new Date() } },
    leaving: { user: { deletionRequestedAt: new Date() } },
    terminated: { user: { terminatedAt: new Date() } },
    erased: { user: { pseudonymisedAt: new Date() } },
} as Record<string, { published?: boolean; member?: boolean; bannedAt?: Date; user?: object }>;

let channelId = '';
let closedId = '';

describeFn('whom a channel post may mention (#3858)', () => {
    beforeAll(async () => {
        const make = (key: string, over: object = {}) => prisma.channel.create({
            data: { key: `topic:3858-${key}-${TAG}`, nameBg: 'Тест', nameEn: 'T', kind: 'TOPIC', ...over },
            select: { id: true },
        });
        channelId = (await make('open')).id;
        closedId = (await make('closed', { archivedAt: new Date() })).id;
        for (const [who, p] of Object.entries(PEOPLE)) {
            await prisma.user.create({ data: { id: id(who), email: `${id(who)}@example.test`, ...p.user } });
            await prisma.personProfile.create({
                data: { userId: id(who), displayName: `${NAME} ${who}`, published: p.published ?? true },
            });
            if (p.member !== false) {
                await prisma.channelMembership.create({
                    data: { channelId, userId: id(who), bannedAt: p.bannedAt ?? null },
                });
            }
        }
        await prisma.userBlock.createMany({
            data: [
                { blockerUserId: id('me'), blockedUserId: id('blockedByMe') },
                { blockerUserId: id('blockedMe'), blockedUserId: id('me') },
            ],
        });
    }, 120_000);

    afterAll(async () => {
        const users = Object.keys(PEOPLE).map(id);
        const media = await prisma.channelPost.findMany({ where: { channelId }, select: { attachmentKey: true } });
        for (const m of media) {
            if (m.attachmentKey) await getStorageProvider().delete(m.attachmentKey).catch(() => undefined);
        }
        await prisma.channel.deleteMany({ where: { id: { in: [channelId, closedId] } } });
        await prisma.userBlock.deleteMany({ where: { blockerUserId: { in: users } } });
        await prisma.personProfile.deleteMany({ where: { userId: { in: users } } });
        await prisma.user.deleteMany({ where: { id: { in: users } } });
        await prisma.$disconnect();
    }, 60_000);

    it('names the one member who may be named, whatever the case of the letters', async () => {
        expect(await findMentionable(ctx('me'), channelId, ` ${NAME.toUpperCase()} `)).toEqual([
            { userId: id('plain'), displayName: `${NAME} plain` },
        ]);
    });

    it('stops at eight', async () => {
        const extra = Array.from({ length: 12 }, (_, i) => id(`many${i}`));
        await prisma.user.createMany({ data: extra.map((u) => ({ id: u, email: `${u}@example.test` })) });
        await prisma.personProfile.createMany({
            data: extra.map((userId) => ({ userId, displayName: `Много ${TAG}`, published: true })),
        });
        await prisma.channelMembership.createMany({ data: extra.map((userId) => ({ channelId, userId })) });
        try {
            expect(await findMentionable(ctx('me'), channelId, `Много ${TAG}`)).toHaveLength(8);
        } finally {
            await prisma.channelMembership.deleteMany({ where: { userId: { in: extra } } });
            await prisma.personProfile.deleteMany({ where: { userId: { in: extra } } });
            await prisma.user.deleteMany({ where: { id: { in: extra } } });
        }
    });

    it.each(['%%', '__', '\\\\'])('reads «%s» as letters, not as "anybody"', async (typed) => {
        expect(await findMentionable(ctx('me'), channelId, typed)).toEqual([]);
    });

    it.each([
        ['a non-member', 'outsider', () => channelId, NAME, 'CHANNEL_NOT_A_MEMBER'],
        ['a banned member', 'banned', () => channelId, NAME, 'CHANNEL_BANNED'],
        ['one letter', 'me', () => channelId, ' Р ', 'SEARCH_TOO_SHORT'],
        ['a novel', 'me', () => channelId, 'а'.repeat(101), 'SEARCH_TOO_LONG'],
        ['a closed channel', 'me', () => closedId, NAME, 'CHANNEL_ARCHIVED'],
        ['no such channel', 'me', () => 'nope', NAME, 'CHANNEL_NOT_FOUND'],
    ])('refuses %s', async (_what, who, where, q, code) => {
        await expect(findMentionable(ctx(who), where(), q)).rejects.toMatchObject({ code });
    });

    it('records and keeps a mention made under a photo', async () => {
        const bytes = await sharp({
            create: { width: 20, height: 20, channels: 3, background: { r: 9, g: 90, b: 9 } },
        }).jpeg().toBuffer();
        const { postId } = await postChannelPhoto(ctx('me'), channelId, {
            bytes, body: `@${NAME} plain виж`, mentionUserIds: [id('plain'), id('outsider')],
        });
        const rows = await prisma.channelPostMention.findMany({ where: { postId }, select: { userId: true } });
        expect(rows).toEqual([{ userId: id('plain') }]);
    }, 60_000);
});
