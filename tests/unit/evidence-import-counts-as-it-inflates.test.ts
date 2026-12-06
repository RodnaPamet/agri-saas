/**
 * The evidence archive's 500 MB total is a REAL bound, not a declared one
 * (#3389).
 *
 * ## The regression this exists for
 *
 * `extractEvidenceArchive` bounded a ZIP four ways and three of the four read
 * the central directory's DECLARED sizes: the entry count, the declared total
 * against `MAX_UNCOMPRESSED_BYTES`, and the per-entry ratio. A declared size
 * is the archive's own claim, so an archive stating a small size per entry
 * passed all three — the total looked tiny and the ratio looked like 1:1 — and
 * then reached `async('nodebuffer')`, which inflates the whole entry into
 * memory. The check immediately after it calls itself defence-in-depth
 * against a lying directory and ran with every byte already there.
 *
 * The file's own docblock named decompress-first-count-after as "the classic
 * ZIP-bomb mistake", two paragraphs above the line that made it.
 *
 * ## Why these are unit tests and not integration ones
 *
 * The property is about MEMORY, and the observable is which error comes back
 * and how far the inflate got. `inflateWithinCap` is where that is decidable:
 * the integration suite proves the extraction end to end against a real
 * database, and would need a genuinely enormous fixture to say anything about
 * a bound — a 500 MB archive in CI to prove a 500 MB cap.
 *
 * So the cap is exercised directly, at a small cap, which is the same
 * arithmetic. `tests/unit/spatial/shapefile-unpacked-cap.test.ts` takes the
 * same approach for the same reason.
 */
import JSZip from 'jszip';

import {
    declaredUncompressedSize,
    inflateWithinCap,
} from '@/lib/zip/inflate-within-cap';
import { withDeclaredSize } from '../helpers/zip-declared-size';

const CAP = 64 * 1024;

/** An entry that genuinely inflates to `bytes`, zero-filled so it deflates small. */
async function archiveWith(bytes: number, name = 'report.pdf'): Promise<Buffer> {
    const zip = new JSZip();
    zip.file(name, Buffer.alloc(bytes, 0));
    return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

async function entryOf(buffer: Buffer, name: string): Promise<JSZip.JSZipObject> {
    const zip = await JSZip.loadAsync(buffer);
    const entry = zip.files[name];
    if (!entry) throw new Error(`no entry ${name}`);
    return entry;
}

const over = (n: number) => new Error(`over at ${n}`);

describe('inflateWithinCap bounds the bytes, not the claim (#3389)', () => {
    it('inflates an entry inside the cap and returns its bytes', async () => {
        // The positive control. A cap that refused this would be
        // indistinguishable from one that works, because everything else here
        // asserts a refusal.
        const buf = await archiveWith(1024);
        const { bytes, total } = await inflateWithinCap(
            await entryOf(buf, 'report.pdf'),
            CAP,
            over,
            true,
        );
        expect(total).toBe(1024);
        expect(bytes?.length).toBe(1024);
    });

    it('refuses on the DECLARED size without inflating, when the archive is honest', async () => {
        const buf = await archiveWith(CAP * 2);
        const entry = await entryOf(buf, 'report.pdf');
        // Control: the declaration is the real size, so the free pre-check is
        // what fires — this path never allocates the entry at all.
        expect(declaredUncompressedSize(entry)).toBe(CAP * 2);
        await expect(inflateWithinCap(entry, CAP, over, true)).rejects.toThrow(
            `over at ${CAP * 2}`,
        );
    });

    it('refuses an archive that LIES, by counting as it inflates', async () => {
        /*
         * The case the declared checks cannot reach, and the reason this is
         * two checks rather than one. Before #3389 this shape passed every
         * bound evidence-import had and then inflated in full.
         */
        const honest = await archiveWith(CAP * 4);
        const lying = withDeclaredSize(honest, 'report.pdf', 512);
        const entry = await entryOf(lying, 'report.pdf');

        // Control: the forged size is what jszip reads, so the free pre-check
        // passes and only the inflate counter can refuse this.
        expect(declaredUncompressedSize(entry)).toBe(512);

        await expect(inflateWithinCap(entry, CAP, over, true)).rejects.toThrow(/^over at/);
    });

    it('reports the count at the moment the cap broke — a lower bound, never the lie', async () => {
        const honest = await archiveWith(CAP * 4);
        const lying = withDeclaredSize(honest, 'report.pdf', 512);
        let reported = -1;
        await expect(
            inflateWithinCap(
                await entryOf(lying, 'report.pdf'),
                CAP,
                (n) => {
                    reported = n;
                    return new Error('over');
                },
                true,
            ),
        ).rejects.toThrow('over');
        expect(reported).toBeGreaterThan(CAP);
        // Never the forged 512, which is what a declared-size-only check would
        // have had to report.
        expect(reported).not.toBe(512);
    });

    it('accepts an entry EXACTLY at the cap', async () => {
        // An off-by-one here refuses an archive that is inside its limit,
        // which is the failure direction a bound must not have.
        const buf = await archiveWith(CAP);
        const { total } = await inflateWithinCap(
            await entryOf(buf, 'report.pdf'),
            CAP,
            over,
            true,
        );
        expect(total).toBe(CAP);
    });

    it('`keep: false` returns the count and no bytes — the pre-pass shape', async () => {
        // What a caller needs when it must know the real unpacked size before
        // handing the archive to a library with no hook of its own, and must
        // not double the peak to find out.
        const buf = await archiveWith(2048);
        const { bytes, total } = await inflateWithinCap(
            await entryOf(buf, 'report.pdf'),
            CAP,
            over,
            false,
        );
        expect(total).toBe(2048);
        expect(bytes).toBeNull();
    });

    it('a RUNNING total is what bounds an archive, not a per-entry cap', async () => {
        /*
         * The arithmetic `extractEvidenceArchive` performs: each entry is
         * inflated against what the archive has LEFT. A per-entry cap admits a
         * thousand entries each just under it, which is the same total by
         * another route — and is exactly what the declared-sum check was
         * supposed to prevent and could not, once the sum was a lie.
         */
        const perEntry = Math.floor(CAP * 0.4);
        const buf = await archiveWith(perEntry, 'a.pdf');
        const entry = await entryOf(buf, 'a.pdf');

        let inflated = 0;
        const budgets: number[] = [];
        for (let i = 0; i < 3; i++) {
            const remaining = CAP - inflated;
            budgets.push(remaining);
            if (remaining <= 0) break;
            try {
                const { total } = await inflateWithinCap(
                    await entryOf(buf, 'a.pdf'),
                    remaining,
                    over,
                    true,
                );
                inflated += total;
            } catch {
                break;
            }
        }
        // Two fit (0.8 of the cap); the third is refused because the budget
        // left is 0.2 of the cap and the entry needs 0.4.
        expect(inflated).toBe(perEntry * 2);
        expect(budgets[2]).toBeLessThan(perEntry);
        // And each entry on its own is comfortably under the cap, which is
        // what makes a per-entry check useless here.
        expect(declaredUncompressedSize(entry)).toBeLessThan(CAP);
    });
});
