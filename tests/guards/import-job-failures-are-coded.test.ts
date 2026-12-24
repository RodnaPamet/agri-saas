/**
 * An import job's refusals NAME THEMSELVES (#1447).
 *
 * ## What this covers, and why it is a guard rather than a unit test
 *
 * `agrent-ios` renders an import failure from the poll response. Until this
 * change the poll carried exactly one thing about a failure — `failedReason`,
 * which is `err.message`, which is English — so «Import is too complex (812340
 * vertices across all parcels; limit is 500000)» appeared verbatim on a
 * Bulgarian screen. Nothing about that was detectable: the type system is
 * perfectly happy with `throw new Error('a sentence')`, and the five coded
 * refusals the HTTP layer got in #1633 are BACKSTOPS the phone pre-checks
 * before uploading. The English a farmer actually reads comes from here.
 *
 * So the rule is structural: in the two import jobs, every throw carries a
 * code. A unit test can prove one throw does; only a scan can prove the
 * eighth one someone adds next year does.
 *
 * The scan deliberately covers the JOB files and not the whole tree. These
 * two are the ones whose throws reach a polled client verbatim — the rest of
 * the executor registry fails into logs, where English is correct.
 */
import fs from 'node:fs';
import path from 'node:path';

import { blankNonCode } from '../helpers/blank-non-code';
import { REPO_ROOT } from '../helpers/collect-files';

/**
 * The files whose throws reach a POLLING client verbatim.
 *
 * `limits.ts` is in the set and not only the two job files: four of the
 * refusals a farmer sees — the three complexity caps and the per-format byte
 * cap — are thrown there and propagate out through the job untouched. Scoping
 * this to `app-layer/jobs` would have covered 8 of the 12 codes while reading
 * as though it covered the surface.
 *
 * `parse.ts` joined it in #3309, for the same reason and a worse one. The upload
 * job's FIRST step is `parseSpatialFile`, so a file the parser could not read
 * was the commonest failure a farmer met — and it threw a class with no code,
 * so every one reached the poll as `failedCode: null`, which the phone can only
 * render as "server error". The file was outside this list, so nothing here
 * could see it.
 */
const POLLED_SOURCES = [
    'src/app-layer/jobs/spatial-import.ts',
    'src/app-layer/jobs/cadastre-import.ts',
    // Throws for the boundary job, before it reads a byte.
    'src/app-layer/jobs/staged-file-gate.ts',
    'src/lib/spatial/limits.ts',
    'src/lib/spatial/parse.ts',
] as const;

/**
 * The parse refusals agrent-ios builds its upload screen against (#3309). They
 * are the CONTRACT, so their presence is asserted by name rather than left to a
 * count: a refactor that renamed one, or moved its throw somewhere this scan
 * does not read, would otherwise pass the floor below with room to spare.
 */
const PARSE_CONTRACT_CODES = [
    'SPATIAL_FILE_UNREADABLE',
    'SPATIAL_NO_POLYGONS',
    'SPATIAL_COORDINATES_OUT_OF_RANGE',
    'SPATIAL_KMZ_NO_KML',
] as const;

/** The spec, for the "documented" half of the rule. */
const SPEC = path.join(REPO_ROOT, 'src/generated/openapi.json');

/**
 * Code read with COMMENTS blanked (string bodies are left alone — that is
 * what `blankNonCode` does by default, confirmed by its output being the
 * same length as the input).
 *
 * Comments in these files quote the `throw new Error(...)` shape they
 * replaced, in order to explain why. A scan counting those would report a
 * scar as a wound — it happened on #1629 and the fix is the same: strip
 * first. Strings staying intact is what makes the no-identifiers assertion
 * below able to see an interpolation in a message.
 */
