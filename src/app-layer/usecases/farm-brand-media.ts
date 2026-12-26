/**
 * Images a farm may publish on its profile — P6.3 (#1812).
 *
 * Two things live here: the upload, and the check that decides which hashes
 * `updateFarmBrand` is allowed to put on `FarmBrand`.
 *
 * ## The check is what makes the public route safe
 *
 * `/api/public/media/{hash}` serves any hash a published `PublicFarmProfile`
 * references, and its safety argument is that the file belongs to whichever
 * tenant published it. The read path cannot establish that — by the time a
 * hash is in a projection, who owned the bytes has been decided. So it is
 * established HERE, and `public-farm-media.ts` records the dependency in
 * terms.
 *
 * Two conditions, and the second is the one that is easy to miss.
 *
 * **The tenant must own the file.** Enforced by RLS rather than by comparing
 * ids: the lookup runs inside `runInTenantContext`, so a `FileRecord` from
 * another tenant is not visible and the hash comes back unmatched. That is
 * the stronger form — an explicit `tenantId === ctx.tenantId` could be
 * removed by someone refactoring, where removing the tenant context breaks
 * every query in the function.
 *
 * **The file must be in the `farm-media` domain.** Ownership alone is not
 * enough, and this is the part worth stating: every `FileRecord` a tenant owns
 * has a hash. Without the domain condition a farm could publish the hash of an
 * evidence photo of something private, or of a supplier invoice PDF, and the
 * public route would serve it on an indexable page with that file's own
 * `Content-Type`. The domain makes "uploaded in order to be published" a
 * property of the row instead of a promise about which screen was used.
 *
 * ## The cap is here, not in the schema
 *
 * A `max()` on the array would reject the request with a validation error
 * naming an index, which tells an owner nothing they can act on. A coded
 * refusal naming the limit does.
 */
import type { Readable } from 'node:stream';

import type { RequestContext } from '../types';
import { lockTenantStorage, recordingStoredObjects } from '@/lib/upload/storage-quota';
import { FileRepository } from '../repositories/FileRepository';
import { ingestUploadedFile } from '@/lib/upload/ingest';
import { runInTenantContext, type PrismaTx } from '@/lib/db-context';
import { assertTenantKey, buildTenantObjectKey, getStorageProvider } from '@/lib/storage';
import { isDownloadAllowed, servableScanStatuses } from '@/lib/storage/av-scan';
import { stripImageMetadata } from '@/lib/images/strip-metadata';
import { codedBadRequest } from '@/lib/errors/types';
import { logEvent } from '../events/audit';
import { assertCanAdmin } from '../policies/common';
import { logger } from '@/lib/observability/logger';
import { FARM_MEDIA_DOMAIN, FARM_MEDIA_TYPES } from '@/lib/public-profile/farm-media';

// Re-exported: defined beside the public egress's allowlist so the two cannot
// disagree about which uploads are publishable.
export { FARM_MEDIA_DOMAIN };

/**
 * How many gallery photographs a farm may publish.
 *
 * The owner's scope is "logo plus a few photos" (2026-10-16). Six is a few —
 * enough for a field, a barn, a crop and a machine, and few enough that the
 * public page stays a page rather than an album. The logo is separate and
 * does not count against it.
 */
export const FARM_BRAND_MAX_PHOTOS = 6;

/**
 * Longest edge of a stored profile image, in pixels.
 *
 * Derived from the page rather than chosen round: `/f/{handle}` renders inside
 * `max-w-2xl`, which is 672 CSS pixels, so 1600 covers that at better than 2x
 * device pixel ratio with room for a wider layout later.
 *
 * It matters more here than it looks. `lighthouserc.json` carries an LCP gate
 * for `/f/.*`, and that entry's own measurement notes the current LCP element
 * is the ABOUT PARAGRAPH — text. Put a photograph on the page and the image
 * becomes the LCP element; at 4000px off a phone camera it would be the worst
 * possible one. The pipeline strips metadata but does not resize on its own
 * (deliberately — an evidence photo is a record), so this surface asks.
 */
