/**
 * RAG hybrid retrieve (feat/ai-rag) — merge / dedupe / rank.
 *
 * Fully mocked: the AiProvider.embed() returns a fixed query vector, and
 * the db is a fake whose `$queryRaw` routes to two canned branches by the SQL
 * it is handed — the keyword branch (it carries `ILIKE`) and the vector
 * branch (it carries `<=>`). Asserts:
 *   - vector + keyword hits merge, deduping by id
 *   - a chunk that hits BOTH branches gets a corroboration score bump
 *   - results are ranked by score desc and trimmed to topK
 *   - includeGlobal toggles the NULL-tenant OR filter
 *   - an empty query short-circuits
 *   - retrieval calls getEmbeddingProvider() (NOT getAiProvider()) —
 *     fix/rag-embedding-provider-split
 *   - a failing embed degrades to keyword-only instead of throwing
 */
const mockEmbed = jest.fn();
const mockGetAiProvider = jest.fn();
const mockEmbeddingBackendConfigured = jest.fn(() => true);
jest.mock('@/app-layer/ai/provider', () => {
    // The prefix and cache-identity helpers keep their real behaviour (they
    // read the env mock, where no prefix is set); only the network-facing
    // factory and the configured-ness check are doubles.
    const actual = jest.requireActual('@/app-layer/ai/provider');
    return {
        asEmbeddingQueries: actual.asEmbeddingQueries,
        embeddingCacheIdentity: actual.embeddingCacheIdentity,
        getEmbeddingProvider: () => ({ embed: mockEmbed }),
        getAiProvider: mockGetAiProvider,
        embeddingBackendConfigured: () => mockEmbeddingBackendConfigured(),
    };
});

// The embedding cache keeps its real behaviour (no Redis in a unit run, so
// every read misses); it is wrapped only so a test can say it was not read.
const mockGetCachedEmbedding = jest.fn();
jest.mock('@/lib/cache/ai-cache', () => {
    const actual = jest.requireActual('@/lib/cache/ai-cache');
    return {
        ...actual,
        getCachedEmbedding: (...a: unknown[]) => {
            mockGetCachedEmbedding(...a);
            return actual.getCachedEmbedding(...a);
        },
    };
});

/*
 * The AI spend gate is mocked so this suite measures RETRIEVAL, not billing.
 *
 * It is not optional cosmetics: until #2666 `getLimit` returned null for
 * ENTERPRISE in self-hosted mode, so `assertAiSpendAllowed` early-returned and
 * this suite never reached a budget read. Giving the cap a figure made the real
 * gate run here against no database and silently degraded every vector
 * assertion to keyword-only — 8 failures whose shape (0.2 where 0.7 was
 * expected) named a ranking bug that did not exist.
 *
 * Mocking it is safe because the gate's PRESENCE is held elsewhere, by a
 * population derived from the filesystem:
 * `tests/guards/ai-spend-gate-covers-embeddings.test.ts` requires every file
 * reaching `getEmbeddingProvider().embed()` to call it. What that guard does
 * NOT hold is what happens to a refusal, which is why the two tests at the
 * bottom of this file exist.
 */
const mockAssertAiSpendAllowed = jest.fn();
jest.mock('@/app-layer/ai/budget', () => ({
    assertAiSpendAllowed: (...a: unknown[]) => mockAssertAiSpendAllowed(...a),
}));

const mockLoggerWarn = jest.fn();
const mockLoggerInfo = jest.fn();
jest.mock('@/lib/observability/logger', () => ({
    logger: {
        warn: (...a: unknown[]) => mockLoggerWarn(...a),
        info: (...a: unknown[]) => mockLoggerInfo(...a),
        error: jest.fn(),
        debug: jest.fn(),
    },
}));

// runInTenantContext(ctx, cb) just calls cb with our fake db. Both branches
// are raw SQL since 2026-12-18 (the keyword branch is ranked in the database),
// so `$queryRaw` dispatches on the statement: `keyword` and `vector` are the
// canned branches a test programs.
interface SqlArg {
    sql: string;
    values: unknown[];
}
let fakeDb: {
    knowledgeChunk: { findMany: jest.Mock };
    keyword: jest.Mock;
    vector: jest.Mock;
    $queryRaw: jest.Mock;
};
const isKeywordSql = (q: SqlArg) => /ILIKE/.test(q.sql);
const keywordCall = (i = 0) => fakeDb.keyword.mock.calls[i][0] as SqlArg;
jest.mock('@/lib/db-context', () => ({
    runInTenantContext: (_ctx: unknown, cb: (db: unknown) => unknown) => cb(fakeDb),
}));

