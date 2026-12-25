/**
 * A photo or a PDF somebody attached, made ready for the AI to look at (#3898).
 *
 * Judged by its bytes and not by what the caller says it is, scanned before
 * anything opens it, and without what it says about where and by whom it was
 * made. Held in memory by the caller and stored by nobody.
 */
import { FILE_KIND_IMAGES, FILE_KIND_MEDIA, type FileKindMedia } from '@/app-layer/ai/file-kind-reader';
import { codedBadRequest } from '@/lib/errors/types';
import { pdfPageCount } from '@/lib/files/pdf-page-count';
import { stripPdfMetadata } from '@/lib/files/strip-pdf-metadata';
import { stripImageMetadata } from '@/lib/images/strip-metadata';
import { sniffMimeType } from '@/lib/storage/mime-sniff';
import { scanOrRefuse } from '@/lib/upload/ingest';

export const ATTACHED_FILE_MAX_BYTES = 10 * 1024 * 1024;

const MEDIA: ReadonlySet<string> = new Set(FILE_KIND_MEDIA);
const IMAGES: ReadonlySet<string> = new Set(FILE_KIND_IMAGES);

export const isPhoto = (mimeType: FileKindMedia): boolean => IMAGES.has(mimeType);

/** What it is, by its bytes. Refuses what the AI cannot be shown. */
export function mediaOfAttachedFile(bytes: Buffer): FileKindMedia {
    if (bytes.byteLength === 0) throw codedBadRequest('FILE_EMPTY', 'That file is empty.');
    if (bytes.byteLength > ATTACHED_FILE_MAX_BYTES) {
        throw codedBadRequest('FILE_TOO_LARGE', 'That file is too large.', { maxBytes: String(ATTACHED_FILE_MAX_BYTES) });
    }
    const sniffed = sniffMimeType(bytes);
    if (!sniffed || !MEDIA.has(sniffed)) {
        throw codedBadRequest('FILE_TYPE_NOT_ALLOWED', 'That is neither a photo nor a PDF.');
    }
    return sniffed as FileKindMedia;
}

/**
 * The bytes to show, and how many pages they are. Null for a PDF of more than
 * `maxPages`, or whose pages cannot be counted: what it would cost is not known.
 */
export async function readyForReading(
    bytes: Buffer,
    mimeType: FileKindMedia,
    options: { readonly component: string; readonly subjectId: string; readonly maxPages: number; readonly maxDimension: number },
): Promise<{ readonly bytes: Buffer; readonly pages: number } | null> {
    const { component, subjectId, maxPages, maxDimension } = options;
    // Before anything here opens it: counting pages and dropping the metadata
    // both parse the caller's bytes.
    await scanOrRefuse(bytes, { component, subjectId, exposure: 'private' });
    if (isPhoto(mimeType)) {
        const photo = await stripImageMetadata(bytes, mimeType, { component, maxDimension, refuseMultiPage: true });
        return { bytes: photo.bytes, pages: 1 };
    }
    const pages = await pdfPageCount(bytes);
    if (pages === null || pages > maxPages) return null;
    return { bytes: (await stripPdfMetadata(bytes, mimeType, { component })).bytes, pages };
}
