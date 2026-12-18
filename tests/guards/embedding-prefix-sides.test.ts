/**
 * Every embedding call names its SIDE — query or passage (2026-12-18).
 *
 * multilingual-e5 is trained with `query: ` before a search and `passage: `
 * before a stored passage, and embeds worse without them. The prefixes are
 * configuration (`AI_EMBED_QUERY_PREFIX` / `AI_EMBED_PASSAGE_PREFIX`), applied
 * by `asEmbeddingQueries` / `asEmbeddingPassages` in
 * `src/app-layer/ai/provider/index.ts`. A new embed call that forgot them would
 * fail nothing: the vectors would come back the right width and simply rank
 * worse, which no test of a single path can see.
 *
 * So the population comes from the files: every file under `src/` or
 * `scripts/` that reaches `getEmbeddingProvider()` and calls `.embed(` must
 * call EXACTLY ONE of the two helpers, and the QUERY side must be retrieval
 * alone — a query prefix on a stored passage puts the corpus in the wrong
 * half of the model's space.
 *
 * The behaviour of each side is executed elsewhere (rag-retrieve,
 * jobs-cron-fanout-wave-7 for embed-chunks, rag-corpus-embedding-guard); this
 * file is the census that makes a fourth path impossible to add silently.
 */
import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

import { blankNonCode } from '../helpers/blank-non-code';
import { collectTrackedFiles } from '../helpers/collect-files';

const ROOT = join(__dirname, '..', '..');

/** Comments and string bodies blanked, so prose naming a call is not one. */
function code(path: string): string {
    return blankNonCode(readFileSync(path, 'utf8'));
}

const REACHES = /\bgetEmbeddingProvider\s*\(/;
const EMBEDS = /\.\s*embed\s*\(/;
const QUERY = /\basEmbeddingQueries\s*\(/;
const PASSAGE = /\basEmbeddingPassages\s*\(/;

/** The helpers' own home: it defines them and embeds nothing. */
const DEFINES = 'src/app-layer/ai/provider/index.ts';

/**
 * Embed calls whose text is neither a query nor a passage, each with its
 * reason. A "no stale entries" test removes the cover when the file stops
 * embedding.
 */
const NEITHER_SIDE: Readonly<Record<string, string>> = {
    'scripts/ai/eval/retrieval-recall.ts':
        'A liveness PROBE: it embeds the word "probe" to learn whether the backend answers, and discards the vector. The questions it measures go through retrieve(), which applies the query prefix.',
};

/** The only file allowed to embed with the QUERY prefix. */
const QUERY_SIDE = ['src/app-layer/ai/rag/retrieve.ts'];

const FILES = collectTrackedFiles({ roots: ['src', 'scripts'], extensions: ['.ts', '.tsx'], floor: 100 }).map(
    (abs) => ({ abs, rel: relative(ROOT, abs).replace(/\\/g, '/') }),
);

const EMBEDDING = FILES.filter(({ abs, rel }) => {
    if (rel === DEFINES) return false;
    const c = code(abs);
    return REACHES.test(c) && EMBEDS.test(c);
});

describe('embedding calls name their side', () => {
    it('prints the population, which is not empty', () => {
        console.log(`[embed-sides] files embedding text: ${EMBEDDING.length}\n[embed-sides]   ${EMBEDDING.map((f) => f.rel).join('\n[embed-sides]   ')}`);
        // retrieval, the embed-chunks job, the corpus ingest, the eval probe.
        expect(EMBEDDING.length).toBeGreaterThanOrEqual(4);
    });

    it('each calls exactly one prefix helper, or is recorded as neither', () => {
        const offenders: string[] = [];
        for (const { abs, rel } of EMBEDDING) {
            if (rel in NEITHER_SIDE) continue;
            const c = code(abs);
            const sides = Number(QUERY.test(c)) + Number(PASSAGE.test(c));
            if (sides !== 1) offenders.push(`${rel} (${sides} sides)`);
        }
        expect(offenders).toEqual([]);
    });

    it('the query prefix is applied by retrieval alone', () => {
        const queryFiles = FILES.filter(({ abs, rel }) => rel !== DEFINES && QUERY.test(code(abs))).map((f) => f.rel);
        expect(queryFiles).toEqual(QUERY_SIDE);
    });

    it('the passage side covers both ingest paths', () => {
        const passageFiles = EMBEDDING.filter(({ abs }) => PASSAGE.test(code(abs))).map((f) => f.rel);
        expect(passageFiles).toEqual(
            expect.arrayContaining(['src/app-layer/jobs/embed-chunks.ts', 'scripts/rag/corpus.ts']),
        );
    });

    it('no stale exemptions', () => {
        const embedding = new Set(EMBEDDING.map((f) => f.rel));
        for (const rel of Object.keys(NEITHER_SIDE)) expect(embedding.has(rel)).toBe(true);
    });

    it('control: the detector sees a call that names no side', () => {
        const c = 'const v = await getEmbeddingProvider().embed({ texts: [q] });';
        expect(REACHES.test(c) && EMBEDS.test(c)).toBe(true);
        expect(QUERY.test(c) || PASSAGE.test(c)).toBe(false);
        expect(QUERY.test('embed({ texts: asEmbeddingQueries([q]) })')).toBe(true);
    });
});