// The keyword-only rollback flag (A5). Off unless a test turns it on; the
// lookup is a double so no unit run reaches the flag table.
const mockIsFeatureEnabled = jest.fn();
jest.mock('@/lib/feature-flags', () => ({
    isFeatureEnabled: (...a: unknown[]) => mockIsFeatureEnabled(...a),
    flagsForcedOff: () => process.env.FEATURE_FLAGS_FORCE_OFF === '1',
}));

// Embeddings helper — avoid the 768-dim width check in the unit test.
jest.mock('@/lib/db/embeddings', () => ({
    toVectorLiteral: (v: number[]) => `[${v.join(',')}]`,
    EMBED_DIM: 768,
}));

import {
    QUERY_EMBED_TIMEOUT_MS,
    retrieve,
    resetEmbeddingsNotConfiguredNoteForTests,
} from '@/app-layer/ai/rag/retrieve';
import { keywordTerms, TERM_PREFIX_LENGTH } from '@/app-layer/ai/rag/keyword-terms';
import { codedForbidden } from '@/lib/errors/types';
import { makeRequestContext } from '../helpers/make-context';

beforeEach(() => {
    mockEmbed.mockReset();
    mockGetAiProvider.mockReset();
    mockLoggerWarn.mockReset();
    mockLoggerInfo.mockReset();
    mockGetCachedEmbedding.mockReset();
    mockEmbeddingBackendConfigured.mockReset();
    mockEmbeddingBackendConfigured.mockReturnValue(true);
    mockIsFeatureEnabled.mockReset();
    mockIsFeatureEnabled.mockResolvedValue(false);
    resetEmbeddingsNotConfiguredNoteForTests();
    // mockReset, not clearAllMocks: a rejection installed by one test would
    // otherwise poison every later one in this file.
    mockAssertAiSpendAllowed.mockReset();
    mockAssertAiSpendAllowed.mockResolvedValue({ ok: true });
    mockEmbed.mockResolvedValue([{ text: 'q', vector: [0.1, 0.2] }]);
    const keyword = jest.fn().mockResolvedValue([]);
    const vector = jest.fn().mockResolvedValue([]);
    fakeDb = {
        knowledgeChunk: { findMany: jest.fn().mockResolvedValue([]) },
        keyword,
        vector,
        $queryRaw: jest.fn((q: SqlArg) => (isKeywordSql(q) ? keyword(q) : vector(q))),
    };
});

const ctx = makeRequestContext('READER', { tenantId: 'tenant-1' });

describe('retrieve — hybrid merge', () => {
    it('returns [] (and does not embed) for an empty query', async () => {
        const out = await retrieve(ctx, { query: '   ' });
        expect(out).toEqual([]);
        expect(mockEmbed).not.toHaveBeenCalled();
    });

    it('merges vector + keyword hits and dedupes by id', async () => {
        fakeDb.vector.mockResolvedValueOnce([
            { id: 'v1', source: 'KCC (GODL)', sourceType: 'EXTERNAL', text: 'vector hit', similarity: 0.8 },
        ]);
        fakeDb.keyword.mockResolvedValueOnce([
            { id: 'k1', source: 'Field journal', sourceType: 'JOURNAL', text: 'blight seen', hits: 1 },
        ]);

        const out = await retrieve(ctx, { query: 'blight', topK: 10 });
        // The keyword branch is raw SQL now; the Prisma delegate is not read.
        expect(fakeDb.knowledgeChunk.findMany).not.toHaveBeenCalled();

        const ids = out.map((c) => c.id).sort();
        expect(ids).toEqual(['k1', 'v1']);
        // Vector hit outranks the keyword-only floor.
        expect(out[0].id).toBe('v1');
    });

    it('bumps the score of a chunk that hits BOTH branches', async () => {
        fakeDb.vector.mockResolvedValueOnce([
            { id: 'dup', source: 'KCC (GODL)', sourceType: 'EXTERNAL', text: 'both', similarity: 0.5 },
        ]);
        fakeDb.keyword.mockResolvedValueOnce([
            { id: 'dup', source: 'KCC (GODL)', sourceType: 'EXTERNAL', text: 'both', hits: 1 },
        ]);

        const out = await retrieve(ctx, { query: 'both', topK: 10 });
        expect(out).toHaveLength(1);
        // 0.5 (vector) + 0.05 (every word of the question found) = 0.55.
        expect(out[0].score).toBeCloseTo(0.55, 5);
    });

    it('ranks by score desc and trims to topK', async () => {
        fakeDb.vector.mockResolvedValueOnce([
            { id: 'a', source: 's', sourceType: 'EXTERNAL', text: 'a', similarity: 0.9 },
            { id: 'b', source: 's', sourceType: 'EXTERNAL', text: 'b', similarity: 0.7 },
            { id: 'c', source: 's', sourceType: 'EXTERNAL', text: 'c', similarity: 0.3 },
        ]);
        const out = await retrieve(ctx, { query: 'x', topK: 2 });
        expect(out.map((c) => c.id)).toEqual(['a', 'b']);
    });

    it('keyword branch filters tenant + global OR when includeGlobal (default)', async () => {
        await retrieve(ctx, { query: 'blight' });
        const q = keywordCall();
        expect(q.sql).toMatch(/\("tenantId" = \? OR "tenantId" IS NULL\)/);
        expect(q.values).toContain('tenant-1');
    });

    it('keyword branch filters tenant only when includeGlobal=false', async () => {
        await retrieve(ctx, { query: 'blight', includeGlobal: false });
        const q = keywordCall();
        expect(q.sql).toMatch(/"tenantId" = \?/);
        // Only the tenant term: a passage of no article is `"articleId" IS NULL`.
        expect(q.sql).not.toMatch(/"tenantId" IS NULL/);
        expect(q.values).toContain('tenant-1');
    });

    it('never calls getAiProvider() — embeddings resolve via getEmbeddingProvider() only', async () => {
        await retrieve(ctx, { query: 'x' });
        expect(mockGetAiProvider).not.toHaveBeenCalled();
    });
});

