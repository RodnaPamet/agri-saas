/**
 * P11.9 — erasure clears the farm attribution and the media on a person's
 * channel posts and DMs; display names lose invisible controls (owner rulings
 * 2026-12-21).
 *
 * RED before the change:
 *   - after `eraseAccount`, a channel post still carried `authorTenantId`
 *     (rendered as the farm name, which can be a sole trader's own name), and
 *     every photo / voice attachment — columns and bytes — survived;
 *   - a display name kept bidi override / zero-width characters, and a name
 *     made ONLY of them was stored and published as a non-blank name.
 *
 * Controls: somebody ELSE's post in the same channel keeps its farm and its
 * attachment; a name with ordinary text survives the stripping.
 */
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';

import { eraseAccount } from '@/app-layer/usecases/account-erasure';
import { readOwnProfile, setOwnDisplayName } from '@/app-layer/usecases/person-profile';
import type { UserContext } from '@/app-layer/types';
import { getStorageProvider } from '@/lib/storage';
import { hashForLookup } from '@/lib/security/encryption';

import { DB_URL, DB_AVAILABLE } from './db-helper';

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

const RUN = randomUUID();
const ERASED = `u-p119e-erased-${RUN}`;
const OTHER = `u-p119e-other-${RUN}`;
const FARM = `t-p119e-${RUN}`;
const SHA = 'a'.repeat(64);

let channelId = '';
let conversationId = '';

function ctxFor(userId: string): UserContext {
    return { requestId: `req-${randomUUID()}`, userId, email: `${userId}@example.test` };
}

async function makeUser(id: string): Promise<void> {
    const email = `${id}@example.test`;
    await prisma.user.create({ data: { id, email, emailHash: hashForLookup(email) } });
}

async function stored(key: string): Promise<boolean> {
    return getStorageProvider().head(key).then(() => true, () => false);
}