export const FARM_MEDIA_MAX_DIMENSION = 1600;

/**
 * Longest edge of the THUMBNAIL the public grid renders — #2062.
 *
 * Derived from the cell, and from a measurement rather than a round number.
 * `/f/{handle}` lays the gallery out `grid-cols-2 sm:grid-cols-3` inside
 * `max-w-2xl` (672 CSS px), so a cell is about 213 px at the widest and about
 * 160 px on a narrow phone. 440 px covers that at better than 2x everywhere.
 *
 * Why not larger, in the numbers that decided it. Measured on the seeded
 * fixture, each stored at JPEG q80:
 *
 *     1600 px   432 KB each   six = 2601 KB   ← what blew the budget
 *      800 px    56 KB each   six =  334 KB
 *      640 px    29 KB each   six =  172 KB
 *      440 px    13 KB each   six =   76 KB   ← this
 *
 * The headroom is tighter than the 2200 ms LCP budget suggests, which is why
 * the smallest workable size wins: FCP on that page is already 1739 ms, and
 * LCP cannot precede it, so everything in the first viewport has roughly
 * 460 ms to arrive — about 92 KB at the throttled rate Lighthouse applies.
 * 76 KB fits; 172 KB does not.
 */
export const FARM_MEDIA_THUMB_DIMENSION = 440;