/*
 * ─── Places reserved for chunks with no vector yet (2026-12-24) ───
 *
 * A keyword-only hit scores at most 0.35, a vector hit far more, so a chunk
 * still waiting for its vector was never returned once `topK` others had one.
 */
describe('retrieve — places reserved for chunks with no vector', () => {
    const vectorHit = (i: number) => ({
        id: `v${i}`, source: 's', sourceType: 'EXTERNAL', text: 't', language: 'bg', similarity: 0.9 - i * 0.01,
    });
    const keywordHit = (id: string, embedded: boolean, hits: number) => ({
        id, source: 's', sourceType: 'KB', text: 't', language: 'bg', embedded, hits,
    });
    const run = async (keyword: unknown[], topK?: number) => {
        fakeDb.vector.mockResolvedValueOnce(Array.from({ length: 12 }, (_, i) => vectorHit(i)));
        fakeDb.keyword.mockResolvedValueOnce(keyword);
        // Four terms, so `hits` of 4, 2 and 1 are all, half and a quarter.
        return (await retrieve(ctx, { query: 'alpha bravo cedar delta', topK })).map((c) => c.id);
    };

    it('keeps at most two places, for the strongest', async () => {
        expect(await run([keywordHit('n4', false, 4), keywordHit('n3', false, 3), keywordHit('n2', false, 2)]))
            .toEqual(['v0', 'v1', 'v2', 'v3', 'n4', 'n3']);
    });

    it('keeps none for a chunk holding under half of the words', async () => {
        expect(await run([keywordHit('n1', false, 1)])).toEqual(['v0', 'v1', 'v2', 'v3', 'v4', 'v5']);
    });

    it('changes nothing when every chunk has a vector', async () => {
        // Below the best six by score, and holding every word: exactly what it
        // was before the places existed.
        expect(await run([keywordHit('far', true, 4)])).toEqual(['v0', 'v1', 'v2', 'v3', 'v4', 'v5']);
    });

    it('keeps one of three places, and none of two', async () => {
        expect(await run([keywordHit('n4', false, 4), keywordHit('n3', false, 3)], 3)).toEqual(['v0', 'v1', 'n4']);
        expect(await run([keywordHit('n4', false, 4)], 2)).toEqual(['v0', 'v1']);
    });
});

// ─── Language-aware ranking (S7, KB agronomy structure PR) ───