describeFn('P11.9 — erasure of channel / DM media and farm attribution', () => {
    beforeAll(async () => {
        await prisma.$connect();
        await prisma.tenant.create({ data: { id: FARM, name: 'ЕТ Иван Петров', slug: `p119e-${RUN}`.slice(0, 40) } });
        await makeUser(ERASED);
        await makeUser(OTHER);
        channelId = (await prisma.channel.create({
            data: { key: `crop:p119e-${RUN}`, nameBg: 'Тест', nameEn: 'Test', kind: 'CROP' },
            select: { id: true },
        })).id;
        conversationId = (await prisma.conversation.create({
            data: {
                initiatedByUserId: ERASED, state: 'ACCEPTED', lastMessageAt: new Date(),
                participants: { create: [{ userId: ERASED }, { userId: OTHER }] },
            },
            select: { id: true },
        })).id;
    });

    afterAll(async () => {
        await prisma.channel.deleteMany({ where: { id: channelId } });
        await prisma.conversation.deleteMany({ where: { id: conversationId } });
        await prisma.personProfile.deleteMany({ where: { userId: { in: [ERASED, OTHER] } } });
        await prisma.user.deleteMany({ where: { id: { in: [ERASED, OTHER] } } });
        await prisma.tenant.deleteMany({ where: { id: FARM } });
    });

    it('nulls authorTenantId and clears + deletes attachments; leaves other people alone', async () => {
        const keys = {
            withText: `channel/p119e-${RUN}-a.jpg`,
            photoOnly: `channel/p119e-${RUN}-b.m4a`,
            dm: `dm/p119e-${RUN}-c.jpg`,
            others: `channel/p119e-${RUN}-d.jpg`,
        };
        for (const k of Object.values(keys)) {
            await getStorageProvider().write(k, Buffer.from('bytes'), { mimeType: 'image/jpeg' });
            expect(await stored(k)).toBe(true); // positive control on the instrument
        }
        const att = (key: string, mime = 'image/jpeg') => ({
            attachmentKey: key, attachmentMime: mime, attachmentBytes: 5, attachmentSha256: SHA,
        });

        const withText = await prisma.channelPost.create({
            data: { channelId, authorUserId: ERASED, authorTenantId: FARM, body: 'с текст', ...att(keys.withText) },
            select: { id: true },
        });
        const photoOnly = await prisma.channelPost.create({
            data: {
                channelId, authorUserId: ERASED, authorTenantId: FARM, body: null,
                ...att(keys.photoOnly, 'audio/mp4'), attachmentDurationMs: 1000,
            },
            select: { id: true },
        });
        const textOnly = await prisma.channelPost.create({
            data: { channelId, authorUserId: ERASED, authorTenantId: FARM, body: 'само текст' },
            select: { id: true },
        });
        const others = await prisma.channelPost.create({
            data: { channelId, authorUserId: OTHER, authorTenantId: FARM, body: 'чужд', ...att(keys.others) },
            select: { id: true },
        });
        const dm = await prisma.directMessage.create({
            data: { conversationId, senderUserId: ERASED, body: null, ...att(keys.dm) },
            select: { id: true },
        });

        const outcome = await eraseAccount(ERASED);
        expect(outcome.applied).toBe(true);

        const mine = await prisma.channelPost.findMany({
            where: { id: { in: [withText.id, photoOnly.id, textOnly.id] } },
            select: { id: true, authorTenantId: true, attachmentKey: true, body: true, deletedAt: true },
        });
        for (const p of mine) {
            expect({ id: p.id, authorTenantId: p.authorTenantId, attachmentKey: p.attachmentKey })
                .toEqual({ id: p.id, authorTenantId: null, attachmentKey: null });
        }
        // The words of a post that had words are kept (the registry's ruling);
        // a post that was only a recording now says nothing, so it reads deleted.
        expect(mine.find((p) => p.id === withText.id)!.body).toBe('с текст');
        expect(mine.find((p) => p.id === withText.id)!.deletedAt).toBeNull();
        expect(mine.find((p) => p.id === photoOnly.id)!.deletedAt).not.toBeNull();

        const dmRow = await prisma.directMessage.findUniqueOrThrow({
            where: { id: dm.id }, select: { attachmentKey: true, deletedAt: true },
        });
        expect(dmRow.attachmentKey).toBeNull();
        expect(dmRow.deletedAt).not.toBeNull();

        expect(await stored(keys.withText)).toBe(false);
        expect(await stored(keys.photoOnly)).toBe(false);
        expect(await stored(keys.dm)).toBe(false);

        // Control: the other person's post is untouched, bytes and all.
        const theirs = await prisma.channelPost.findUniqueOrThrow({
            where: { id: others.id }, select: { authorTenantId: true, attachmentKey: true },
        });
        expect(theirs).toEqual({ authorTenantId: FARM, attachmentKey: keys.others });
        expect(await stored(keys.others)).toBe(true);
        await getStorageProvider().delete(keys.others).catch(() => undefined);
    }, 60_000);
});

describeFn('P11.9 — display names lose bidi and zero-width characters', () => {
    const NAMED = `u-p119e-named-${RUN}`;
    const ctx = ctxFor(NAMED);

    beforeAll(async () => {
        await makeUser(NAMED);
    });

    afterAll(async () => {
        await prisma.personProfile.deleteMany({ where: { userId: NAMED } });
        await prisma.user.deleteMany({ where: { id: NAMED } });
        await prisma.$disconnect();
    });

    it('strips them from a real name, keeping the visible text', async () => {
        const out = await setOwnDisplayName(ctx, { displayName: '\u202EИван\u200B Петров\u2066\uFEFF' });
        expect(out).toEqual({ displayName: 'Иван Петров', published: true });
    }, 60_000);

    it('a name made ONLY of them is blank, so it clears and unpublishes', async () => {
        await setOwnDisplayName(ctx, { displayName: 'Иван' });
        const out = await setOwnDisplayName(ctx, {
            displayName: '\u200B\u200C\u200D\u2060\uFEFF\u202A\u202B\u202C\u202D\u202E\u2066\u2067\u2068\u2069',
        });
        expect(out).toEqual({ displayName: null, published: false });
        expect(await readOwnProfile(ctx)).toEqual({ displayName: null, published: false });
    }, 60_000);
});