function codeOf(rel: string): string {
    return blankNonCode(fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8'));
}

/**
 * A `throw new <Class>(` for any class but the two coded ones: a refusal with
 * nothing for a client to switch on.
 *
 * This matched only `throw new Error(` until #3309, and that is how the parser's
 * own defect stayed invisible. The merge-base `parse.ts` threw four
 * `new SpatialParseError(...)`, a class with no code, so every parse refusal
 * reached the poll as `failedCode: null`. This pattern found none of them. Any
 * class is uncoded until shown otherwise, so this lists the coded ones and
 * reports everything else. `.` and `$` are allowed so that `new errors.Foo(`
 * is caught too.
 *
 * A NEW coded subclass is reported here as well. That is deliberate:
 * `CODED_THROW` below reads codes off these same two class names, so a third
 * class would also hide its codes from the documentation check. Add it to both
 * patterns.
 */
const UNCODED_THROW = /\bthrow\s+new\s+(?!(?:SpatialLimitError|CodedFailureError)\b)[A-Za-z_$][\w$.]*\s*\(/g;

/** The coded throws `UNCODED_THROW` lets through, counted to show the exclusion is exercised. */
const CODED_NEW_THROW = /\bthrow\s+new\s+(?:SpatialLimitError|CodedFailureError)\s*\(/g;

/** Every UPPER_SNAKE literal passed to one of our coded throwers. */
const CODED_THROW =
    /new\s+(?:SpatialLimitError|CodedFailureError)\s*\([\s\S]{0,600}?['"]([A-Z][A-Z0-9_]{2,})['"]/g;

describe('an import job failure carries a code, not just English (#1447)', () => {
    it('control: the scanned files exist and are non-trivial', () => {
        for (const rel of POLLED_SOURCES) {
            const src = codeOf(rel);
            expect(src.length).toBeGreaterThan(2_000);
            // Both files must still contain throws at all — a file that stopped
            // throwing would satisfy the next test by having nothing to find.
            expect(src).toMatch(/\bthrow\b/);
        }
    });

    it('no polled import job throws an uncoded class — Error or any other', () => {
        const offenders: string[] = [];
        let coded = 0;
        for (const rel of POLLED_SOURCES) {
            const src = codeOf(rel);
            for (const m of src.matchAll(UNCODED_THROW)) {
                const line = src.slice(0, m.index).split('\n').length;
                offenders.push(`${rel}:${line} ${m[0]}`);
            }
            coded += [...src.matchAll(CODED_NEW_THROW)].length;
        }
        console.log(`[import-job-codes] throw-new sites: ${coded} coded, ${offenders.length} uncoded`);
        // An uncoded throw reaches a farmer as `failedReason` and gives a client
        // nothing to translate by. Throw a `SpatialLimitError` (for a refusal
        // the uploader can act on) or a `CodedFailureError`.
        expect(offenders).toEqual([]);
        // Control: the files DO construct errors in a throw. Seventeen today,
        // measured, every one coded. So the empty list above means the
        // exclusion let them through, not that there was nothing to look at.
        expect(coded).toBeGreaterThanOrEqual(17);
    });

    it('control: the scan DETECTS a bare Error when it is there', () => {
        // Teeth. The assertion above passes trivially on an empty selection,
        // so prove the pattern fires on the exact shape it forbids — with the
        // surrounding file as context, not a bare string, so a change to
        // `UNCODED_THROW` that stops matching real code fails here.
        const mutated = codeOf(POLLED_SOURCES[0]).replace(
            'throw internalImportFailure();',
            "throw new Error('spatial-import: regressed to English');",
        );
        expect(mutated).not.toBe(codeOf(POLLED_SOURCES[0]));
        expect([...mutated.matchAll(UNCODED_THROW)]).toHaveLength(1);
    });

    it('control: the scan DETECTS the merge-base parser shape, which `throw new Error(` missed (#3309)', () => {
        // The NO_POLYGONS refusal put back the way it was thrown before #3309:
        // `throw new SpatialParseError('No polygon parcels found…')`, a class
        // with no code.
        const parse = codeOf('src/lib/spatial/parse.ts');
        const mutated = parse.replace(
            /new SpatialLimitError\((\s*'No polygon parcels found)/,
            'new SpatialParseError($1',
        );
        expect(mutated).not.toBe(parse);
        const found = [...mutated.matchAll(UNCODED_THROW)].map((m) => m[0]);
        expect(found).toEqual(['throw new SpatialParseError(']);
        // The pattern this replaced reports nothing for it. That is the
        // defect, kept here as a measurement and not only as history.
        expect([...mutated.matchAll(/\bthrow\s+new\s+Error\s*\(/g)]).toHaveLength(0);
    });

    it('control: only the two coded classes are let through', () => {
        const hits = (src: string) => [...src.matchAll(UNCODED_THROW)].length;
        expect(hits("throw new SpatialLimitError('m', 'CODE', 422);")).toBe(0);
        expect(hits("throw new CodedFailureError('m', 'CODE');")).toBe(0);
        // A name that merely STARTS with a coded class is a different class.
        expect(hits("throw new SpatialLimitErrorLike('m');")).toBe(1);
        expect(hits("throw new errors.ParseError('m');")).toBe(1);
        expect(hits("throw new TypeError('m');")).toBe(1);
    });

    it('every code these jobs throw is named in the spec', () => {
        const spec = fs.readFileSync(SPEC, 'utf8');
        const codes = new Set<string>();
        for (const rel of POLLED_SOURCES) {
            for (const m of codeOf(rel).matchAll(CODED_THROW)) codes.add(m[1]);
        }
        // Twenty-one today, measured: five from the upload job, two from the
        // scan gate it asks before reading (`FILE_SCAN_*`), five from
        // cadastre, four from `limits.ts`, and five from `parse.ts` (#3309) —
        // the four the phone switches on plus `UNSUPPORTED_FILE_TYPE`, the
        // route's own code for a refusal the route makes unreachable. (This
        // said "twelve" while the first three files held fourteen.) A floor
        // rather than an equality so adding a refusal does not fail this
        // line — the documentation requirement below is what must hold.
        expect(codes.size).toBeGreaterThanOrEqual(21);
        // `\b…\b` and NOT `spec.includes(c)`. This is #1632's defect and it
        // bit here first: a mutation that renamed `SPATIAL_PARCEL_TOO_COMPLEX`
        // to `…COMPLEXX` in the spec SURVIVED, because the longer string
        // contains the shorter one, so a code deleted from the spec went on
        // reading as documented. `_` is a word character, so the boundary
        // rejects both a longer prefix and a longer suffix.
        const undocumented = [...codes]
            .filter((c) => !new RegExp(`\\b${c}\\b`).test(spec))
            .sort();
        expect(undocumented).toEqual([]);

        // Control: the boundary check REJECTS a near-miss that `includes`
        // would have accepted. Without this line the paragraph above is a
        // claim rather than a measurement.
        const nearMiss = spec.replace(/SPATIAL_PARCEL_TOO_COMPLEX/g, 'SPATIAL_PARCEL_TOO_COMPLEXX');
        expect(nearMiss.includes('SPATIAL_PARCEL_TOO_COMPLEX')).toBe(true);
        expect(/\bSPATIAL_PARCEL_TOO_COMPLEX\b/.test(nearMiss)).toBe(false);
    });

    it('the parser throws every code the phone is built against (#3309)', () => {
        const fromParser = new Set(
            [...codeOf('src/lib/spatial/parse.ts').matchAll(CODED_THROW)].map((m) => m[1]),
        );
        console.log(`[import-job-codes] parse.ts throws: ${[...fromParser].sort().join(', ')}`);
        expect(PARSE_CONTRACT_CODES.filter((c) => !fromParser.has(c))).toEqual([]);

        // Control: the check fails when the parser stops throwing one — the
        // first contract code renamed in the source is reported missing.
        const renamed = codeOf('src/lib/spatial/parse.ts').replace(
            new RegExp(`'${PARSE_CONTRACT_CODES[0]}'`, 'g'),
            "'SPATIAL_SOMETHING_ELSE'",
        );
        const afterRename = new Set([...renamed.matchAll(CODED_THROW)].map((m) => m[1]));
        expect(PARSE_CONTRACT_CODES.filter((c) => !afterRename.has(c))).toEqual([PARSE_CONTRACT_CODES[0]]);
    });

    it('no code CONTAINS another — the substring trap (#1632)', () => {
        // `documented()` in `error-codes-are-documented` is
        // `specText.includes(code)`, so documenting `SPATIAL_FILE_TOO_LARGE`
        // would have made the genuinely-undocumented `FILE_TOO_LARGE` read as
        // covered and the guard would then have demanded its baseline entry be
        // deleted — hiding a live gap on three upload paths. The defence is to
        // never nest one code inside another.
        const codes = new Set<string>();
        for (const rel of POLLED_SOURCES) {
            for (const m of codeOf(rel).matchAll(CODED_THROW)) codes.add(m[1]);
        }
        const all = [...codes];
        const nested = all.flatMap((a) =>
            all.filter((b) => b !== a && a.includes(b)).map((b) => `${b} ⊂ ${a}`),
        );
        expect(nested).toEqual([]);

        // Control: the check sees nesting when it exists.
        const withTrap = [...all, `SPATIAL_${all[0]}`];
        expect(
            withTrap.flatMap((a) => withTrap.filter((b) => b !== a && a.includes(b))),
        ).not.toEqual([]);
    });

    it.each([
        ['src/app-layer/jobs/spatial-import.ts', 'internalImportFailure', 'SPATIAL_IMPORT_INTERNAL'],
        ['src/app-layer/jobs/cadastre-import.ts', 'internalCadastreFailure', 'CADASTRE_IMPORT_INTERNAL'],
    ])('%s: the internal invariant publishes NO identifiers', (rel, fn, code) => {
        // Three conditions in each import job are broken invariants, and their
        // messages used to carry two raw cuids each — on a farmer's screen, in
        // English, for something they cannot fix. One code, no params, and the
        // ids go to the logger instead.
        const internal = codeOf(rel).match(
            new RegExp(`function ${fn}[\\s\\S]{0,600}?\\n}`),
        )?.[0];
        expect(internal).toBeTruthy();
        expect(internal).toContain(code);
        // No interpolation anywhere in it — message included. Strings are NOT
        // blanked by `codeOf`, so a `${payload.tenantId}` creeping back into
        // the sentence fails here, which is the regression that matters.
        expect(internal).not.toMatch(/\$\{/);
        // And no params object: `{` would open one, and `params` is the other
        // place an identifier could travel.
        const args = internal!.slice(internal!.indexOf('CodedFailureError('));
        expect(args).not.toContain('{');
    });
});