describe('retrieve — language-aware ranking', () => {
    it('defaults to preferring Bulgarian (bg) when no language is given', async () => {
        fakeDb.vector.mockResolvedValueOnce([
            { id: 'en', source: 's', sourceType: 'EXTERNAL', text: 'en', language: 'en', similarity: 0.6 },
            { id: 'bg', source: 's', sourceType: 'EXTERNAL', text: 'bg', language: 'bg', similarity: 0.6 },
        ]);
        const out = await retrieve(ctx, { query: 'x', topK: 2 });
        // Equal similarity, but the bg chunk gets the language bonus.
        expect(out.map((c) => c.id)).toEqual(['bg', 'en']);
        expect(out[0].score).toBeGreaterThan(out[1].score);
    });

    it('never excludes another-language chunk — falls back instead of returning nothing', async () => {
        fakeDb.vector.mockResolvedValueOnce([
            { id: 'en', source: 's', sourceType: 'EXTERNAL', text: 'en only', language: 'en', similarity: 0.7 },
        ]);
        const out = await retrieve(ctx, { query: 'x', topK: 5 });
        expect(out.map((c) => c.id)).toEqual(['en']);
    });

    it('an explicit language preference overrides the bg default', async () => {
        fakeDb.vector.mockResolvedValueOnce([
            { id: 'en', source: 's', sourceType: 'EXTERNAL', text: 'en', language: 'en', similarity: 0.6 },
            { id: 'bg', source: 's', sourceType: 'EXTERNAL', text: 'bg', language: 'bg', similarity: 0.6 },
        ]);
        const out = await retrieve(ctx, { query: 'x', topK: 2, language: 'en' });
        expect(out.map((c) => c.id)).toEqual(['en', 'bg']);
    });

    it('language: null disables the preference — equal similarity ties stay in similarity order', async () => {
        fakeDb.vector.mockResolvedValueOnce([
            { id: 'en', source: 's', sourceType: 'EXTERNAL', text: 'en', language: 'en', similarity: 0.6 },
            { id: 'bg', source: 's', sourceType: 'EXTERNAL', text: 'bg', language: 'bg', similarity: 0.6 },
        ]);
        const out = await retrieve(ctx, { query: 'x', topK: 2, language: null });
        expect(out[0].score).toBeCloseTo(out[1].score, 5);
    });

    it('a chunk with no stamped language gets no bonus but is never excluded', async () => {
        fakeDb.vector.mockResolvedValueOnce([
            { id: 'unk', source: 's', sourceType: 'EXTERNAL', text: 'unknown language', language: null, similarity: 0.6 },
        ]);
        const out = await retrieve(ctx, { query: 'x', topK: 5 });
        expect(out.map((c) => c.id)).toEqual(['unk']);
        expect(out[0].score).toBeCloseTo(0.6, 5);
    });

    it('exposes the stamped language on every returned chunk', async () => {
        fakeDb.vector.mockResolvedValueOnce([
            { id: 'bg', source: 's', sourceType: 'EXTERNAL', text: 'bg', language: 'bg', similarity: 0.6 },
        ]);
        const out = await retrieve(ctx, { query: 'x' });
        expect(out[0].language).toBe('bg');
    });
});

// ─── Graceful degradation — embeddings unavailable ───
//
// fix/rag-embedding-provider-split: when the embedding provider is
// unreachable/unconfigured (e.g. AI_BASE_URL default with nothing
// listening), retrieve() must degrade to the keyword branch alone
// rather than throwing — a lexical-only answer beats a 500.

describe('retrieve — degrades to keyword-only when embeddings are unavailable', () => {
    it('does not throw when embed() rejects, and still returns keyword hits', async () => {
        mockEmbed.mockRejectedValueOnce(new Error('connect ECONNREFUSED 127.0.0.1:11434'));
        fakeDb.keyword.mockResolvedValueOnce([
            { id: 'k1', source: 'Field journal', sourceType: 'JOURNAL', text: 'blight seen', hits: 1 },
        ]);

        const out = await retrieve(ctx, { query: 'blight' });

        expect(out).toEqual([
            { id: 'k1', source: 'Field journal', sourceType: 'JOURNAL', text: 'blight seen', language: null, score: 0.05 },
        ]);
        // The vector branch never ran a raw query; the keyword branch did.
        expect(fakeDb.vector).not.toHaveBeenCalled();
        expect(fakeDb.keyword).toHaveBeenCalledTimes(1);
    });

    it('logs the degradation via logger.warn (never console)', async () => {
        mockEmbed.mockRejectedValueOnce(new Error('connect ECONNREFUSED 127.0.0.1:11434'));

        await retrieve(ctx, { query: 'blight' });

        expect(mockLoggerWarn).toHaveBeenCalledTimes(1);
        expect(mockLoggerWarn.mock.calls[0][0]).toMatch(/keyword-only/i);
    });

    /*
     * The question path waits on the query embedding. With the self-hosted
     * embedding server in production (2026-12-21), a hung server must cost a
     * question at most QUERY_EMBED_TIMEOUT_MS, never the SDK's default of 10
     * minutes and 2 retries. The deadline is asked for here; the provider turns
     * it into one bounded request (embedding-backends.test.ts).
     */
    it('gives the query embedding a short deadline', async () => {
        await retrieve(ctx, { query: 'blight' });

        expect(QUERY_EMBED_TIMEOUT_MS).toBe(3_000);
        expect(mockEmbed.mock.calls[0][0]).toMatchObject({ timeoutMs: QUERY_EMBED_TIMEOUT_MS });
    });

    it('answers from the keyword branch when the query embedding times out', async () => {
        const { APIConnectionTimeoutError } = jest.requireActual<typeof import('openai')>('openai');
        mockEmbed.mockRejectedValueOnce(new APIConnectionTimeoutError());
        fakeDb.keyword.mockResolvedValueOnce([
            { id: 'k1', source: 'Field journal', sourceType: 'JOURNAL', text: 'blight seen', hits: 1 },
        ]);

        const out = await retrieve(ctx, { query: 'blight' });

        expect(out.map((c) => c.id)).toEqual(['k1']);
        expect(fakeDb.vector).not.toHaveBeenCalled();
        expect(mockLoggerWarn).toHaveBeenCalledTimes(1);
    });

    it('returns [] (not a throw) when embeddings fail AND there is no keyword hit either', async () => {
        mockEmbed.mockRejectedValueOnce(new Error('timeout'));
        const out = await retrieve(ctx, { query: 'no matches anywhere' });
        expect(out).toEqual([]);
    });
});

