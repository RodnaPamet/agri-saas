/**
 * A file the scanner refused is never parsed, queued for a parser, or sent to
 * a model.
 *
 * ── What went wrong ─────────────────────────────────────────────────
 *
 * Every upload path scanned, and `upload-route-scan-reachability` proved it.
 * But a scan RETURNS a verdict, and nothing asked what the caller did with it.
 * The download gate did, which made the design look complete; reading a file
 * for a model or a parser is not a download, so on those paths the verdict was
 * recorded and ignored.
 *
 * ── What holds the rule ─────────────────────────────────────────────
 *
 * `ingestUploadedFile` refuses by default, and its opt-out (`storeUnverified`)
 * returns no bytes, so the compiler covers the callers that use its result.
 * This file covers what a type cannot see:
 *
 *   1. a caller of the bare scan that does not act on the answer;
 *   2. a module that opted out and opens files some other way;
 *   3. a module that opens a file stored earlier without asking its row;
 *   4. a prompt that reads a file without saying its text is data.
 *
 * The order (refusal before the read, nothing written) is behaviour, and
 * `tests/integration/refused-upload-is-never-opened.test.ts` asserts it.
 */
import * as fs from 'fs';
import * as path from 'path';

import { blankNonCode } from '../helpers/blank-non-code';
import { collectSourceFiles, REPO_ROOT } from '../helpers/collect-files';

const rel = (f: string) => path.relative(REPO_ROOT, f);

/** `.ts` under `src`, so the skip list is explicit: see `DEFAULT_SKIP_DIRS`. */
const FILES = collectSourceFiles({ roots: ['src'], extensions: ['.ts'], skipDirs: [], floor: 1_000 });

/** Comments blanked: a docblock promising the refusal is what stood here before. */
const CODE = new Map(FILES.map((f) => [rel(f), blankNonCode(fs.readFileSync(f, 'utf8'))]));

const ai = [...CODE].filter(([file]) => file.startsWith('src/app-layer/ai/'));

/**
 * The model readers, derived: a module in `ai/` that puts a file in a message,
 * or that sends the text taken out of one.
 */
const FILE_IN_A_PROMPT = /type:\s*'(?:image|document)'|\bMAX_DOCUMENT_CHARS\b/;
const READER_MODULES = ai.filter(([, code]) => FILE_IN_A_PROMPT.test(code));
const MODEL_READERS = READER_MODULES.flatMap(([, code]) =>
    [...code.matchAll(/export async function (\w+)/g)].map((m) => m[1]),
);