/** Upload one image for later publication, and return its content hash. */
export async function uploadFarmBrandMedia(
    ctx: RequestContext,
    file: File,
): Promise<{ hash: string; mimeType: string; sizeBytes: number; fileRecordId: string }> {
    assertCanAdmin(ctx);

    // Validate → key → buffer → sniff → SCAN → STRIP → write, once, in
    // `@/lib/upload/ingest`. The strip is why this goes through the shared
    // pipeline rather than writing bytes here: EXIF/GPS removal (#1812) is
    // wired into that choke point, and a second upload path would be a second
    // place to forget it.
    const ingested = await ingestUploadedFile(ctx.tenantId, file, {
        domain: FARM_MEDIA_DOMAIN,
        fallbackName: 'photo',
        component: 'farm-brand-media',
        // Fitted inside 1600px on the longest edge, aspect ratio preserved and
        // nothing cropped. See FARM_MEDIA_MAX_DIMENSION for why this surface
        // opts in where the record-keeping surfaces do not.
        maxImageDimension: FARM_MEDIA_MAX_DIMENSION,
        // Public bytes: an animated WebP would be stored with its EXIF/GPS
        // intact and at full size (the strip passes multi-page images
        // through), and an upload the download gate would refuse would answer
        // 201 and then show as broken. Both refused up front — #3802.
        refuseMultiPage: true,
        refuseUnscanned: true,
        // Narrowing the shared allowlist, which `IngestOptions` permits; it
        // may not be widened. Only the formats the strip pipeline re-encodes
        // can be published, so a PDF cannot enter this domain at all — the
        // domain check downstream then has nothing to let through by mistake.
        extraCheck: ({ mimeType }) =>
            FARM_MEDIA_TYPES.includes(mimeType)
                ? null
                : {
                      // Its own line in the variant table, so the Bulgarian is
                      // as specific as the English rather than generic (#2059).
                      reason: 'profile_image',
                      message: 'A profile image must be a JPEG, PNG or WebP photograph.',
                  },
    });

    const thumbKey = buildTenantObjectKey(
        ctx.tenantId,
        FARM_MEDIA_DOMAIN,
        `thumb-${ingested.originalName}`,
    );

    // ── the display-sized derivative — #2062 ──
    //
    // Derived from `ingested.buffer`, the bytes the CALLER sent, rather
    // than from the stored 1600px result. Both are legitimate; this one is
    // chosen because re-encoding an already-lossy JPEG compounds the
    // artefacts, and the caller's original is the best source available.
    //
    // No second AV scan, and that is a deliberate call rather than an
    // omission: these exact bytes were scanned on arrival by the ingest,
    // and what is written here is OUR re-encode of them, not anything the
    // caller supplied. Scanning a buffer sharp just produced would be
    // scanning our own output.
    //
    // It goes through `stripImageMetadata` like the original, so the
    // thumbnail carries the same EXIF/GPS guarantee. A derivative that
    // skipped the strip would be the leak the original avoided, published
    // on the more visible of the two surfaces.
    //
    // Made BEFORE the transaction: it decodes an image and writes to storage,
    // and neither belongs inside an open one, which holds a pool connection
    // and the farm's storage lock while it waits for a decode slot.
    return recordingStoredObjects(ctx.tenantId, [ingested.pathKey, thumbKey], async () => {
        const { bytes: thumbBytes } = await stripImageMetadata(
            ingested.buffer,
            ingested.mimeType,
            { component: 'farm-brand-media', maxDimension: FARM_MEDIA_THUMB_DIMENSION, refuseMultiPage: true },
        );
        const thumbWrite = await getStorageProvider().write(thumbKey, thumbBytes, {
            mimeType: ingested.mimeType,
        });

        return runInTenantContext(ctx, async (db) => {
            const fileRecord = await FileRepository.createPending(db, ctx, {
                pathKey: ingested.pathKey,
                originalName: ingested.originalName,
                mimeType: ingested.mimeType,
                sizeBytes: ingested.sizeBytes,
                sha256: ingested.sha256,
                storageProvider: ingested.storageProvider,
                bucket: ingested.bucket,
                domain: ingested.domain,
            });
            await FileRepository.markStored(db, ctx, fileRecord.id, ingested.scanStatus);

            await logEvent(db, ctx, {
                action: 'CREATE',
                entityType: 'FileRecord',
                entityId: fileRecord.id,
                details: 'Uploaded a profile image',
                detailsJson: { category: 'entity_lifecycle', entityName: 'FarmBrandMedia', operation: 'created' },
            });

            logger.info('farm-brand-media.stored', {
                component: 'farm-brand-media',
                tenantId: ctx.tenantId,
                // BOTH sizes: the strip re-encodes, so a stored size alone cannot
                // answer "was this a 3 MB phone photo or an already-small image".
                uploadedBytes: file.size,
                bytes: ingested.sizeBytes,
                scanStatus: ingested.scanStatus,
            });

            const thumbRecord = await FileRepository.createPending(db, ctx, {
                pathKey: thumbKey,
                originalName: ingested.originalName,
                mimeType: ingested.mimeType,
                sizeBytes: thumbWrite.sizeBytes,
                sha256: thumbWrite.sha256,
                storageProvider: ingested.storageProvider,
                bucket: ingested.bucket,
                domain: FARM_MEDIA_DOMAIN,
            });
            // The pairing, and the only thing that records it. Set AFTER the row
            // exists because `createPending` does not take it — a narrower change
            // than widening that shared repository method for one caller.
            await db.fileRecord.update({
                where: { id: thumbRecord.id },
                data: { derivedFromSha256: ingested.sha256 },
            });
            await FileRepository.markStored(db, ctx, thumbRecord.id, ingested.scanStatus);

            logger.info('farm-brand-media.stored', {
                component: 'farm-brand-media',
                tenantId: ctx.tenantId,
                // BOTH sizes: the strip re-encodes, so a stored size alone cannot
                // answer "was this a 3 MB phone photo or an already-small image".
                uploadedBytes: file.size,
                bytes: ingested.sizeBytes,
                thumbBytes: thumbWrite.sizeBytes,
                scanStatus: ingested.scanStatus,
            });

            // The ORIGINAL's hash. That is what `FarmBrand.photoMediaHashes`
            // holds and what the editor echoes back on save — the thumbnail is an
            // implementation detail of how the public page renders, and a client
            // that knew both would have to decide between them.
            return {
                hash: ingested.sha256,
                mimeType: ingested.mimeType,
                sizeBytes: ingested.sizeBytes,
                fileRecordId: fileRecord.id,
            };
        });
    });
}