/*
 * ─── No embedding backend configured: the call is skipped (2026-12-18) ───
 *
 * Production ran with no embedding backend, so every question dialled the
 * built-in localhost default, failed after about 1.3 s, logged a WARN blaming
 * an embedding backend nobody had configured, and was answered by the keyword
 * branch anyway. The owner decided the call is not attempted at all.
 *
 * Each case pairs the skip with what must survive it: the keyword branch still
 * answers, and a CONFIGURED backend that fails still degrades with its WARN
 * (the describe block above).
 */
describe('retrieve — no embedding backend configured', () => {
    beforeEach(() => {
        mockEmbeddingBackendConfigured.mockReturnValue(false);
    });

    it('does not read the cache, check the spend gate or call embed()', async () => {
        await retrieve(ctx, { query: 'blight' });

        expect(mockGetCachedEmbedding).not.toHaveBeenCalled();
        expect(mockAssertAiSpendAllowed).not.toHaveBeenCalled();
        expect(mockEmbed).not.toHaveBeenCalled();
    });

    it('still answers from the keyword branch, and never issues the vector SQL', async () => {
        fakeDb.keyword.mockResolvedValueOnce([
            { id: 'k1', source: 'Field journal', sourceType: 'JOURNAL', text: 'blight seen', hits: 1 },
        ]);

        const out = await retrieve(ctx, { query: 'blight' });

        expect(out.map((c) => c.id)).toEqual(['k1']);
        expect(fakeDb.keyword).toHaveBeenCalledTimes(1);
        expect(fakeDb.vector).not.toHaveBeenCalled();
    });

    it('logs no WARN, and says why once per process rather than once per question', async () => {
        await retrieve(ctx, { query: 'blight' });
        await retrieve(ctx, { query: 'rust on wheat' });

        expect(mockLoggerWarn).not.toHaveBeenCalled();
        const notes = mockLoggerInfo.mock.calls.filter(([m]) => /embeddings not configured/.test(String(m)));
        expect(notes).toHaveLength(1);
    });

    it('control: with a backend configured, the same question does embed', async () => {
        mockEmbeddingBackendConfigured.mockReturnValue(true);

        await retrieve(ctx, { query: 'blight' });

        expect(mockGetCachedEmbedding).toHaveBeenCalledTimes(1);
        expect(mockEmbed).toHaveBeenCalledTimes(1);
    });
});

/*
 * ─── The keyword-only rollback flag (A5, owner decision 2026-12-22) ───
 *
 * With a backend configured, `ai.keyword-only-retrieval` ON makes retrieval
 * behave as if none were: no cache read, no spend check, no embed call, the
 * keyword branch alone. A lookup that throws reads as OFF, so a broken flag
 * table never changes how questions are ranked.
 */
