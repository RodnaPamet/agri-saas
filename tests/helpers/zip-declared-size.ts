/**
 * Forge the uncompressed size a ZIP's central directory records for one entry.
 *
 * A zip bomb states a small size and inflates to a large one, so any cap that
 * trusts the declared size alone is defeated by a lying archive. Reproducing
 * that lie is the only way to prove the COUNTED half of such a cap — the half
 * that watches the bytes as they inflate — actually has teeth.
 *
 * Only the central directory is rewritten: that is where jszip reads the size,
 * so this is the smallest forgery that reproduces the shape. The local header
 * is left alone, which jszip does not consult for the size.
 *
 * Shared rather than copied (#3317). It started local to
 * `tests/unit/spatial/parse-coded-refusals.test.ts` for the KMZ cap, and the
 * shapefile cap needs the same lie — two hand-rolled copies of a byte-offset
 * forgery is how one of them silently stops forging anything and its test goes
 * green over an honest archive.
 */
export function withDeclaredSize(zipBytes: Buffer, name: string, size: number): Buffer {
    const out = Buffer.from(zipBytes);
    const CENTRAL_FILE_HEADER = 0x02014b50;
    for (let i = 0; i + 46 <= out.length; i++) {
        if (out.readUInt32LE(i) !== CENTRAL_FILE_HEADER) continue;
        const nameLength = out.readUInt16LE(i + 28);
        if (out.subarray(i + 46, i + 46 + nameLength).toString('utf8') !== name) continue;
        out.writeUInt32LE(size, i + 24);
        return out;
    }
    throw new Error(`no central directory entry named ${name}`);
}