/**
 * Map each original hash to its thumbnail, for the projection writer — #2062.
 *
 * Call INSIDE the tenant context: the lookup is RLS-scoped, so it can only
 * ever pair a tenant's own rows. A hash is not unique across tenants (two
 * farms may upload the same image), so an unscoped read could hand one farm's
 * projection another farm's thumbnail — which would then be publicly servable
 * under the first farm's handle.
 *
 * Returns a `Map`, not a resolved array, so the caller decides what to do with
 * a missing entry. `projectFarmBrand` falls back to the original.
 *
 * ## Who checked that the THUMBNAIL may be published
 *
 * Worth answering, because `assertPublishableMediaHashes` only ever sees the
 * ORIGINALS the editor sends, and what reaches the projection is a hash it
 * never examined.
 *
 * This query is the check. Its `where` carries the same four conditions that
 * function enforces — the tenant (by RLS), `domain: farm-media`,
 * `status: STORED`, `deletedAt: null` — so a row it returns would have passed
 * that function had it been asked. The verification is structural rather than
 * repeated, which is the right shape here: two copies of the same four
 * conditions would be two places to forget the fifth.
 *
 * The scan verdict rides along too. A thumbnail is marked with its original's
 * `scanStatus`, so `isDownloadAllowed` refuses a derivative of an infected
 * upload exactly as it refuses the upload — and `status: STORED` here means a
 * thumbnail whose write never completed cannot reach a public page.
 */
export async function thumbnailsForOriginals(
    db: PrismaTx,
    originals: readonly string[],
    /**
     * The farm whose thumbnails these are. EXPLICIT as well as RLS-scoped,
     * because the moderation restore path reprojects on the PRIVILEGED client
     * (`reprojectFarmBrandOnTx`), where RLS is bypassed and an unscoped lookup
     * could pair this farm's projection with another farm's thumbnail — the
     * #2062 hazard the RLS scoping exists to prevent.
     */
    tenantId: string,
): Promise<Map<string, string>> {
    if (originals.length === 0) return new Map();

    const rows = await db.fileRecord.findMany({
        where: {
            tenantId,
            derivedFromSha256: { in: [...new Set(originals)] },
            domain: FARM_MEDIA_DOMAIN,
            deletedAt: null,
            status: 'STORED',
        },
        select: { sha256: true, derivedFromSha256: true, createdAt: true },
        // Oldest first, so the FIRST thumbnail derived from an original wins
        // when several exist. Several can: a re-upload of the same bytes is
        // the same original hash, and nothing deduplicates the derivative.
        // Picking deterministically matters because the alternative is a
        // projection whose contents change between refreshes with no edit.
        orderBy: { createdAt: 'asc' },
    });

    const out = new Map<string, string>();
    for (const r of rows) {
        if (r.derivedFromSha256 && !out.has(r.derivedFromSha256)) {
            out.set(r.derivedFromSha256, r.sha256);
        }
    }
    return out;
}

/**
 * Refuse any hash this tenant may not publish. Call INSIDE the tenant context.
 *
 * `db` is passed rather than taken from `ctx` so this runs in the caller's
 * transaction: the check and the write that depends on it must not be two
 * separate reads with a gap between them.
 *
 * It takes the farm's storage lock first, held until the caller commits, so
 * `farm-media-retention` cannot delete an image between this check and the
 * save that uses it (#3806). The image's 30 days also start over here: one put
 * back for a few hours between two nightly runs would otherwise keep its old
 * date and go early.
 */
