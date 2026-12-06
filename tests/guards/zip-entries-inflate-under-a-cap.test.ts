/**
 * Nothing inflates a ZIP entry whole (#3389).
 *
 * ## The regression this exists for
 *
 * `extractEvidenceArchive` bounded an archive three ways on the sizes its
 * central directory DECLARED, then called `entry.async('nodebuffer')`, which
 * inflates the entry in full. The check immediately after it calls itself
 * defence-in-depth against a lying directory and ran with every byte already
 * in memory — detection without a bound, under a docblock naming
 * decompress-first-count-after as the classic ZIP-bomb mistake.
 *
 * ## Why a guard as well as the unit tests
 *
 * `tests/unit/evidence-import-counts-as-it-inflates.test.ts` proves
 * `inflateWithinCap` — the primitive. It says nothing about who CALLS it, and
 * a mutation proved that: reverting the extraction to `async('nodebuffer')`
 * left all 44 tests across the four evidence-import suites green, because the
 * primitive still behaved and nothing asserted it was reached.
 *
 * So this grades the CALL SITES. The population is derived from the
 * filesystem, so a future reader of somebody else's archive is in scope the
 * moment it exists rather than when somebody remembers to list it.
 */
import * as fs from 'fs';
import * as path from 'path';

import { blankNonCode } from '../helpers/blank-non-code';
import { collectSourceFiles, REPO_ROOT } from '../helpers/collect-files';

/**
 * Inflating an entry in ONE call, with no cap and no counting.
 *
 * `async('nodebuffer')`, `async('arraybuffer')`, `async('uint8array')` and
 * `async('string')` all allocate the whole entry. `nodeStream` does not, which
 * is what `inflateWithinCap` is built on — so a file reaching for the stream
 * is doing the right thing and is not matched here.
 */
const WHOLE_ENTRY_INFLATE = /\.async\(\s*['"](?:nodebuffer|arraybuffer|uint8array|string)['"]\s*\)/;

/** The shared primitive a capped reader must go through. */
const CAPPED = /\binflateWithinCap\s*\(/;

/**
 * Files that inflate a whole entry and may, each with the reason.
 *
 * An entry says the archive is OURS or its entries are already bounded by
 * something this rule cannot see. It is not a licence to skip the cap on a
 * file somebody uploads.
 */
const WHOLE_ENTRY_ALLOWED: Readonly<Record<string, string>> = {
    'src/lib/market/xlsx.ts':
        'KNOWN, FILED as #3403 and not fixed here. `readXlsxSheet` caps the COMPRESSED '
        + 'workbook (32 MB) and reads each XML part with `async(\'string\')`, so a '
        + 'workbook inside that cap can inflate without bound — and one of its four '
        + 'callers is the ПРЗ register OPERATOR UPLOAD. Left for #3403 because the fix '
        + 'needs a measured unpacked budget across four callers with different caps, '
        + 'which is not #3389\'s scope; the exemption is what keeps this visible '
        + 'rather than letting the sweep pass over it.',
    'src/lib/cadastre/ownership.ts':
        'KNOWN, FILED as #3403 alongside its sibling. Same shape — a nested-zip XLSX '
        + 'read with `async(\'uint8array\')` then `async(\'string\')` twice — and it '
        + 'has NO caller outside its own test: the КАИС ПИ ownership reader, built '
        + 'ahead of its wiring. Harmless while nothing calls it, and the first thing to '
        + 'become reachable when somebody does, so it is recorded here rather than '
        + 'rediscovered then.',
};

function zipReaders(): string[] {
    return collectSourceFiles({ roots: ['src'], floor: 500 }).filter((f) => {
        const src = blankNonCode(fs.readFileSync(f, 'utf-8'));
        // A file that mentions jszip AND inflates something. `import type` on
        // its own is not a reader.
        return /\bjszip\b/i.test(src) && (WHOLE_ENTRY_INFLATE.test(src) || CAPPED.test(src));
    });
}

describe('a ZIP entry is never inflated whole (#3389)', () => {
    const readers = zipReaders();

    it('finds the readers at all — the guard is not vacuously passing', () => {
        const names = readers.map((f) => path.relative(REPO_ROOT, f)).sort();
        console.log(`[zip-readers] ${readers.length}: ${names.join(', ')}`);
        // Three today: the spatial parser, the evidence-import job and the
        // cadastre lookup index. A drop to zero means the derivation stopped
        // matching, which would read exactly like compliance.
        expect(readers.length).toBeGreaterThanOrEqual(2);
    });

    it.each(readers.map((f) => [path.relative(REPO_ROOT, f), f] as const))(
        '%s inflates under a cap',
        (rel, file) => {
            // Comments stripped first: this rule is explained in prose in more
            // than one of these files, and a scan counting that would report a
            // scar as a wound.
            const src = blankNonCode(fs.readFileSync(file, 'utf-8'));
            const allowed = WHOLE_ENTRY_ALLOWED[rel];
            if (WHOLE_ENTRY_INFLATE.test(src)) {
                expect(`${rel}: ${allowed ? 'allowed' : 'UNCAPPED whole-entry inflate'}`).toBe(
                    `${rel}: allowed`,
                );
                expect(allowed!.length).toBeGreaterThan(80);
            }
        },
    );

    it('the evidence-import extraction goes through the primitive', () => {
        // Named explicitly as well as swept, because this is the file the
        // defect was in and "it has no bare `async`" is a weaker statement
        // than "it uses the capped path".
        const src = blankNonCode(
            fs.readFileSync(path.join(REPO_ROOT, 'src/app-layer/jobs/evidence-import.ts'), 'utf-8'),
        );
        expect(src).toMatch(CAPPED);
        // And against the archive's REMAINING budget, not a per-entry cap — a
        // per-entry cap admits a thousand entries each just under it.
        expect(src).toMatch(/MAX_UNCOMPRESSED_BYTES\s*-\s*inflatedBytes/);
    });

    it('every WHOLE_ENTRY_ALLOWED entry still names a file in the population', () => {
        // A renamed or deleted file would otherwise leave a permanent
        // exemption covering whatever is created at that path next.
        const inPopulation = new Set(readers.map((f) => path.relative(REPO_ROOT, f)));
        for (const rel of Object.keys(WHOLE_ENTRY_ALLOWED)) {
            expect(`${rel} in population: ${inPopulation.has(rel)}`).toBe(
                `${rel} in population: true`,
            );
        }
    });

    it('the detector fires on the line that caused this — mutation proof', () => {
        // Every real call site is compliant, so the sweep above is green over a
        // tree where nothing is wrong. Without this, a detector that had
        // stopped matching would read exactly the same.
        const offending = "                const buf = await entry.obj.async('nodebuffer');";
        expect(blankNonCode(offending)).toMatch(WHOLE_ENTRY_INFLATE);
        // And the capped form is NOT matched, or the rule would be
        // unsatisfiable rather than strict.
        const compliant = '                const { bytes } = await inflateWithinCap(entry.obj, left, over, true);';
        expect(blankNonCode(compliant)).not.toMatch(WHOLE_ENTRY_INFLATE);
        expect(blankNonCode(compliant)).toMatch(CAPPED);
        // `nodeStream` is how the primitive itself reads, and must not be
        // flagged — otherwise the fix would trip its own guard.
        expect(blankNonCode("entry.nodeStream('nodebuffer')")).not.toMatch(WHOLE_ENTRY_INFLATE);
    });
});
