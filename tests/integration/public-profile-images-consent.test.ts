/**
 * A public farm page shows a LOGO and no photographs, and the logo only under
 * a consent text that names it — owner ruling 2026-12-22, "Only the logo, no
 * photos for now".
 *
 * v1 and v2 listed the text fields and never the logo, so an agreement to
 * either is not an agreement to publish it. The rule lives in the ONE
 * projection writer, so it is asserted here through the product's own
 * operations: a farm consented under v2 stays PUBLISHED with its text and
 * without its logo, the editor is told (`logoWithheld`), and recording v3
 * brings the logo onto the live page with no further call.
 *
 * Photographs: none is published under any consent version, a stored gallery
 * stays unpublished and unservable, and a direct API call cannot save one.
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
import sharp from 'sharp';
import * as avScan from '@/lib/storage/av-scan';

import { readOwnFarmBrandMedia, uploadFarmBrandMedia } from '@/app-layer/usecases/farm-brand-media';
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

    /** A stored, scanned THUMBNAIL derived from `original`, as the upload path writes one. */
    async function aThumbnailFor(ctx: ReturnType<typeof makeRequestContext>, original: string) {
        const bytes = Buffer.from(`thumb-of-${original}`);
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        const pathKey = buildTenantObjectKey(ctx.tenantId, 'farm-media', `thumb-${original.slice(0, 8)}.webp`);
        await getStorageProvider().write(pathKey, bytes, { mimeType: 'image/webp' });
        await prisma.fileRecord.create({
            data: {
                tenantId: ctx.tenantId,
                pathKey,
                originalName: 'thumb.webp',
                mimeType: 'image/webp',
                sizeBytes: bytes.length,
                sha256,
                status: 'STORED',
                scanStatus: 'CLEAN',
                uploadedByUserId: ctx.userId,
                domain: 'farm-media',
                derivedFromSha256: original,
            },
        });
        return sha256;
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
        // The copy that names the logo ships with this version; a build
        // rendering it under an older label would record agreement to a text
        // that did not mention it.
        expect(CONSENT_TEXT_VERSION).toBe('v3');
    });

    it('a farm consented under v2 stays published WITHOUT its logo, and v3 brings it back', async () => {
        const { ctx, hashes } = await aFarm(1);
        const [logo] = hashes;
        const handle = await publishUnder(ctx, 'v2');

        await updateFarmBrand(ctx, { logoMediaHash: logo });

        // Still public, text intact — nobody is unpublished by the bump.
        const before = await readPublicFarmProfile(handle);
        expect(before).not.toBeNull();
        expect(before?.displayName).toBe('Стопанство Снимка');
        expect(before?.tagline).toBe('Зърно');
        // …and the logo did not cross.
        expect(before?.logoUrl).toBeNull();
        const row = await prisma.publicFarmProfile.findUnique({ where: { handle } });
        expect(row?.logoMediaHash).toBeNull();

        // The editor is told, and still holds the logo to show the owner.
        const draft = await readFarmBrandDraft(ctx);
        expect(draft?.logoWithheld).toBe(true);
        expect(draft?.logoMediaHash).toBe(logo);

        // Accepting v3 re-projects at once: no publish call follows it here.
        await recordFarmBrandConsent(ctx, { textVersion: 'v3' });
        const after = await readPublicFarmProfile(handle);
        expect(after?.logoUrl).toBe(publicMediaUrl(logo));
        expect((await readFarmBrandDraft(ctx))?.logoWithheld).toBe(false);
    });

    it('a v3 farm with a logo shows it, on the page and through the public media route', async () => {
        const { ctx, hashes } = await aFarm(1);
        const handle = await publishUnder(ctx, 'v3');

        await updateFarmBrand(ctx, { logoMediaHash: hashes[0] });

        const page = await readPublicFarmProfile(handle);
        expect(page?.logoUrl).toBe(publicMediaUrl(hashes[0]));
        const served = await resolvePublicMedia(hashes[0]);
        expect(served).not.toBeNull();
        served?.stream.destroy();
        expect((await readFarmBrandDraft(ctx))?.logoWithheld).toBe(false);
    });

    it("the editor's logoUrl is the THUMBNAIL the live page serves, not the original", async () => {
        const { ctx, hashes } = await aFarm(1);
        const thumb = await aThumbnailFor(ctx, hashes[0]);
        const handle = await publishUnder(ctx, 'v3');
        await updateFarmBrand(ctx, { logoMediaHash: hashes[0] });

        const page = await readPublicFarmProfile(handle);
        expect(page?.logoUrl).toBe(publicMediaUrl(thumb)); // the control: the page publishes the thumbnail
        const draft = await readFarmBrandDraft(ctx);
        expect(draft?.logoMediaHash).toBe(hashes[0]); // the hash a save echoes back is still the original
        expect(draft?.logoUrl).toBe(page?.logoUrl);
        // ...and it answers: the original's URL is the one that would 404.
        expect(await resolvePublicMedia(hashes[0])).toBeNull();
        const served = await resolvePublicMedia(thumb);
        expect(served).not.toBeNull();
        served?.stream.destroy();
    });

    it('a farm with STORED photo hashes shows none of them, under the current text', async () => {
        // Rows that hold a gallery from before the ruling. Written to the
        // column directly — the product can no longer put them there — and
        // then a normal save re-projects the page.
        const { ctx, hashes } = await aFarm(3);
        const [logo, ...photos] = hashes;
        const handle = await publishUnder(ctx, 'v3');
        await prisma.farmBrand.update({
            where: { tenantId: ctx.tenantId },
            data: { photoMediaHashes: photos },
        });
        await updateFarmBrand(ctx, { logoMediaHash: logo });

        const page = await readPublicFarmProfile(handle);
        // The control: the same projection DID publish the logo.
        expect(page?.logoUrl).toBe(publicMediaUrl(logo));
        expect(page?.photoUrls).toEqual([]);
        const row = await prisma.publicFarmProfile.findUnique({ where: { handle } });
        expect(row?.photoMediaHashes).toEqual([]);
        for (const h of photos) expect(await resolvePublicMedia(h)).toBeNull();

        // Kept on the private row, and reported to the owner without a URL.
        const draft = await readFarmBrandDraft(ctx);
        expect(draft?.photoMediaHashes).toEqual(photos);
        expect(draft?.photoUrls).toEqual([]);
    });

    it('a direct API call cannot save a photograph, and the refusal writes nothing', async () => {
        const { ctx, hashes } = await aFarm(2);
        const handle = await publishUnder(ctx, 'v3');

        await expect(
            updateFarmBrand(ctx, { logoMediaHash: hashes[0], photoMediaHashes: [hashes[1]] }),
        ).rejects.toMatchObject({ code: 'FARM_BRAND_PHOTOS_UNAVAILABLE' });

        // Refused WHOLE: the logo in the same request did not land either.
        const brand = await prisma.farmBrand.findUniqueOrThrow({ where: { tenantId: ctx.tenantId } });
        expect(brand.photoMediaHashes).toEqual([]);
        expect(brand.logoMediaHash).toBeNull();
        expect(await resolvePublicMedia(hashes[1])).toBeNull();
        expect((await readPublicFarmProfile(handle))?.photoUrls).toEqual([]);

        // The control: an EMPTY list is accepted — it is how stored photos are
        // cleared — and the logo then saves.
        await updateFarmBrand(ctx, { logoMediaHash: hashes[0], photoMediaHashes: [] });
        expect((await readPublicFarmProfile(handle))?.logoUrl).toBe(publicMediaUrl(hashes[0]));
    });

    it('re-consenting to an OLDER text takes the logo back down', async () => {
        // A stale client that still renders v2 records v2. It must not leave
        // a logo on a page the owner was last shown a text without it.
        const { ctx, hashes } = await aFarm(1);
        const handle = await publishUnder(ctx, 'v3');
        await updateFarmBrand(ctx, { logoMediaHash: hashes[0] });
        expect((await readPublicFarmProfile(handle))?.logoUrl).toBe(publicMediaUrl(hashes[0]));

        await recordFarmBrandConsent(ctx, { textVersion: 'v2' });
        expect((await readPublicFarmProfile(handle))?.logoUrl).toBeNull();
    });

    it('refuses consent to a text NEWER than the one this server serves, and records nothing', async () => {
        // A v4 recorded today would pre-approve whatever a future v4 names.
        const { ctx, hashes } = await aFarm(1);
        const handle = await publishUnder(ctx, 'v2');
        await updateFarmBrand(ctx, { logoMediaHash: hashes[0] });

        await expect(recordFarmBrandConsent(ctx, { textVersion: 'v4' })).rejects.toMatchObject({
            code: 'FARM_BRAND_CONSENT_VERSION_UNKNOWN',
        });
        expect((await readFarmBrandDraft(ctx))?.consentTextVersion).toBe('v2');
        expect((await readPublicFarmProfile(handle))?.logoUrl).toBeNull();

        // The control: the CURRENT text is accepted.
        await recordFarmBrandConsent(ctx, { textVersion: CONSENT_TEXT_VERSION });
        expect((await readPublicFarmProfile(handle))?.logoUrl).toBe(publicMediaUrl(hashes[0]));
    });

    it('an unpublished farm is not "withheld" — there is no live page missing anything', async () => {
        const { ctx, hashes } = await aFarm(1);
        await updateFarmBrand(ctx, { displayName: 'Чернова', logoMediaHash: hashes[0] });
        const draft = await readFarmBrandDraft(ctx);
        expect(draft?.logoMediaHash).toBe(hashes[0]);
        expect(draft?.logoWithheld).toBe(false);
    });

    describe('the upload refuses an image it could not publish safely (#3802)', () => {
        const TAG = 'p3802-animated-exif';

        it('refuses bytes NOTHING scanned (SKIPPED), and stores nothing', async () => {
            // This suite runs with no scanner, so the verdict here is the real
            // SKIPPED. A logo becomes public, so unscanned bytes are refused —
            // the rule `scanOrRefuse` applies to an `exposure: 'public'` surface.
            const bytes = await sharp({
                create: { width: 16, height: 16, channels: 3, background: { r: 9, g: 9, b: 9 } },
            }).png().toBuffer();
            const { ctx } = await aFarm(0);
            const write = jest.spyOn(getStorageProvider(), 'write');
            try {
                await expect(
                    uploadFarmBrandMedia(ctx, new File([new Uint8Array(bytes)], 'logo.png', { type: 'image/png' })),
                ).rejects.toMatchObject({ code: 'UPLOAD_UNSCANNED_ON_PUBLIC_SURFACE' });
                expect(write).not.toHaveBeenCalled();
            } finally {
                write.mockRestore();
            }
        });

        describe('with a scanner that answers CLEAN', () => {
            beforeEach(() => {
                jest.spyOn(avScan, 'scanUploadedBuffer').mockResolvedValue('CLEAN');
            });
            afterEach(() => {
                jest.restoreAllMocks();
            });

        it('refuses a 2-frame WebP carrying EXIF, and stores nothing', async () => {
            // `stripImageMetadata` passes a multi-page image through UNSTRIPPED
            // and at full size, so without the refusal this would be stored —
            // and then published — with its EXIF intact.
            const frame = (r: number) => sharp({
                create: { width: 16, height: 16, channels: 3, background: { r, g: 80, b: 30 } },
            }).png().toBuffer();
            const bytes = await sharp([await frame(10), await frame(220)], { join: { animated: true } })
                .withMetadata({ exif: { IFD0: { Software: TAG } } })
                .webp()
                .toBuffer();
            // The control: the fixture really is animated and really carries the tag.
            expect((await sharp(bytes).metadata()).pages).toBe(2);
            expect(bytes.includes(Buffer.from(TAG))).toBe(true);

            const { ctx } = await aFarm(0);
            const file = new File([new Uint8Array(bytes)], 'logo.webp', { type: 'image/webp' });
            // Refused BEFORE the original is written, not by the thumbnail's
            // strip afterwards — which would leave the unstripped bytes in
            // storage with no record pointing at them.
            const write = jest.spyOn(getStorageProvider(), 'write');
            try {
                await expect(uploadFarmBrandMedia(ctx, file)).rejects.toMatchObject({
                    code: 'IMAGE_ANIMATED_NOT_ALLOWED',
                });
                expect(write).not.toHaveBeenCalled();
            } finally {
                write.mockRestore();
            }
            expect(await prisma.fileRecord.count({ where: { tenantId: ctx.tenantId } })).toBe(0);
        });

        it('CONTROL: a still WebP with EXIF is stored, stripped', async () => {
            const bytes = await sharp({
                create: { width: 16, height: 16, channels: 3, background: { r: 1, g: 2, b: 3 } },
            }).withMetadata({ exif: { IFD0: { Software: TAG } } }).webp().toBuffer();
            const { ctx } = await aFarm(0);
            const file = new File([new Uint8Array(bytes)], 'logo.webp', { type: 'image/webp' });
            const stored = await uploadFarmBrandMedia(ctx, file);
            const object = await readOwnFarmBrandMedia(ctx, stored.hash);
            expect(object).not.toBeNull();
            const chunks: Buffer[] = [];
            for await (const c of object!.stream) chunks.push(Buffer.from(c as Buffer));
            expect(Buffer.concat(chunks).includes(Buffer.from(TAG))).toBe(false);
        });
        });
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
     * a page leaves public view must take its LOGO with it, not only its
     * text. The public media route serves a hash only while a published
     * projection references it, so each case asserts on `resolvePublicMedia`
     * — the function behind `/api/public/media/{hash}` — with a positive
     * control first, because "null" also describes a route that never served
     * anything.
     */
    describe('the logo leaves public view with the page', () => {
        const ACTOR = { kind: 'platform-key', generation: 'current' } as const;

        async function aLiveFarmWithImages() {
            const { ctx, hashes } = await aFarm(1);
            await prisma.tenantMembership.create({
                data: { tenantId: ctx.tenantId, userId: ctx.userId, role: 'OWNER', status: 'ACTIVE' },
            });
            const handle = await publishUnder(ctx, 'v3');
            await updateFarmBrand(ctx, { logoMediaHash: hashes[0] });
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

        it('CONTROL: a co-owner who stays keeps the page and its logo up', async () => {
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

        it('an ERASED co-owner does not keep the page up when the last owner asks for deletion', async () => {
            const { ctx, hashes, handle } = await aLiveFarmWithImages();
            const erased = `u-${randomUUID()}`;
            const email = `${erased}@example.test`;
            await prisma.user.create({
                data: { id: erased, email, emailHash: hashForLookup(email), pseudonymisedAt: new Date() },
            });
            await prisma.tenantMembership.create({
                data: { tenantId: ctx.tenantId, userId: erased, role: 'OWNER', status: 'ACTIVE' },
            });
            await requestAccountDeletion(ctx.userId);
            expect(await readPublicFarmProfile(handle)).toBeNull();
            await expectUnservable(hashes);
        }, 60_000);

        it("the sole owner's suspension", async () => {
            const { ctx, hashes } = await aLiveFarmWithImages();
            await suspendAccount({ userId: ctx.userId, actor: ACTOR, reason: 'измама' });
            await expectUnservable(hashes);
        }, 60_000);

        async function withdrawalRows(tenantId: string) {
            return prisma.auditLog.findMany({
                where: { tenantId, action: 'FARM_PUBLIC_PAGE_WITHDRAWN' },
                select: { entity: true, entityId: true, userId: true, details: true, detailsJson: true },
            });
        }

        it.each([
            ['a deletion request', 'owner_deletion_requested'],
            ['a suspension', 'owner_suspended'],
        ] as const)('%s writes ONE audit row in the farm trail, naming no person', async (_label, reason) => {
            const { ctx } = await aLiveFarmWithImages();
            if (reason === 'owner_suspended') {
                await suspendAccount({ userId: ctx.userId, actor: ACTOR, reason: 'измама' });
            } else {
                await requestAccountDeletion(ctx.userId);
            }
            const rows = await withdrawalRows(ctx.tenantId);
            expect(rows).toHaveLength(1);
            const brand = await prisma.farmBrand.findUniqueOrThrow({ where: { tenantId: ctx.tenantId } });
            expect(rows[0]).toMatchObject({ entity: 'FarmBrand', entityId: brand.id, userId: null });
            expect(rows[0].detailsJson).toMatchObject({ category: 'custom', reason, unpublished: true });
            expect(JSON.stringify(rows[0])).not.toContain(ctx.userId);
        }, 60_000);

        it('CONTROL: no row when a co-owner keeps the page up, and none for a farm with no page', async () => {
            const kept = await aLiveFarmWithImages();
            const other = `u-${randomUUID()}`;
            const email = `${other}@example.test`;
            await prisma.user.create({ data: { id: other, email, emailHash: hashForLookup(email) } });
            await prisma.tenantMembership.create({
                data: { tenantId: kept.ctx.tenantId, userId: other, role: 'OWNER', status: 'ACTIVE' },
            });
            await requestAccountDeletion(kept.ctx.userId);
            expect(await withdrawalRows(kept.ctx.tenantId)).toHaveLength(0);

            const { ctx: bare } = await aFarm(0);
            await prisma.tenantMembership.create({
                data: { tenantId: bare.tenantId, userId: bare.userId, role: 'OWNER', status: 'ACTIVE' },
            });
            await suspendAccount({ userId: bare.userId, actor: ACTOR, reason: 'измама' });
            expect(await withdrawalRows(bare.tenantId)).toHaveLength(0);
        }, 60_000);

        it('a withdrawal racing a publish under a NEW address leaves no public row behind', async () => {
            // A publish that moves the page from A to B holds the FarmBrand
            // row lock while it writes (`projectFarmBrand`). Played here by
            // hand so the interleaving is certain: lock, re-address the public
            // row and `projectedHandle`, then hold the commit while the
            // suspension starts. Without the withdrawal taking the same lock it
            // reads the committed A, finds nothing under A once the publish
            // commits, and leaves B public with `projectedHandle` cleared —
            // a page no later withdrawal can find.
            const { ctx, handle } = await aLiveFarmWithImages();
            const moved = `m${randomUUID().slice(0, 8).replace(/-/g, '')}`;
            handles.push(moved);

            let locked!: () => void;
            const lockHeld = new Promise<void>((r) => { locked = r; });
            const publish = prisma.$transaction(async (tx) => {
                await tx.$queryRaw`SELECT 1 FROM "FarmBrand" WHERE "tenantId" = ${ctx.tenantId} FOR UPDATE`;
                await tx.publicFarmProfile.update({ where: { handle }, data: { handle: moved } });
                await tx.farmBrand.update({
                    where: { tenantId: ctx.tenantId },
                    data: { handle: moved, projectedHandle: moved },
                });
                locked();
                await new Promise((r) => setTimeout(r, 1_500));
            }, { timeout: 20_000 });

            await lockHeld;
            const suspension = suspendAccount({ userId: ctx.userId, actor: ACTOR, reason: 'измама' });
            await Promise.all([publish, suspension]);

            expect(await prisma.publicFarmProfile.findUnique({ where: { handle: moved } })).toBeNull();
            expect(await readPublicFarmProfile(moved)).toBeNull();
            const brand = await prisma.farmBrand.findUniqueOrThrow({ where: { tenantId: ctx.tenantId } });
            expect(brand).toMatchObject({ published: false, projectedHandle: null });
        }, 60_000);
    });
});
