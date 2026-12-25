/**
 * A spatial-import refusal reads in the farmer's language (#3318).
 *
 * ## The regression this exists for
 *
 * `SpatialImportModal` showed `status.failedReason` for a failed job and
 * `body.error.message` for a refused POST, and its `JobStatus` type declared
 * neither `failedCode` nor `failedParams` — which the poll route has returned
 * since #3309 (`readFailureStamp`, spread into the response). So a Bulgarian
 * reader got «Spatial file is too large (6.0 MB; shapefile limit is 5.0 MB).
 * Simplify or split the upload.» on a Bulgarian screen.
 *
 * The server does not fix this for us, deliberately: the spatial and cadastre
 * codes are absent from the `errors.` catalogue (#3395) because an entry
 * REPLACES `message` at every site and would override the sentence agrent-ios
 * composes correctly from `params` — and because `params` carry raw integer
 * bytes (#1447), which a server sentence would freeze into one locale's
 * decimal point.
 *
 * These tests cover the pure resolver. The modal's wiring is asserted in
 * `tests/rendered/spatial-import-refusal-copy.test.tsx`.
 */
import {
    formatBytesIn,
    formatCountIn,
    formatRefusalParams,
    isKnownRefusalCode,
    KNOWN_REFUSAL_CODES,
    resolveRefusalCopy,
} from '@/lib/spatial/refusal-copy';

/** A `t` that echoes what it was asked, so a test can see the interpolation. */
const echo = (key: string, values?: Record<string, string | number>) =>
    `${key}|${JSON.stringify(values ?? {})}`;
const always = () => true;

describe('formatBytesIn', () => {
    it('writes a Bulgarian decimal COMMA and an English decimal point', () => {
        // The whole reason `params` carry integers (#1447). A server sentence
        // would hand both locales the same separator.
        expect(formatBytesIn('bg', 6 * 1024 * 1024)).toContain(',');
        expect(formatBytesIn('en', 6 * 1024 * 1024)).toContain('.');
        // And not the other way round, which a `toLocaleString` default could
        // silently become.
        expect(formatBytesIn('bg', 6 * 1024 * 1024)).not.toContain('.');
    });

    it('picks the unit by magnitude', () => {
        expect(formatBytesIn('en', 512)).toBe('512 B');
        expect(formatBytesIn('en', 2048)).toBe('2.0 KB');
        expect(formatBytesIn('en', 6 * 1024 * 1024)).toBe('6.0 MB');
        expect(formatBytesIn('en', 2 * 1024 ** 3)).toBe('2.0 GB');
    });

    it('returns an empty string for a value that is not a size', () => {
        // A param that arrived as NaN or negative must not render «NaN MB» to
        // a farmer; the sentence then reads a little oddly, which is better.
        expect(formatBytesIn('bg', Number.NaN)).toBe('');
        expect(formatBytesIn('bg', -1)).toBe('');
    });
});

describe('formatCountIn', () => {
    it('groups thousands in the reader’s locale', () => {
        // «10 000» rather than «10000» — a vertex limit is read, not parsed.
        expect(formatCountIn('en', 10_000)).toMatch(/10.000/);
        expect(formatCountIn('bg', 10_000)).toMatch(/10.000/);
    });
});

describe('formatRefusalParams', () => {
    it('formats BYTES as sizes and COUNTS as numbers — different units', () => {
        // The bug a single "format every number alike" rule would cause:
        // «50 000 B» for a vertex limit.
        const out = formatRefusalParams('en', {
            sizeBytes: 6 * 1024 * 1024,
            limitBytes: 5 * 1024 * 1024,
            vertices: 60_000,
            limit: 50_000,
        });
        expect(out.sizeBytes).toBe('6.0 MB');
        expect(out.limitBytes).toBe('5.0 MB');
        expect(String(out.vertices)).toMatch(/60.000/);
        expect(String(out.vertices)).not.toContain('B');
    });

    it('passes a string param through verbatim', () => {
        // `format` is `geojson` / `kml` / `shapefile` and is not a number.
        expect(formatRefusalParams('bg', { format: 'shapefile' }).format).toBe('shapefile');
    });

    it('drops a param that is neither a finite number nor a string', () => {
        // Rather than rendering «undefined» or «[object Object]» into a
        // sentence a farmer reads.
        const out = formatRefusalParams('en', {
            good: 5,
            bad: Number.NaN,
            worse: { nested: true },
            absent: null,
        } as never);
        expect(Object.keys(out)).toEqual(['good']);
    });

    it('tolerates absent params', () => {
        expect(formatRefusalParams('en', null)).toEqual({});
        expect(formatRefusalParams('en', undefined)).toEqual({});
    });
});

