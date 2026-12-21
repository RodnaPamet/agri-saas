/**
 * LISTING channel cards resolve at READ time (owner ruling 2026-12-21).
 *
 * A LISTING card is written once by `channel-cards` and nothing updates it.
 * Until this change its `body` was the seller's own description and its
 * payload carried the listing's facts as of the day it was written — so a
 * listing later withdrawn, expired, removed by a moderator or frozen by a
 * deletion request (#1655) stayed advertised in its oblast channel, and its
 * description stayed findable through channel search.
 *
 * The cards here are written DIRECTLY in the pre-change shape (body = the
 * description) because that is what production holds, and the read path must
 * cover those rows without a backfill. Each hidden state is changed on the
 * listing AFTER its card exists, and is paired with an ACTIVE control, because
 * "unavailable" is also what a resolver that sees nothing would produce.
 */
import { PrismaClient, Role, MembershipStatus } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';

import { DB_URL, DB_AVAILABLE } from './db-helper';
import { hashForLookup } from '@/lib/security/encryption';
import {
    readChannelFeed,
    readPost,
    searchChannelPosts,
    joinChannel,
    postToChannel,
} from '@/app-layer/usecases/channels';
import type { UserContext } from '@/app-layer/types';

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

const TAG = randomUUID().slice(0, 8);
const TENANT = `t-lcl-${TAG}`;
const SELLER = `u-lcl-seller-${TAG}`;
const SYSTEM = `u-lcl-system-${TAG}`;
const READER = `u-lcl-reader-${TAG}`;
/** A unique word in every description, so search assertions are ours alone. */
const NEEDLE = `реколта${TAG}`;
let channelId = '';

function ctx(userId = READER): UserContext {
    return { requestId: `req-${randomUUID()}`, userId, email: `${userId}@example.test` };
}

async function mkListing(): Promise<string> {
    const row = await prisma.exchangeListing.create({
        data: {
            sellerTenantId: TENANT,
            sellerUserId: SELLER,
            side: 'SELL',
            commodity: 'wheat',
            quantityTonnes: '25.000',
            pricePerTonne: '188.65',
            priceCurrency: 'EUR',
            // NOT a real oblast: `channel-cards` picks the newest live listing
            // per region, and a real one would put this suite's listing into
            // another suite's oblast channel when both run against one DB.
            regionCode: 'ZZ-99',
            regionName: 'Тестова област',
            lat: 42.1,
            lon: 24.7,
            status: 'ACTIVE',
            description: `Чиста пшеница, ${NEEDLE}, обадете се на 0888 000 000.`,
        },
        select: { id: true },
    });
    return row.id;
}

/** A card in the PRE-CHANGE shape: the description copied into `body`. */
async function mkLegacyCard(listingId: string): Promise<string> {
    const post = await prisma.channelPost.create({
        data: {
            channelId,
            authorUserId: SYSTEM,
            kind: 'CARD',
            cardKind: 'LISTING',
            cardDay: new Date('2026-12-20T00:00:00Z'),
            cardPayloadJson: {
                region: 'BG-28',
                listingId,
                commodity: 'wheat',
                side: 'SELL',
                quantityTonnes: '25.000',
                pricePerTonne: '188.65',
                priceCurrency: 'EUR',
            },
            body: `Чиста пшеница, ${NEEDLE}, обадете се на 0888 000 000.`,
        },
        select: { id: true },
    });
    return post.id;
}

const HIDDEN_STATES: Array<[string, Record<string, unknown>]> = [
    ['frozen for a deletion request (#1655)', { suppressedForDeletionAt: new Date() }],
    ['removed by a moderator', { removedByModerationAt: new Date() }],
    ['withdrawn by the seller', { status: 'WITHDRAWN' }],
    ['expired', { expiresAt: new Date('2020-01-01T00:00:00Z') }],
];

