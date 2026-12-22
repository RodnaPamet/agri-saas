/**
 * The farm's own logo (owner 2026-12-20, #3634): the picture in the phone's
 * gold «Дом» button, shown to every member of the farm. Until one is uploaded
 * the phone draws the Agrent icon.
 *
 * NOT the public-profile logo (`FarmBrand.logoMediaHash`). That one belongs to
 * the published public page, sits behind `social.public-profile` and is read
 * by admins only; this one is private to the farm and read by all of it.
 *
 * Built as the account avatar is (`@/lib/account/avatar`): JPEG or WebP in,
 * checked on the magic number, AV-scanned, then decoded, turned upright,
 * squared and re-encoded to WebP on the server, so no EXIF or GPS from a
 * phone photo is kept. One object per farm at a fixed key; the storage
 * object's presence IS the setting, so there is no column to keep in step.
 */
import type { Readable } from 'node:stream';

import sharp from 'sharp';

import { codedBadRequest } from '@/lib/errors/types';
import { withHeavyDecodeSlot } from '@/lib/isolation/decode-slots';
import { logger } from '@/lib/observability/logger';
import { getStorageProvider } from '@/lib/storage';
import { sniffMimeType } from '@/lib/storage/mime-sniff';
import { scanOrRefuse } from '@/lib/upload/ingest';

/** What a caller may upload, before re-encoding: a phone photo with room. */
export const FARM_LOGO_UPLOAD_MAX_BYTES = 4 * 1024 * 1024;

/** The stored result's ceiling; a 512² WebP logo is tens of KB. */
export const FARM_LOGO_MAX_BYTES = 1024 * 1024;

/** The stored square: sharp at the ring's size on a 3× screen. */
export const FARM_LOGO_PX = 512;

const FARM_LOGO_WEBP_QUALITY = 88;
const FARM_LOGO_MAX_INPUT_PIXELS = 50 * 1000 * 1000;

/** JPEG and WebP, as the avatar (owner ruling 2026-10-16: no HEIC). */
const ACCEPTED_UPLOAD_TYPES = new Set(['image/webp', 'image/jpeg']);

export function farmLogoStorageKey(tenantId: string): string {
    return `farm-logos/${tenantId}.webp`;
}

/** Where a farm's logo is served; a 404 there means "draw the Agrent icon". */
export function farmLogoServeUrl(tenantSlug: string): string {
    return `/api/t/${tenantSlug}/farm-logo`;
}

/** The accepted type these BYTES are, or null — never the declared type. */
export function acceptedFarmLogoUpload(buf: Buffer): string | null {
    const sniffed = sniffMimeType(buf);
    return sniffed !== null && ACCEPTED_UPLOAD_TYPES.has(sniffed) ? sniffed : null;
}

/** Decode, turn upright, square, strip and re-encode — on every upload. */
function reencodeToWebp(buf: Buffer): Promise<Buffer> {
    // The slot is outside the `catch` below, so "the server is busy" cannot
    // come back as "that image could not be read".
    return withHeavyDecodeSlot(() => decodeToWebp(buf));
}

async function decodeToWebp(buf: Buffer): Promise<Buffer> {
    try {
        return await sharp(buf, { limitInputPixels: FARM_LOGO_MAX_INPUT_PIXELS })
            .rotate()
            .resize(FARM_LOGO_PX, FARM_LOGO_PX, { fit: 'cover', position: 'centre' })
            .toColourspace('srgb')
            .webp({ quality: FARM_LOGO_WEBP_QUALITY })
            .toBuffer();
    } catch (err) {
        logger.warn('farm-logo.decode_failed', {
            component: 'farm-logo',
            bytes: buf.length,
            error: err instanceof Error ? err.message.slice(0, 200) : 'unknown',
        });
        throw codedBadRequest('FARM_LOGO_UNREADABLE', 'That image could not be read. Try a different one.');
    }
}

/** Store the farm's logo, replacing any before it. The route checks the role. */
export async function uploadFarmLogo(
    tenantId: string,
    tenantSlug: string,
    buf: Buffer,
): Promise<{ logoUrl: string }> {
    if (buf.length === 0) {
        throw codedBadRequest('FARM_LOGO_EMPTY', 'The logo upload was empty.');
    }
    if (buf.length > FARM_LOGO_UPLOAD_MAX_BYTES) {
        throw codedBadRequest('FARM_LOGO_TOO_LARGE', 'That image is too large — pick a smaller one.');
    }
    if (acceptedFarmLogoUpload(buf) === null) {
        throw codedBadRequest('FARM_LOGO_FORMAT_NOT_ALLOWED', 'The logo must be a JPEG or WebP image.');
    }

    const scanStatus = await scanOrRefuse(buf, {
        component: 'farm-logo',
        subjectId: tenantId,
        exposure: 'private',
    });

    const stored = await reencodeToWebp(buf);
    if (stored.length > FARM_LOGO_MAX_BYTES) {
        logger.warn('farm-logo.reencode_too_large', { component: 'farm-logo', tenantId, bytes: stored.length });
        throw codedBadRequest('FARM_LOGO_TOO_LARGE', 'That image is too large — pick a smaller one.');
    }

    await getStorageProvider().write(farmLogoStorageKey(tenantId), stored, {
        mimeType: 'image/webp',
        maxSizeBytes: FARM_LOGO_MAX_BYTES,
    });
    logger.info('farm-logo.stored', {
        component: 'farm-logo',
        tenantId,
        uploadedBytes: buf.length,
        bytes: stored.length,
        scanStatus,
    });
    return { logoUrl: farmLogoServeUrl(tenantSlug) };
}

/** Remove the farm's logo; idempotent. The phone goes back to the Agrent icon. */
export async function removeFarmLogo(tenantId: string): Promise<void> {
    await getStorageProvider()
        .delete(farmLogoStorageKey(tenantId))
        .catch(() => undefined);
}

/**
 * The stored logo and a validator for it, or null when the farm has none.
 * The ETag is size-mtime from the `head` that answers "is there one", as the
 * avatar's (#1953): a replaced logo shows on the next request.
 */
export async function getFarmLogoObject(
    tenantId: string,
): Promise<{ stream: Readable; etag: string } | null> {
    const provider = getStorageProvider();
    const key = farmLogoStorageKey(tenantId);
    let head;
    try {
        head = await provider.head(key);
    } catch {
        return null;
    }
    const etag = `"${head.sizeBytes.toString(16)}-${(head.lastModified?.getTime() ?? 0).toString(16)}"`;
    return { stream: provider.readStream(key), etag };
}