describe('retrieve — the keyword-only flag', () => {
    it('ON: no cache read, spend check or embed call, and only the keyword SQL runs', async () => {
        mockIsFeatureEnabled.mockResolvedValue(true);
        fakeDb.keyword.mockResolvedValueOnce([
            { id: 'k1', source: 'Field journal', sourceType: 'JOURNAL', text: 'blight seen', hits: 1 },
        ]);

        const out = await retrieve(ctx, { query: 'blight' });

        expect(mockIsFeatureEnabled).toHaveBeenCalledWith('ai.keyword-only-retrieval', null);
        expect(mockGetCachedEmbedding).not.toHaveBeenCalled();
        expect(mockAssertAiSpendAllowed).not.toHaveBeenCalled();
        expect(mockEmbed).not.toHaveBeenCalled();
        expect(fakeDb.vector).not.toHaveBeenCalled();
        expect(out.map((c) => c.id)).toEqual(['k1']);
    });

    it('ON: says so once per process, with no WARN', async () => {
        mockIsFeatureEnabled.mockResolvedValue(true);

        await retrieve(ctx, { query: 'blight' });
        await retrieve(ctx, { query: 'rust on wheat' });

        expect(mockLoggerWarn).not.toHaveBeenCalled();
        const notes = mockLoggerInfo.mock.calls.filter(([m]) => /keyword-only flag on/.test(String(m)));
        expect(notes).toHaveLength(1);
    });

    it('OFF: the vector branch runs as before', async () => {
        await retrieve(ctx, { query: 'blight' });

        expect(mockEmbed).toHaveBeenCalledTimes(1);
        expect(fakeDb.vector).toHaveBeenCalledTimes(1);
    });

    it('a lookup that throws reads as OFF: vectors stay on, with a WARN', async () => {
        mockIsFeatureEnabled.mockRejectedValue(new Error('flag table unreachable'));

        await retrieve(ctx, { query: 'blight' });

        expect(mockEmbed).toHaveBeenCalledTimes(1);
        expect(fakeDb.vector).toHaveBeenCalledTimes(1);
        expect(mockLoggerWarn.mock.calls.some(([m]) => /keyword-only flag unreadable/.test(String(m)))).toBe(true);
    });

    /*
     * The flag is inverted: ON is the simpler path. Under the kill switch every
     * flag reads off, so read plainly it would switch a rolled-back vector
     * branch back ON in the middle of an incident.
     */
    it('the global kill switch selects keyword-only too', async () => {
        process.env.FEATURE_FLAGS_FORCE_OFF = '1';
        try {
            await retrieve(ctx, { query: 'blight' });
        } finally {
            delete process.env.FEATURE_FLAGS_FORCE_OFF;
        }
        expect(mockEmbed).not.toHaveBeenCalled();
        expect(fakeDb.vector).not.toHaveBeenCalled();
        expect(fakeDb.keyword).toHaveBeenCalledTimes(1);
    });

    it('is not asked when no backend is configured (nothing to roll back)', async () => {
        mockEmbeddingBackendConfigured.mockReturnValue(false);

        await retrieve(ctx, { query: 'blight' });

        expect(mockIsFeatureEnabled).not.toHaveBeenCalled();
    });
});

/*
 * ─── The QUERY side of the e5 prefix rule (2026-12-18) ───
 *
 * multilingual-e5 is trained with `query: ` on a search and `passage: ` on a
 * stored passage. Retrieval embeds a QUERY, so it must carry the query prefix
 * and never the passage one; and the cache must be keyed by the identity that
 * includes the prefix, never by the bare model name.
 */
describe('retrieve — embedding prefixes', () => {
    const saved = { q: process.env.AI_EMBED_QUERY_PREFIX, p: process.env.AI_EMBED_PASSAGE_PREFIX };
    afterEach(() => {
        if (saved.q === undefined) delete process.env.AI_EMBED_QUERY_PREFIX;
        else process.env.AI_EMBED_QUERY_PREFIX = saved.q;
        if (saved.p === undefined) delete process.env.AI_EMBED_PASSAGE_PREFIX;
        else process.env.AI_EMBED_PASSAGE_PREFIX = saved.p;
    });

    it('embeds the question with the query prefix and not the passage prefix', async () => {
        process.env.AI_EMBED_QUERY_PREFIX = 'query: ';
        process.env.AI_EMBED_PASSAGE_PREFIX = 'passage: ';

        await retrieve(ctx, { query: 'листни въшки по пшеницата' });

        expect(mockEmbed).toHaveBeenCalledWith({
            texts: ['query: листни въшки по пшеницата'],
            timeoutMs: QUERY_EMBED_TIMEOUT_MS,
        });
    });

    it('sends the question unchanged when no prefix is configured', async () => {
        delete process.env.AI_EMBED_QUERY_PREFIX;
        process.env.AI_EMBED_PASSAGE_PREFIX = 'passage: ';

        await retrieve(ctx, { query: 'blight' });

        expect(mockEmbed).toHaveBeenCalledWith({ texts: ['blight'], timeoutMs: QUERY_EMBED_TIMEOUT_MS });
    });

    it('reads the cache under the identity carrying the prefix, with the bare question as the text', async () => {
        process.env.AI_EMBED_QUERY_PREFIX = 'query: ';

        await retrieve(ctx, { query: 'blight' });

        expect(mockGetCachedEmbedding).toHaveBeenCalledTimes(1);
        const [identity, text] = mockGetCachedEmbedding.mock.calls[0];
        expect(identity).toMatchObject({ queryPrefix: 'query: ' });
        expect(text).toBe('blight');
    });
});

