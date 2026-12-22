/**
 * Images reach a public farm page only under a consent text that names them —
 * owner ruling 2026-12-22.
 *
 * v1 and v2 listed the text fields and never the logo or the photographs, so
 * an agreement to either is not an agreement to publish a picture. The rule
 * lives in the ONE projection writer, so it is asserted here through the
 * product's own operations: a farm consented under v2 stays PUBLISHED with its
 * text and without its images, the editor is told (`imagesWithheld`), and
 * recording v3 brings the images onto the live page with no further call.
 *
 * Also the owner's preview read, which serves a farm its OWN uploads whether or
 * not they are published, and nobody else's.
 */
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID, createHash } from 'crypto';

import {
    claimFarmBrandHandle,
    readFarmBrandDraft,
    readPublicFarmProfile,
    recordFarmBrandConsent,
    setFarmBrandPublication,
    updateFarmBrand,
} from '@/app-layer/usecases/public-farm-profile';
import { readOwnFarmBrandMedia } from '@/app-layer/usecases/farm-brand-media';
import { resolvePublicMedia } from '@/app-layer/usecases/public-farm-media';
import { fileNotice } from '@/app-layer/usecases/trust-safety';
import { actOnNotice } from '@/app-layer/usecases/moderation';
import { suspendAccount } from '@/app-layer/usecases/account-suspension';
import { requestAccountDeletion } from '@/app-layer/usecases/account-erasure';
import { publicMediaUrl } from '@/app-layer/usecases/public-farm-media';
import { CONSENT_TEXT_VERSION } from '@/lib/public-profile/consent';
import { buildTenantObjectKey, getStorageProvider } from '@/lib/storage';
import { hashForLookup } from '@/lib/security/encryption';
import { makeRequestContext } from '../helpers/make-context';
import { DB_URL, DB_AVAILABLE } from './db-helper';

const describeIfDb = DB_AVAILABLE ? describe : describe.skip;