describe('resolveRefusalCopy', () => {
    it('resolves a known code, with its params formatted', () => {
        const out = resolveRefusalCopy({
            code: 'SPATIAL_UPLOAD_TOO_LARGE',
            params: { sizeBytes: 6 * 1024 * 1024, limitBytes: 5 * 1024 * 1024, format: 'shapefile' },
            locale: 'bg',
            t: echo,
            has: always,
        });
        expect(out).toContain('SPATIAL_UPLOAD_TOO_LARGE|');
        expect(out).toContain('shapefile');
        // Bulgarian comma, proving the locale reached the formatter.
        expect(out).toContain('6,0 MB');
    });

    it('returns null for an UNKNOWN code, so the caller keeps the server string', () => {
        // A code this build has never heard of is the forward-compatibility
        // case: a newer server refusing for a new reason must not render a
        // dotted path.
        expect(
            resolveRefusalCopy({ code: 'SPATIAL_SOMETHING_NEW', params: null, locale: 'bg', t: echo, has: always }),
        ).toBeNull();
    });

    it('returns null for a known code whose catalogue entry is MISSING', () => {
        // The #2958 defect on a farmer's screen: next-intl returns the key, so
        // without this the modal would show
        // «ag.map.spatialImport.refusal.SPATIAL_KMZ_NO_KML».
        expect(
            resolveRefusalCopy({
                code: 'SPATIAL_KMZ_NO_KML',
                params: null,
                locale: 'bg',
                t: echo,
                has: () => false,
            }),
        ).toBeNull();
    });

    it('returns null for no code at all — the job DIED rather than refused', () => {
        for (const code of [null, undefined, '']) {
            expect(resolveRefusalCopy({ code, params: null, locale: 'bg', t: echo, has: always })).toBeNull();
        }
    });
});

describe('every known code has copy in BOTH locales', () => {
    // The parity gate compares the two catalogues to each other, so a code
    // missing from BOTH is perfectly balanced and invisible to it — which is
    // exactly how P9.3d shipped an Art 17 statement reading
    // `statementOfReasons.action.CONTENT_AUTO_HIDDEN`.
    const catalogues = {
        en: require('../../../messages/en/app.json'),
        bg: require('../../../messages/bg/app.json'),
    } as Record<string, { ag: { map: { spatialImport: { refusal: Record<string, string> } } } }>;

    it.each(KNOWN_REFUSAL_CODES.map((c) => [c] as const))('%s', (code) => {
        for (const [loc, doc] of Object.entries(catalogues)) {
            const sentence = doc.ag.map.spatialImport.refusal[code];
            expect(`${loc}/${code}: ${typeof sentence}`).toBe(`${loc}/${code}: string`);
            expect(sentence.length).toBeGreaterThan(10);
            // Not the English pasted into bg — the untranslated check would
            // catch prose, but a short value could slip past it.
            if (loc === 'bg') {
                expect(`${code} is Cyrillic: ${/[А-Яа-я]/.test(sentence)}`).toBe(`${code} is Cyrillic: true`);
            }
        }
    });

    it('the catalogue holds no code the resolver does not know', () => {
        // The other direction: a key added to the catalogue and not to
        // KNOWN_REFUSAL_CODES is copy that can never render.
        const keys = Object.keys(catalogues.bg.ag.map.spatialImport.refusal).sort();
        expect(keys).toEqual([...KNOWN_REFUSAL_CODES].sort());
    });

    it('isKnownRefusalCode agrees with the list', () => {
        expect(isKnownRefusalCode('SPATIAL_UPLOAD_TOO_LARGE')).toBe(true);
        expect(isKnownRefusalCode('NOT_A_CODE')).toBe(false);
    });
});