/*
 * ─── A policy refusal is NOT a provider outage (#2666) ───
 *
 * The handler above exists for an unconfigured or unreachable embedding
 * backend. The AI spend gate is called INSIDE it, so until #2666 a budget
 * refusal was caught by it and reported as `embedding provider unavailable`.
 *
 * Nobody noticed because the gate could not refuse: `getLimit` returned null
 * for ENTERPRISE in self-hosted mode, so `assertAiBudget` early-returned on
 * every self-hosted install — which is every install that ships. Giving the
 * cap a figure made the path reachable and the swallowing live.
 *
 * Two costs, and the second is the expensive one. A farm over its ceiling gets
 * quietly worse answers — keyword-only retrieval — instead of being told. And
 * the log line is FALSE in the direction that wastes an operator's day: it
 * names an embedding backend that is working perfectly.
 *
 * These two tests are a PAIR and neither is sufficient. The first alone passes
 * for a `retrieve` that stopped degrading at all (a 500 on every unreachable
 * backend, which is what the handler was written to prevent); the second alone
 * passes for the swallowing this fixes. The property is the SPLIT.
 */
describe('retrieve — a spend refusal propagates, a provider failure degrades', () => {
    const ctx = makeRequestContext();

    it('PROPAGATES an AI_BUDGET_EXCEEDED refusal instead of degrading', async () => {
        mockAssertAiSpendAllowed.mockRejectedValueOnce(
            codedForbidden('AI_BUDGET_EXCEEDED', 'Monthly AI budget exhausted.'),
        );
        fakeDb.keyword.mockResolvedValueOnce([
            { id: 'k1', source: 's', sourceType: 'EXTERNAL', text: 'blight', hits: 1 },
        ]);

        await expect(retrieve(ctx, { query: 'blight' })).rejects.toMatchObject({
            code: 'AI_BUDGET_EXCEEDED',
        });

        // And it must not have been reported as a provider problem — the log
        // line is what would send an operator to the wrong system.
        expect(mockLoggerWarn).not.toHaveBeenCalled();
        // A keyword hit was available. Returning it would be the defect:
        // a degraded answer the caller cannot tell from a complete one.
        expect(mockEmbed).not.toHaveBeenCalled();
    });

    it('still degrades for a genuine provider failure — the handler keeps its job', async () => {
        mockEmbed.mockRejectedValueOnce(new Error('connect ECONNREFUSED 127.0.0.1:11434'));
        fakeDb.keyword.mockResolvedValueOnce([
            { id: 'k1', source: 's', sourceType: 'EXTERNAL', text: 'blight', hits: 1 },
        ]);

        const out = await retrieve(ctx, { query: 'blight' });

        expect(out.map((c) => c.id)).toEqual(['k1']);
        expect(mockLoggerWarn).toHaveBeenCalledTimes(1);
        expect(mockLoggerWarn.mock.calls[0][0]).toMatch(/keyword-only/i);
    });
});

/*
 * ─── The keyword branch is tokenised (roadmap A4, owner decision 2026-12-18) ───
 *
 * It matched the whole question as one substring until then, so a natural
 * question found nothing: keyword-only recall@5 was 0.000 over the 44
 * retrieval-recall questions. These pin the new shape: one query, an OR of
 * the question's content words, ranked by how many a chunk holds, bounded.
 */
