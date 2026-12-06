/**
 * Inflate a ZIP entry under a cap, COUNTING the bytes as they arrive.
 *
 * ## Why this is a module and not a helper in one file
 *
 * A cap that trusts the size a ZIP DECLARES is defeated by an archive that
 * lies, which is the zip-bomb shape: the central directory states 1 KB, the
 * entry inflates to gigabytes, and jszip notices the mismatch only at the END
 * of the inflate — with every byte already in memory. So the declared size is
 * worth checking because it is free, and it is never the whole check.
 *
 * It started private to `src/lib/spatial/parse.ts` for #3317's shapefile cap
 * and moved here for #3389, because the evidence-import job needs the same
 * thing and a second hand-rolled copy of a counted inflate is how one of them
 * stops counting. It is not a spatial concern; it is a property of reading
 * somebody else's archive.
 *
 * ## What the callers do NOT share
 *
 * The refusal. A KMZ's unpacked KML is over the KML UPLOAD cap, a shapefile
 * archive is over its own unpacked cap, and an evidence archive is over the
 * import's total — three different sentences for the person who uploaded it.
 * So `onOver` builds the error and this module has no opinion about it.
 */
import type JSZip from 'jszip';

/**
 * The uncompressed size the central directory CLAIMS for an entry, or null.
 *
 * jszip keeps it on an internal field and does not type it. Read it rather
 * than `async()`-ing the entry to find out: it costs nothing, and refusing an
 * honest bomb on its own declaration means never inflating it at all.
 *
 * Never trust it alone — see the module docblock.
 */
export function declaredUncompressedSize(entry: JSZip.JSZipObject): number | null {
    const declared = (entry as unknown as { _data?: { uncompressedSize?: unknown } })._data
        ?.uncompressedSize;
    return typeof declared === 'number' ? declared : null;
}

/**
 * Inflate one entry, abandoning the stream the moment it passes `cap`.
 *
 * `keep: false` discards every chunk and returns only the count — what a
 * pre-pass needs when it has to know the real unpacked size before handing the
 * archive to a library that offers no hook of its own (#3317). Retaining the
 * bytes as well would double the peak, which at the cadastre cap is 512 MB
 * twice.
 *
 * `cap` is the budget for THIS entry. A caller bounding a whole archive passes
 * what the archive has left, so many medium entries reach the bound exactly as
 * one huge entry does — a per-entry cap admits an archive of a thousand
 * entries each just under it.
 */
export function inflateWithinCap(
    entry: JSZip.JSZipObject,
    cap: number,
    onOver: (bytes: number) => Error,
    keep: boolean,
): Promise<{ bytes: Buffer | null; total: number }> {
    const declared = declaredUncompressedSize(entry);
    if (declared !== null && declared > cap) {
        return Promise.reject(onOver(declared));
    }
    return new Promise<{ bytes: Buffer | null; total: number }>((resolve, reject) => {
        const chunks: Buffer[] = [];
        let total = 0;
        let settled = false;
        const stream = entry.nodeStream('nodebuffer');
        stream.on('data', (chunk: Buffer) => {
            if (settled) return;
            total += chunk.length;
            if (total > cap) {
                // Pausing stops the inflate: the stream stops reading, so
                // jszip's worker pauses once its buffer is full. This is the
                // whole point — the bytes past the cap are never allocated.
                settled = true;
                stream.pause();
                reject(onOver(total));
                return;
            }
            if (keep) chunks.push(chunk);
        });
        stream.on('error', (err: unknown) => {
            if (settled) return;
            settled = true;
            reject(err);
        });
        stream.on('end', () => {
            if (settled) return;
            settled = true;
            resolve({ bytes: keep ? Buffer.concat(chunks, total) : null, total });
        });
    });
}