describeIfDb('public-profile images and the consent text that names them', () => {
    const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
    const handles: string[] = [];
    const tenants: string[] = [];

    beforeAll(async () => {
        await prisma.$connect();
    });

    afterAll(async () => {
        if (handles.length > 0) {
            await prisma.publicFarmProfile.deleteMany({ where: { handle: { in: handles } } });
        }
        if (tenants.length > 0) {
            await prisma.farmBrand.deleteMany({ where: { tenantId: { in: tenants } } });
        }
        await prisma.$disconnect();
    });

    /** A tenant, an admin context, and one stored farm-media image per name. */
    async function aFarm(imageCount: number) {
        const tenantId = `img-${randomUUID().slice(0, 8)}`;
        const userId = `u-${randomUUID()}`;
        tenants.push(tenantId);
        await prisma.tenant.create({ data: { id: tenantId, name: 'Снимки', slug: tenantId } });
        const email = `${userId}@example.test`;
        await prisma.user.create({ data: { id: userId, email, emailHash: hashForLookup(email) } });
        const ctx = makeRequestContext('ADMIN', { tenantId, userId });

        const hashes: string[] = [];
        for (let i = 0; i < imageCount; i++) {
            // Stored for real, so the owner read can stream it.
            const bytes = Buffer.from(`not-really-a-jpeg-${tenantId}-${i}`);
            const sha256 = createHash('sha256').update(bytes).digest('hex');
            const pathKey = buildTenantObjectKey(tenantId, 'farm-media', `seed-${i}.jpg`);
            await getStorageProvider().write(pathKey, bytes, { mimeType: 'image/jpeg' });
            await prisma.fileRecord.create({
                data: {
                    tenantId,
                    pathKey,
                    originalName: `seed-${i}.jpg`,
                    mimeType: 'image/jpeg',
                    sizeBytes: bytes.length,
                    sha256,
                    status: 'STORED',
                    scanStatus: 'CLEAN',
                    uploadedByUserId: userId,
                    domain: 'farm-media',
                },
            });
            hashes.push(sha256);
        }
        return { ctx, hashes };
    }

    /** Publish through the product's own operations under `version`. */
    async function publishUnder(ctx: ReturnType<typeof makeRequestContext>, version: string) {
        const handle = `i${randomUUID().slice(0, 8).replace(/-/g, '')}`;
        handles.push(handle);
        await updateFarmBrand(ctx, { displayName: 'Стопанство Снимка', tagline: 'Зърно' });
        await claimFarmBrandHandle(ctx, handle);
        await recordFarmBrandConsent(ctx, { textVersion: version });
        await setFarmBrandPublication(ctx, true);
        return handle;
    }

    it('the current consent text is v3', () => {
        // The copy that names the logo and photos ships with this version;
        // a build rendering it under an older label would record agreement to
        // a text that did not mention images.
        expect(CONSENT_TEXT_VERSION).toBe('v3');
    });

    it('a farm consented under v2 stays published WITHOUT its images, and v3 brings them back', async () => {
        const { ctx, hashes } = await aFarm(3);
        const [logo, ...photos] = hashes;
        const handle = await publishUnder(ctx, 'v2');

        await updateFarmBrand(ctx, { logoMediaHash: logo, photoMediaHashes: photos });

        // Still public, text intact — nobody is unpublished by the bump.
        const before = await readPublicFarmProfile(handle);
        expect(before).not.toBeNull();
        expect(before?.displayName).toBe('Стопанство Снимка');
        expect(before?.tagline).toBe('Зърно');
        // …and no image crossed.
        expect(before?.logoUrl).toBeNull();
        expect(before?.photoUrls).toEqual([]);
        const row = await prisma.publicFarmProfile.findUnique({ where: { handle } });
        expect(row?.logoMediaHash).toBeNull();
        expect(row?.photoMediaHashes).toEqual([]);

        // The editor is told, and still holds the images to show the owner.
        const draft = await readFarmBrandDraft(ctx);
        expect(draft?.imagesWithheld).toBe(true);
        expect(draft?.logoMediaHash).toBe(logo);
        expect(draft?.photoMediaHashes).toEqual(photos);

        // Accepting v3 re-projects at once: no publish call follows it here.
        await recordFarmBrandConsent(ctx, { textVersion: 'v3' });
        const after = await readPublicFarmProfile(handle);
        expect(after?.logoUrl).toBe(publicMediaUrl(logo));
        // No thumbnails were derived for these seeds, so the originals cross
        // in the owner's order.
        expect(after?.photoUrls).toEqual(photos.map(publicMediaUrl));
        expect((await readFarmBrandDraft(ctx))?.imagesWithheld).toBe(false);
    });

    it('a farm published under v3 publishes its images on the next save', async () => {
        const { ctx, hashes } = await aFarm(2);
        const handle = await publishUnder(ctx, 'v3');

        await updateFarmBrand(ctx, { logoMediaHash: hashes[0], photoMediaHashes: [hashes[1]] });

        const page = await readPublicFarmProfile(handle);
        expect(page?.logoUrl).toBe(publicMediaUrl(hashes[0]));
        expect(page?.photoUrls).toEqual([publicMediaUrl(hashes[1])]);
        expect((await readFarmBrandDraft(ctx))?.imagesWithheld).toBe(false);
    });

    it('re-consenting to an OLDER text takes the images back down', async () => {
        // A stale client that still renders v2 records v2. It must not leave
        // pictures on a page the owner was last shown a text without them.
        const { ctx, hashes } = await aFarm(1);
        const handle = await publishUnder(ctx, 'v3');
        await updateFarmBrand(ctx, { logoMediaHash: hashes[0] });
        expect((await readPublicFarmProfile(handle))?.logoUrl).toBe(publicMediaUrl(hashes[0]));

        await recordFarmBrandConsent(ctx, { textVersion: 'v2' });
        expect((await readPublicFarmProfile(handle))?.logoUrl).toBeNull();
    });

    it('an unpublished farm is not "withheld" — there is no live page missing anything', async () => {
        const { ctx, hashes } = await aFarm(1);
        await updateFarmBrand(ctx, { displayName: 'Чернова', logoMediaHash: hashes[0] });
        const draft = await readFarmBrandDraft(ctx);
        expect(draft?.logoMediaHash).toBe(hashes[0]);
        expect(draft?.imagesWithheld).toBe(false);
    });

    describe('the owner preview read', () => {
        it('serves the farm its own UNPUBLISHED upload', async () => {
            const { ctx, hashes } = await aFarm(1);
            const object = await readOwnFarmBrandMedia(ctx, hashes[0]);
            expect(object).not.toBeNull();
            expect(object?.mimeType).toBe('image/jpeg');
            object?.stream.destroy();
        });

        it("answers null for another farm's upload, exactly as for a made-up hash", async () => {
            const mine = await aFarm(0);
            const theirs = await aFarm(1);
            // Positive control: the hash is real and readable by its owner.
            const own = await readOwnFarmBrandMedia(theirs.ctx, theirs.hashes[0]);
            expect(own).not.toBeNull();
            own?.stream.destroy();

            expect(await readOwnFarmBrandMedia(mine.ctx, theirs.hashes[0])).toBeNull();
            expect(await readOwnFarmBrandMedia(mine.ctx, 'f'.repeat(64))).toBeNull();
            expect(await readOwnFarmBrandMedia(mine.ctx, 'not-a-hash')).toBeNull();
        });

        it('refuses a member who is not an admin', async () => {
            const { ctx, hashes } = await aFarm(1);
            const reader = makeRequestContext('READER', { tenantId: ctx.tenantId, userId: ctx.userId });
            await expect(readOwnFarmBrandMedia(reader, hashes[0])).rejects.toBeTruthy();
        });
    });

    /**
     * The coordinator's condition for shipping uploads (2026-12-22): every way
     * a page leaves public view must take its IMAGES with it, not only its
     * text. The public media route serves a hash only while a published
     * projection references it, so each case asserts on `resolvePublicMedia`
     * — the function behind `/api/public/media/{hash}` — with a positive
     * control first, because "null" also describes a route that never served
     * anything.
     */
    describe('the images leave public view with the page', () => {
        const ACTOR = { kind: 'platform-key', generation: 'current' } as const;

        async function aLiveFarmWithImages() {
            const { ctx, hashes } = await aFarm(2);
            await prisma.tenantMembership.create({
                data: { tenantId: ctx.tenantId, userId: ctx.userId, role: 'OWNER', status: 'ACTIVE' },
            });
            const handle = await publishUnder(ctx, 'v3');
            await updateFarmBrand(ctx, { logoMediaHash: hashes[0], photoMediaHashes: [hashes[1]] });
            for (const h of hashes) {
                const served = await resolvePublicMedia(h);
                expect(served).not.toBeNull(); // the control
                served?.stream.destroy();
            }
            return { ctx, hashes, handle };
        }

        async function expectUnservable(hashes: string[]) {
            for (const h of hashes) expect(await resolvePublicMedia(h)).toBeNull();
        }

        it('a moderator takedown', async () => {
            const { hashes, handle } = await aLiveFarmWithImages();
            const notice = await fileNotice(
                { subjectKind: 'PROFILE', subjectId: handle, reasonCode: 'SCAM_OR_FRAUD', detail: null },
                null,
            );
            await actOnNotice({
                reportId: notice.id,
                actionKind: 'CONTENT_REMOVED',
                rationale: 'Снимките подвеждат.',
                actor: ACTOR,
            });
            await expectUnservable(hashes);
        }, 60_000);

        it("the sole owner's account deletion request — at once, not after the 30 days", async () => {
            const { ctx, hashes, handle } = await aLiveFarmWithImages();
            await requestAccountDeletion(ctx.userId);
            expect(await readPublicFarmProfile(handle)).toBeNull();
            await expectUnservable(hashes);
            const brand = await prisma.farmBrand.findUniqueOrThrow({ where: { tenantId: ctx.tenantId } });
            expect(brand.published).toBe(false);
        }, 60_000);

        it('CONTROL: a co-owner who stays keeps the page and its images up', async () => {
            const { ctx, hashes, handle } = await aLiveFarmWithImages();
            const other = `u-${randomUUID()}`;
            const email = `${other}@example.test`;
            await prisma.user.create({ data: { id: other, email, emailHash: hashForLookup(email) } });
            await prisma.tenantMembership.create({
                data: { tenantId: ctx.tenantId, userId: other, role: 'OWNER', status: 'ACTIVE' },
            });
            await requestAccountDeletion(ctx.userId);
            expect(await readPublicFarmProfile(handle)).not.toBeNull();
            const served = await resolvePublicMedia(hashes[0]);
            expect(served).not.toBeNull();
            served?.stream.destroy();
        }, 60_000);

        it("the sole owner's suspension", async () => {
            const { ctx, hashes } = await aLiveFarmWithImages();
            await suspendAccount({ userId: ctx.userId, actor: ACTOR, reason: 'измама' });
            await expectUnservable(hashes);
        }, 60_000);
    });
});