describeFn('LISTING cards resolve against the LIVE listing on every read', () => {
    beforeAll(async () => {
        await prisma.$connect();
        await prisma.tenant.create({ data: { id: TENANT, name: TENANT, slug: `lcl-${TAG}` } });
        for (const id of [SELLER, SYSTEM, READER]) {
            const email = `${id}@example.test`;
            await prisma.user.create({ data: { id, email, emailHash: hashForLookup(email) } });
        }
        await prisma.tenantMembership.create({
            data: { tenantId: TENANT, userId: SELLER, role: Role.OWNER, status: MembershipStatus.ACTIVE },
        });
        const c = await prisma.channel.create({
            data: { key: `topic:lcl-${TAG}`, kind: 'TOPIC', nameBg: 'Тест', nameEn: 'Test' },
            select: { id: true },
        });
        channelId = c.id;
        await joinChannel(ctx(), channelId);
    });

    afterAll(async () => {
        await prisma.channelPost.deleteMany({ where: { channelId } });
        await prisma.channelMembership.deleteMany({ where: { channelId } });
        await prisma.channel.deleteMany({ where: { id: channelId } });
        await prisma.exchangeListing.deleteMany({ where: { sellerTenantId: TENANT } });
        // Users, tenant and membership are left: audit rows pin them by FK,
        // and every row is uniquely tagged.
        await prisma.$disconnect();
    });

    beforeEach(async () => {
        await prisma.channelPost.deleteMany({ where: { channelId } });
        await prisma.exchangeListing.deleteMany({ where: { sellerTenantId: TENANT } });
    });

    it('CONTROL — an ACTIVE listing reads as live, with facts, and WITHOUT its stored description', async () => {
        const listingId = await mkListing();
        await prisma.exchangeListing.update({ where: { id: listingId }, data: { quantityTonnes: '30.000' } });
        const postId = await mkLegacyCard(listingId);

        const { posts } = await readChannelFeed(ctx(), channelId);
        const view = posts.find((p) => p.id === postId)!;
        expect(view.card).not.toBeNull();
        expect(view.card!.unavailable).toBe(false);
        expect(view.card!.payload).toMatchObject({
            listingId,
            commodity: 'wheat',
            side: 'SELL',
            // From the LIVE row, not the payload written on the day.
            quantityTonnes: '30',
            pricePerTonne: '188.65',
            priceCurrency: 'EUR',
        });
        // The stored body is the description and is never served.
        expect(view.body).not.toContain(NEEDLE);
        expect(view.body).toContain('Пшеница');

        const single = await readPost(ctx(), postId);
        expect(single.post.card!.unavailable).toBe(false);
        expect(JSON.stringify(single.post)).not.toContain(NEEDLE);
    }, 60_000);

    it.each(HIDDEN_STATES)('a listing %s after its card was written reads as unavailable', async (_label, change) => {
        const listingId = await mkListing();
        const postId = await mkLegacyCard(listingId);
        await prisma.exchangeListing.update({ where: { id: listingId }, data: change });

        const { posts } = await readChannelFeed(ctx(), channelId);
        const view = posts.find((p) => p.id === postId)!;
        expect(view).toBeDefined();
        expect(view.deleted).toBe(false);
        expect(view.card!.kind).toBe('LISTING');
        expect(view.card!.unavailable).toBe(true);
        expect(view.card!.payload).toEqual({
            region: 'BG-28',
            listingId: null,
            commodity: null,
            side: null,
            quantityTonnes: null,
            pricePerTonne: null,
            priceCurrency: null,
        });
        expect(view.body).toBe('Обявата вече не е налична');

        // Nowhere in the view: not the description, not a price, not the id.
        for (const v of [view, (await readPost(ctx(), postId)).post]) {
            const wire = JSON.stringify(v);
            expect(wire).not.toContain(NEEDLE);
            expect(wire).not.toContain('188.65');
            expect(wire).not.toContain(listingId);
        }
    }, 60_000);

    it('a hidden listing is NOT found by searching its description', async () => {
        const listingId = await mkListing();
        const postId = await mkLegacyCard(listingId);
        await prisma.exchangeListing.update({
            where: { id: listingId },
            data: { suppressedForDeletionAt: new Date() },
        });
        // CONTROL in the same channel, same needle: a post somebody wrote IS
        // found, so a zero below is the filter and not a broken query.
        await postToChannel(ctx(), channelId, { body: `Търся ${NEEDLE}` });

        const r = await searchChannelPosts(ctx(), { q: NEEDLE, scope: 'all' });
        expect(r.hits.map((h) => h.post.id)).not.toContain(postId);
        expect(r.hits).toHaveLength(1);
        expect(r.hits[0]!.post.body).toContain('Търся');
    }, 60_000);
});