export async function assertPublishableMediaHashes(
    db: PrismaTx,
    tenantId: string,
    hashes: readonly string[],
): Promise<void> {
    if (hashes.length === 0) return;

    // De-duplicated for the query, but the caller's array keeps its order and
    // its duplicates — the cap and the ordering are its business, not this
    // function's.
    const unique = [...new Set(hashes)];

    await lockTenantStorage(db, tenantId);
    // Raw, because it is the job's own bookkeeping and not an edit to audit.
    await db.$executeRaw`
        UPDATE "FileRecord" SET "unusedSince" = NULL
         WHERE "tenantId" = ${tenantId} AND "domain" = ${FARM_MEDIA_DOMAIN} AND "status" = 'STORED'
           AND "unusedSince" IS NOT NULL
           AND ("sha256" = ANY(${unique}) OR "derivedFromSha256" = ANY(${unique}))`;

    const found = await db.fileRecord.findMany({
        where: {
            sha256: { in: unique },
            // RLS scopes this to the caller's tenant. There is deliberately no
            // `tenantId` term: see the docblock.
            domain: FARM_MEDIA_DOMAIN,
            deletedAt: null,
            status: 'STORED',
        },
        select: { sha256: true },
    });

    const publishable = new Set(found.map((f) => f.sha256));
    const refused = unique.filter((h) => !publishable.has(h));

    if (refused.length > 0) {
        // ONE code for every reason a hash is refused — not this tenant's, not
        // in the media domain, soft-deleted, never finished storing. The owner
        // can act on all of them the same way (re-upload the image), and
        // distinguishing them would tell a caller whether a hash exists
        // somewhere else in the system.
        throw codedBadRequest(
            'FARM_MEDIA_NOT_PUBLISHABLE',
            'One of those images is no longer available. Upload it again.',
        );
    }
}

/** The bytes of one of THIS farm's public-profile uploads, for its owner. */
export interface OwnFarmBrandMedia {
    stream: Readable;
    mimeType: string;
    sizeBytes: number;
    hash: string;
}

const MEDIA_HASH = /^[0-9a-f]{64}$/;

/**
 * Serve an image this farm uploaded for its public page, to the farm's own
 * admins — the editor's preview (OD53).
 *
 * `/api/public/media/{hash}` serves a hash only while a PUBLISHED projection
 * references it, which is right for strangers and useless to an owner: a photo
 * just uploaded, a page not yet published, and a page whose images are held
 * back under an older consent all have images the owner must be able to see
 * before they become public.
 *
 * Authorised by OWNERSHIP rather than publication: the read runs under the
 * tenant's RLS context and also names `tenantId`, `domain: farm-media` and
 * `STORED`, so a hash another farm uploaded answers exactly as a made-up one
 * does. The scan gate and the raster allowlist are the public route's.
 *
 * `null` for every negative case, which the route turns into one 404.
 */
export async function readOwnFarmBrandMedia(
    ctx: RequestContext,
    hash: string,
): Promise<OwnFarmBrandMedia | null> {
    assertCanAdmin(ctx);
    if (!MEDIA_HASH.test(hash)) return null;

    const file = await runInTenantContext(ctx, (db) =>
        db.fileRecord.findFirst({
            where: {
                tenantId: ctx.tenantId,
                sha256: hash,
                domain: FARM_MEDIA_DOMAIN,
                deletedAt: null,
                status: 'STORED',
                // Among SERVABLE rows only: the same bytes uploaded twice are
                // two rows, and finding the older unservable one first would
                // refuse what a later upload made servable (#3802).
                scanStatus: { in: servableScanStatuses() },
            },
            select: { pathKey: true, mimeType: true, sizeBytes: true, scanStatus: true },
        }),
    );
    if (!file) return null;
    if (!isDownloadAllowed(file.scanStatus)) return null;
    if (!FARM_MEDIA_TYPES.includes(file.mimeType)) return null;
    // The resolved key must be under this tenant's prefix — the same check
    // every other byte-serving path makes, so a record whose `pathKey` points
    // elsewhere cannot be streamed through this route.
    assertTenantKey(file.pathKey, ctx.tenantId);

    return {
        stream: getStorageProvider().readStream(file.pathKey),
        mimeType: file.mimeType,
        sizeBytes: file.sizeBytes,
        hash,
    };
}
