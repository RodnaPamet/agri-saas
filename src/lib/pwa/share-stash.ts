/**
 * The page half of the Web Share Target (P11.5, #1202).
 *
 * `public/sw.js` answers the manifest's `share_target` POST on the device:
 * it puts what was shared in its own Cache Storage bucket and 303s to
 * `/share`. This module reads that stash back, the photo as a `File`, so the
 * landing page can hand it to an EXISTING upload route — which is where the bytes reach a
 * scanner. Nothing here uploads.
 *
 * The names below are MIRRORED in `public/sw.js`, which cannot import from
 * `src/`. `tests/unit/pwa/share-target-sw.test.ts` runs the real worker and
 * asserts it writes where this module reads, so the two cannot drift silently.
 */

/** The bucket SUFFIX. The worker prefixes its own `CACHE_VERSION`. */
export const SHARE_CACHE_SUFFIX = 'share';
export const SHARE_TARGET_PATH = '/share-target';
export const SHARE_LANDING_PATH = '/share';
export const SHARE_STASH_KEY = '/__share-stash/photo';
export const SHARE_FILE_FIELD = 'photo';
export const SHARED_AT_HEADER = 'x-agrent-shared-at';
export const FILE_NAME_HEADER = 'x-agrent-file-name';
/** Title, text and url as encoded JSON. A worker older than #3685 writes none. */
export const SHARE_TEXT_HEADER = 'x-agrent-share-text';

/**
 * How long a stashed share stays usable. Long enough to sign in (and to have
 * forgotten the password once); short enough that opening `/share` tomorrow
 * does not resurrect a photo the person has moved on from. Also the age past
 * which the retention sweep deletes an unfinished share.
 */
export const SHARE_STASH_MAX_AGE_MS = 60 * 60 * 1000;

export interface Shared {
    /** Null when only text or a link was shared. */
    readonly file: File | null;
    /** What was shared in words, or ''. */
    readonly text: string;
    readonly sharedAt: number;
}

/**
 * One text out of the three a share can carry. Apps disagree about which holds
 * what: a browser sends the page's address in `text` and its name in `title`,
 * another repeats the address in both. So nothing is written twice.
 */
export function composeSharedText(parts: { title?: unknown; text?: unknown; url?: unknown }): string {
    const lines: string[] = [];
    for (const part of [parts.text, parts.title, parts.url]) {
        const line = typeof part === 'string' ? part.trim() : '';
        if (!line) continue;
        // An address counts as written only whole: /1 is not inside /12.
        const written = part === parts.url
            ? lines.some((l) => l.split(/\s+/).includes(line))
            : lines.some((l) => l.includes(line));
        if (written) continue;
        // The title leads; the address closes.
        if (part === parts.title) lines.unshift(line);
        else lines.push(line);
    }
    return lines.join('\n');
}

function sharedText(res: Response): string {
    try {
        const parts: unknown = JSON.parse(decodeURIComponent(res.headers.get(SHARE_TEXT_HEADER) ?? ''));
        return parts && typeof parts === 'object' ? composeSharedText(parts) : '';
    } catch {
        return ''; // an older worker, or a text that is not worth losing the photo for
    }
}

async function shareBuckets(): Promise<string[]> {
    if (typeof caches === 'undefined') return [];
    try {
        return (await caches.keys()).filter((n) => n.endsWith(`-${SHARE_CACHE_SUFFIX}`));
    } catch {
        return [];
    }
}

/** The age of a stashed response, or `null` when it carries no stamp. */
export function stashAge(res: Response, now: number): number | null {
    const raw = res.headers.get(SHARED_AT_HEADER);
    const at = raw ? Number(raw) : NaN;
    return Number.isFinite(at) ? now - at : null;
}

/**
 * What is waiting for this page, or `null`. A stash older than
 * `SHARE_STASH_MAX_AGE_MS` (or with no stamp) is deleted rather than offered.
 * Never throws.
 */
export async function readShared(now: number = Date.now()): Promise<Shared | null> {
    for (const name of await shareBuckets()) {
        try {
            const cache = await caches.open(name);
            const res = await cache.match(SHARE_STASH_KEY);
            if (!res) continue;
            const age = stashAge(res, now);
            if (age === null || age > SHARE_STASH_MAX_AGE_MS) {
                await cache.delete(SHARE_STASH_KEY);
                continue;
            }
            const blob = await res.blob();
            const rawName = res.headers.get(FILE_NAME_HEADER);
            let fileName = 'photo';
            try {
                if (rawName) fileName = decodeURIComponent(rawName);
            } catch {
                /* a malformed name is not a reason to lose the photo */
            }
            const text = sharedText(res);
            if (blob.size === 0 && !text) continue;
            return {
                file:
                    blob.size > 0
                        ? new File([blob], fileName, { type: blob.type || res.headers.get('content-type') || '' })
                        : null,
                text,
                sharedAt: now - age,
            };
        } catch {
            /* an unreadable bucket is the same as an empty one */
        }
    }
    return null;
}

/**
 * Forget the stash — once the share has been handed on, or the person chose
 * not to. Never throws.
 */
export async function discardShared(): Promise<void> {
    for (const name of await shareBuckets()) {
        try {
            await caches.delete(name);
        } catch {
            /* nothing to do */
        }
    }
}