/** Parsers of an uploaded file's bytes. Add one here when a new format is read. */
const PARSERS = [
    'parseSpatialFile',
    'pdfPageCount',
    'extractPdfText',
    'parsePppRegisterXlsx',
    'parsePppRegisterText',
    'JSZip.loadAsync',
];
const literal = (name: string) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const READS = new RegExp(`\\b(?:${[...MODEL_READERS, ...PARSERS].map(literal).join('|')})\\s*\\(`);
/** Queueing a staged file is handing it to a parser, one process later. */
const QUEUES = /\benqueue\s*\([^;]*?\bstagingPathKey\b/;
const opens = (code: string) => READS.test(code) || QUEUES.test(code);

const SCAN_CALLS = /\b(?:scanUploadedBuffer|scanUploadedBufferDetailed|scanBuffer)\s*\(/g;
/** The one spelling whose verdict can be followed to its refusal. */
const SCANS = new RegExp(`\\bconst\\s+(\\w+)\\s*=\\s*await\\s+${SCAN_CALLS.source}`, 'g');
/** The modules that ARE the scan and the shared pipelines. */
const PIPELINE = new Set(['src/lib/storage/av-scan.ts', 'src/lib/upload/ingest.ts']);

/** Why this module's use of a scan verdict is wrong, or null. */
function scanFault(code: string): string | null {
    const verdicts = [...code.matchAll(SCANS)].map((m) => m[1]);
    // Counted, so a scan written any other way fails here instead of reading as
    // a module that does not scan.
    const calls = (code.match(SCAN_CALLS) ?? []).length;
    if (calls > verdicts.length) {
        return 'scans without `const verdict = await scan…(…)`, so its verdict cannot be followed';
    }
    const asserted = (fn: string, v: string) => new RegExp(`\\b${fn}\\s*\\(\\s*${v}\\b`).test(code);
    for (const v of verdicts) {
        // The promotion image has its own table, stricter for a public surface.
        const refuses = ['assertMayOpen', 'assertNotInfected', 'scanVerdictBlocks'].some((fn) => asserted(fn, v));
        if (!refuses) return `scans, and nothing refuses on \`${v}\``;
        if (opens(code) && !asserted('assertMayOpen', v)) {
            return `opens the file, so \`${v}\` must go through assertMayOpen`;
        }
    }
    return null;
}

/** Why this module's use of the ingest opt-out is wrong, or null. */
function optOutFault(code: string): string | null {
    return /\bstoreUnverified\s*:\s*true\b/.test(code) && opens(code)
        ? 'keeps unverified files and also opens files'
        : null;
}

/** Why this module's reading of stored bytes is wrong, or null. */
function storedFault(code: string): string | null {
    return /\.readStream\s*\(/.test(code) && opens(code)
        && !/\bawait\s+assertStagedFileMayOpen\s*\(|\bassertStoredFileMayOpen\s*\(/.test(code)
        ? 'opens a stored file without asking its scan verdict'
        : null;
}

const faults = (find: (code: string) => string | null) =>
    [...CODE].flatMap(([file, code]) => {
        if (PIPELINE.has(file)) return [];
        const why = find(code);
        return why ? [`${file}: ${why}`] : [];
    });

/** The real source with one thing taken out, so a control breaks what ships. */
function without(file: string, target: RegExp): string {
    const code = CODE.get(file);
    if (!code) throw new Error(`${file} is not in the scanned set`);
    const mutated = code.replace(target, '');
    expect(mutated).not.toBe(code);
    return mutated;
}

describe('a refused upload never reaches a reader', () => {
    it('sees the readers, the scanners and the openers it is about', () => {
        expect(MODEL_READERS).toEqual(
            expect.arrayContaining(['readInvoice', 'readPromotionLeaflet', 'readPhotoHint']),
        );
        const scanners = [...CODE].filter(([f, c]) => !PIPELINE.has(f) && c.match(SCANS)).map(([f]) => f);
        expect(scanners).toEqual(
            expect.arrayContaining([
                'src/app-layer/usecases/evidence.ts',
                'src/app-layer/usecases/journal.ts',
                'src/app-layer/usecases/spatial-import.ts',
                'src/app/api/t/[tenantSlug]/evidence/imports/route.ts',
            ]),
        );
        const opening = [...CODE].filter(([, c]) => opens(c)).map(([f]) => f);
        expect(opening).toEqual(
            expect.arrayContaining([
                'src/app-layer/usecases/invoice-scan.ts',
                'src/app-layer/usecases/promotion-leaflet-scan.ts',
                'src/app-layer/usecases/photo-hint.ts',
                'src/app-layer/usecases/spatial-import.ts',
                'src/app-layer/jobs/spatial-import.ts',
                'src/app-layer/jobs/evidence-import.ts',
                'src/app/api/t/[tenantSlug]/evidence/imports/route.ts',
            ]),
        );
    });

    it('every scan is acted on, and strictly where the file is then opened', () => {
        expect(faults(scanFault)).toEqual([]);
    });

    it('a surface that keeps unverified files opens none', () => {
        expect(faults(optOutFault)).toEqual([]);
    });

    it('a stored file is opened only after its row is asked', () => {
        expect(faults(storedFault)).toEqual([]);
    });

    it('control: the refusal removed from the real source is reported', () => {
        const stage = 'src/app-layer/usecases/spatial-import.ts';
        expect(scanFault(without(stage, /assertMayOpen\(scanStatus[^;]*;/))).toMatch(/nothing refuses/);
        // The weaker assertion is not enough where the file is then opened.
        const weaker = CODE.get(stage)!.replace(/assertMayOpen\(/, 'assertNotInfected(');
        expect(scanFault(weaker)).toMatch(/must go through assertMayOpen/);
        expect(scanFault(without('src/app-layer/usecases/journal.ts', /assertNotInfected\(scanStatus[^;]*;/)))
            .toMatch(/nothing refuses/);

        // A verdict this file cannot follow to its refusal is a fault, however
        // the module spells it. Each of these used to read as "does not scan".
        for (const [spelling, to] of [
            ['let', 'let scanStatus = await scanUploadedBuffer('],
            ['a typed const', 'const scanStatus: ScanStatus = await scanUploadedBuffer('],
            ['destructured', 'const { status: scanStatus } = await scanUploadedBufferDetailed('],
            ['inline', 'markStored(db, ctx, id, await scanUploadedBuffer('],
            ['not awaited here', 'const scanning = scanUploadedBuffer('],
        ]) {
            const from = /const scanStatus = await scanUploadedBuffer\(/;
            const respelled = without(stage, /assertMayOpen\(scanStatus[^;]*;/).replace(from, to);
            expect({ spelling, moved: respelled.includes(to) }).toEqual({ spelling, moved: true });
            expect({ spelling, fault: scanFault(respelled) }).toEqual({ spelling, fault: expect.any(String) });
        }

        const invoice = 'src/app-layer/usecases/invoice-scan.ts';
        expect(storedFault(without(invoice, /assertStoredFileMayOpen\(file[^;]*;/))).not.toBeNull();
        for (const job of ['spatial-import', 'evidence-import']) {
            expect(storedFault(without(`src/app-layer/jobs/${job}.ts`, /await assertStagedFileMayOpen\(/))).not.toBeNull();
        }
        expect(optOutFault(`${CODE.get(invoice)}\nconst o = { storeUnverified: true };`)).not.toBeNull();
    });
});

describe('a prompt that reads a file says its text is data', () => {
    const SAYS_SO = /\bFILE_CONTENT_IS_DATA\b/g;
    /** Named twice: the import alone puts nothing in a prompt. */
    const missing = ([, code]: [string, string]) => (code.match(SAYS_SO) ?? []).length < 2;

    it('every reader carries the shared line', () => {
        expect(READER_MODULES.map(([f]) => path.basename(f, '.ts'))).toEqual(
            expect.arrayContaining([
                'invoice-reader',
                'photo-hint-reader',
                'promotion-leaflet-reader',
                'mzh-document-analyst',
                'mzh-key-points',
            ]),
        );
        expect(READER_MODULES.filter(missing).map(([f]) => f)).toEqual([]);
    });

    it('control: a reader that only imports it is reported', () => {
        const [file, code] = READER_MODULES[0];
        const imported = code.match(/import \{ FILE_CONTENT_IS_DATA \}[^\n]*/)![0];
        const mutated = imported + code.replace(SAYS_SO, 'NOTHING');
        expect(missing([file, mutated])).toBe(true);
    });
});