describe('retrieve — tokenised keyword branch', () => {
    it('matches ANY of the question\'s content words, not the whole question', async () => {
        mockEmbed.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
        await retrieve(ctx, { query: 'Кога да пръскам пшеницата срещу ръжда?' });

        const q = keywordCall();
        // One ILIKE per term in the match count and one in the OR filter.
        // "Кога", "срещу" (stop words) and "да" (too short) are dropped; long
        // words are cut to their prefix.
        const patterns = q.values.filter((v): v is string => typeof v === 'string' && v.startsWith('%'));
        expect(new Set(patterns)).toEqual(new Set(['%пръск%', '%пшени%', '%ръжда%']));
        expect(patterns).toHaveLength(6);
        expect(q.sql).toMatch(/ILIKE \? OR "text" ILIKE/);
        // Never the whole question as a single pattern.
        expect(q.values).not.toContain('%Кога да пръскам пшеницата срещу ръжда?%');
    });

    it('is ranked in the database by match count, and bounded', async () => {
        await retrieve(ctx, { query: 'blight rust', topK: 3 });
        const q = keywordCall();
        expect(q.sql).toMatch(/ORDER BY "hits" DESC, length\("text"\) ASC, "id" ASC/);
        // LIMIT is topK × 4 (the keyword overfetch), the last bound value.
        expect(q.sql).toMatch(/LIMIT \?\s*$/);
        expect(q.values[q.values.length - 1]).toBe(12);
    });

    it('scores a keyword-only hit by the share of terms it holds', async () => {
        mockEmbed.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
        fakeDb.keyword.mockResolvedValueOnce([
            { id: 'one', source: 's', sourceType: 'EXTERNAL', text: 'blight', language: 'en', hits: 1 },
            { id: 'two', source: 's', sourceType: 'EXTERNAL', text: 'blight rust', language: 'en', hits: 2 },
        ]);
        const out = await retrieve(ctx, { query: 'blight rust', topK: 5, language: null });
        expect(out.map((c) => c.id)).toEqual(['two', 'one']);
        expect(out[0].score).toBeCloseTo(0.05, 5);
        expect(out[1].score).toBeCloseTo(0.025, 5);
    });

    it('bumps a vector hit by the keyword share, not a flat amount', async () => {
        fakeDb.vector.mockResolvedValueOnce([
            { id: 'v', source: 's', sourceType: 'EXTERNAL', text: 'blight', language: null, similarity: 0.5 },
        ]);
        fakeDb.keyword.mockResolvedValueOnce([
            { id: 'v', source: 's', sourceType: 'EXTERNAL', text: 'blight', language: null, hits: 1 },
        ]);
        const out = await retrieve(ctx, { query: 'blight rust' });
        expect(out[0].score).toBeCloseTo(0.525, 5);
    });

    it('a question of stop words reads nothing from the keyword branch — never the whole table', async () => {
        mockEmbed.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
        const out = await retrieve(ctx, { query: 'Какво трябва да е това?' });
        expect(out).toEqual([]);
        expect(fakeDb.keyword).not.toHaveBeenCalled();
        expect(fakeDb.knowledgeChunk.findMany).not.toHaveBeenCalled();
    });
});

/*
 * ─── onBranch is a MEASUREMENT seam (2026-12-24) ───
 *
 * A failed query embedding is only a log line, so the evals learn from
 * `retrieve()` itself which branches a question ran.
 */
describe('retrieve — onBranch (measurement only)', () => {
    const branchOf = async () => {
        const onBranch = jest.fn();
        await retrieve(ctx, { query: 'blight', onBranch });
        expect(onBranch).toHaveBeenCalledTimes(1);
        return onBranch.mock.calls[0][0];
    };

    it('says hybrid with a query vector, and keyword whenever there is none', async () => {
        expect(await branchOf()).toBe('hybrid');
        mockEmbed.mockRejectedValueOnce(new Error('timeout'));
        expect(await branchOf()).toBe('keyword');
        mockIsFeatureEnabled.mockResolvedValue(true);
        expect(await branchOf()).toBe('keyword');
        mockIsFeatureEnabled.mockResolvedValue(false);
        mockEmbeddingBackendConfigured.mockReturnValue(false);
        expect(await branchOf()).toBe('keyword');
    });
});

/*
 * ─── keywordPrefixLength is a MEASUREMENT seam (holdout, 2026-12-18) ───
 *
 * The retrieval-recall eval passes it to compare prefix lengths in one
 * process; no product caller does. Absent, the keyword branch must issue
 * exactly the statement it issued before the option existed.
 */
describe('retrieve — keywordPrefixLength (measurement only)', () => {
    const question = 'Кога да пръскам пшеницата срещу ръжда?';
    const patternsOf = (q: SqlArg) =>
        q.values.filter((v): v is string => typeof v === 'string' && v.startsWith('%'));

    it('absent, the patterns are keywordTerms(query) at the production prefix', async () => {
        await retrieve(ctx, { query: question });
        const expected = keywordTerms(question).map((t) => `%${t}%`);
        expect(new Set(patternsOf(keywordCall()))).toEqual(new Set(expected));
        // Positive control: the production prefix cuts this question's long words.
        expect(expected).toContain('%пшени%');
    });

    it('absent is byte-identical to naming the production prefix explicitly', async () => {
        await retrieve(ctx, { query: question });
        await retrieve(ctx, { query: question, keywordPrefixLength: TERM_PREFIX_LENGTH });
        const [a, b] = [keywordCall(0), keywordCall(1)];
        expect(b.sql).toBe(a.sql);
        expect(b.values).toEqual(a.values);
    });

    it('a different length reaches the keyword branch (null: no cut)', async () => {
        await retrieve(ctx, { query: question, keywordPrefixLength: null });
        const patterns = patternsOf(keywordCall());
        expect(patterns).toContain('%пшеницата%');
        expect(patterns).not.toContain('%пшени%');
    });
});
