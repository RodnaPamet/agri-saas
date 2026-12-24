/**
 * `assertEmbeddingBackendConfigured` + the `getEmbeddingProvider` fix
 * in `scripts/rag/corpus.ts` (2026-08-10 production-seed-path work).
 *
 * `ingestGlobalCorpus` used to call `getAiProvider()` — the COMPLETION
 * provider — for embeddings, which #496
 * (docs/implementation-notes/2026-08-07-rag-embedding-provider-split.md)
 * had already fixed everywhere else (`retrieve()`, the `embed-chunks`
 * job) but missed here. On the production VM, where no `AI_*` var is
 * set at all, that meant `AI_BASE_URL` silently defaulted to the zod
 * schema fallback `http://localhost:11434/v1` (nothing listens there
 * in the container) and the failure surfaced as an opaque
 * `ECONNREFUSED` deep inside the OpenAI SDK — never a message naming
 * the actual missing config.
 *
 * This file behaviourally locks in two things a structural guard
 * cannot: (1) `assertEmbeddingBackendConfigured` throws a message
 * naming the exact missing env var(s) and only when NEITHER the
 * dedicated `AI_EMBED_*` pair NOR the `AI_BASE_URL` fallback is set,
 * and (2) `ingestGlobalCorpus` runs that check BEFORE touching Prisma
 * or the network, and calls `getEmbeddingProvider()` (never
 * `getAiProvider()`) once configured.
 */

const ENV_KEYS = ['AI_EMBED_BASE_URL', 'AI_EMBED_API_KEY', 'AI_BASE_URL'] as const;

function snapshotEnv(): Record<string, string | undefined> {
    const snap: Record<string, string | undefined> = {};
    for (const key of ENV_KEYS) snap[key] = process.env[key];
    return snap;
}

function restoreEnv(snap: Record<string, string | undefined>): void {
    for (const key of ENV_KEYS) {
        if (snap[key] === undefined) delete process.env[key];
        else process.env[key] = snap[key];
    }
}

function clearEnv(): void {
    for (const key of ENV_KEYS) delete process.env[key];
}

/**
 * The real passage-prefix helper, loaded lazily so each `doMock` factory below
 * keeps it while doubling only the provider factory. The env mock sets no
 * prefix, so the texts these suites assert on are unchanged; the prefix itself
 * is asserted in tests/unit/embedding-backends.test.ts.
 */
function realPassages(texts: readonly string[]): string[] {
    return jest.requireActual('@/app-layer/ai/provider').asEmbeddingPassages(texts);
}

/** A stored passage identical to `e`, as the seed's own read returns it. */
function storedRow(e: { source: string; sourceRef: string; text: string; language: string }) {
    return { id: 'chunk-old', ...e, cropTags: [], regions: [], bbchStageMin: null, bbchStageMax: null };
}

describe('assertEmbeddingBackendConfigured', () => {
    let snap: Record<string, string | undefined>;

    beforeEach(() => {
        snap = snapshotEnv();
        clearEnv();
        jest.resetModules();
    });

    afterEach(() => {
        restoreEnv(snap);
        jest.resetModules();
    });

    it('throws naming BOTH missing vars when nothing is configured', () => {
        const { assertEmbeddingBackendConfigured } = require('../../scripts/rag/corpus');
        expect(() => assertEmbeddingBackendConfigured()).toThrow(
            /AI_EMBED_BASE_URL and AI_EMBED_API_KEY are not set/,
        );
    });

    it('names only the missing var when one of the AI_EMBED_* pair is set', () => {
        process.env.AI_EMBED_BASE_URL = 'https://embeddings.example.com/v1';
        const { assertEmbeddingBackendConfigured } = require('../../scripts/rag/corpus');
        expect(() => assertEmbeddingBackendConfigured()).toThrow(
            /AI_EMBED_API_KEY is not set/,
        );
        expect(() => assertEmbeddingBackendConfigured()).not.toThrow(/AI_EMBED_BASE_URL is not set/);
    });

    it('does not throw when AI_EMBED_BASE_URL + AI_EMBED_API_KEY are both set', () => {
        process.env.AI_EMBED_BASE_URL = 'https://embeddings.example.com/v1';
        process.env.AI_EMBED_API_KEY = 'embed-key';
        const { assertEmbeddingBackendConfigured } = require('../../scripts/rag/corpus');
        expect(() => assertEmbeddingBackendConfigured()).not.toThrow();
    });

    it('does not throw when only AI_BASE_URL is set (self-hosted Ollama-serves-both fallback)', () => {
        process.env.AI_BASE_URL = 'http://ollama.internal:11434/v1';
        const { assertEmbeddingBackendConfigured } = require('../../scripts/rag/corpus');
        expect(() => assertEmbeddingBackendConfigured()).not.toThrow();
    });
});

describe('ingestGlobalCorpus — embeddings preflight + provider selection', () => {
    let snap: Record<string, string | undefined>;
    const entry = {
        source: 'Agri-SaaS agronomy desk (original)' as const,
        sourceRef: 'unit-test-entry',
        text: 'Овесът е житна култура. Прибирането става при зряло зърно.',
        language: 'bg' as const,
    };

    beforeEach(() => {
        snap = snapshotEnv();
        clearEnv();
        jest.resetModules();
    });

    afterEach(() => {
        restoreEnv(snap);
        jest.resetModules();
        jest.dontMock('@/app-layer/ai/provider');
    });

    it('throws before making any Prisma call when no embeddings backend is configured', async () => {
        const findMany = jest.fn();
        const create = jest.fn();
        const fakePrisma = {
            knowledgeChunk: { findMany, create },
            $executeRaw: jest.fn(),
        };

        const { ingestGlobalCorpus } = require('../../scripts/rag/corpus');
        await expect(ingestGlobalCorpus(fakePrisma, [entry])).rejects.toThrow(
            /RAG corpus ingestion needs an embeddings backend/,
        );
        expect(findMany).not.toHaveBeenCalled();
        expect(create).not.toHaveBeenCalled();
    });

    it('calls getEmbeddingProvider() (never getAiProvider()) once a backend is configured', async () => {
        process.env.AI_EMBED_BASE_URL = 'https://embeddings.example.com/v1';
        process.env.AI_EMBED_API_KEY = 'embed-key';

        // KnowledgeChunk.embedding is `vector(768)` — toVectorLiteral()
        // rejects any other dimensionality (see src/lib/db/embeddings.ts).
        const embed = jest.fn().mockResolvedValue([{ vector: new Array(768).fill(0.01) }]);
        const getAiProvider = jest.fn(() => {
            throw new Error('getAiProvider() must never be called by ingestGlobalCorpus');
        });
        const getEmbeddingProvider = jest.fn(() => ({ embed }));

        jest.doMock('@/app-layer/ai/provider', () => ({
            asEmbeddingPassages: realPassages,
            getAiProvider,
            getEmbeddingProvider,
        }));

        const findMany = jest.fn().mockResolvedValue([]);
        const create = jest.fn().mockResolvedValue([{ id: 'chunk-1', source: entry.source, sourceRef: entry.sourceRef }]);
        const $executeRaw = jest.fn().mockResolvedValue(1);
        const fakePrisma = {
            knowledgeChunk: { findMany, createManyAndReturn: create },
            $executeRaw,
        };

        const { ingestGlobalCorpus } = require('../../scripts/rag/corpus');
        const result = await ingestGlobalCorpus(fakePrisma, [entry]);

        expect(result).toEqual({ created: 1, skipped: 0, updated: 0, removed: 0, backfilled: 0, embedded: true });
        expect(getEmbeddingProvider).toHaveBeenCalledTimes(1);
        expect(getAiProvider).not.toHaveBeenCalled();
        expect(embed).toHaveBeenCalledWith({ texts: [entry.text] });
        expect(create).toHaveBeenCalledTimes(1);
    });

    it('skips an already-present chunk without embedding it again, when a backend IS configured', async () => {
        // Idempotent re-run: nothing new to embed. embed() must not be
        // called for a fully-skipped batch (embed-then-write ordering
        // exists precisely so a config problem is caught before any
        // write — a skip that never reaches that line proves nothing
        // about the guard, so this test only asserts the no-duplicate
        // behaviour; the guard's unconditional placement is covered by
        // the next test).
        const findMany = jest.fn().mockResolvedValue([storedRow(entry)]);
        const create = jest.fn();
        const fakePrisma = {
            knowledgeChunk: { findMany, create },
            $executeRaw: jest.fn(),
            // No chunk of the batch is missing its vector.
            $queryRaw: jest.fn().mockResolvedValue([]),
        };

        process.env.AI_EMBED_BASE_URL = 'https://embeddings.example.com/v1';
        process.env.AI_EMBED_API_KEY = 'embed-key';

        const { ingestGlobalCorpus } = require('../../scripts/rag/corpus');
        const result = await ingestGlobalCorpus(fakePrisma, [entry]);
        expect(result).toEqual({ created: 0, skipped: 1, updated: 0, removed: 0, backfilled: 0, embedded: true });
        expect(create).not.toHaveBeenCalled();
    });

    it('the embeddings preflight is unconditional — it fires even when every entry would ultimately skip', async () => {
        // A future "only check when there's real work" optimisation
        // would be a regression: it would make the failure mode
        // ENVIRONMENT-DEPENDENT (crashes only on a cold catalogue, not
        // once everything happens to already exist), which is exactly
        // the kind of inconsistency this preflight exists to avoid.
        const findMany = jest.fn().mockResolvedValue([storedRow(entry)]);
        const fakePrisma = {
            knowledgeChunk: { findMany, create: jest.fn() },
            $executeRaw: jest.fn(),
        };

        const { ingestGlobalCorpus } = require('../../scripts/rag/corpus');
        await expect(ingestGlobalCorpus(fakePrisma, [entry])).rejects.toThrow(
            /RAG corpus ingestion needs an embeddings backend/,
        );
        expect(findMany).not.toHaveBeenCalled();
    });
});

describe('ingestGlobalCorpus — the explicit keyword-only mode (owner decision 2026-12-18)', () => {
    // Production had no embeddings backend and an EMPTY knowledge base, so
    // every /knowledge/ask retrieved nothing. `keywordOnly` writes the chunks
    // without vectors so the keyword branch can find them; the default mode
    // later fills the vectors in. Neither mode may degrade into the other.
    let snap: Record<string, string | undefined>;
    const entry = {
        source: 'Agri-SaaS agronomy desk (original)' as const,
        sourceRef: 'unit-test-entry',
        text: 'Овесът е житна култура. Прибирането става при зряло зърно.',
        language: 'bg' as const,
    };

    beforeEach(() => {
        snap = snapshotEnv();
        clearEnv();
        jest.resetModules();
    });

    afterEach(() => {
        restoreEnv(snap);
        jest.resetModules();
        jest.dontMock('@/app-layer/ai/provider');
    });

    it('writes the chunks with no backend configured, and never calls an embedder', async () => {
        const getEmbeddingProvider = jest.fn(() => {
            throw new Error('keyword-only must not resolve an embedding provider');
        });
        jest.doMock('@/app-layer/ai/provider', () => ({
            asEmbeddingPassages: realPassages,
            getAiProvider: jest.fn(),
            getEmbeddingProvider,
        }));

        const create = jest.fn().mockResolvedValue({ count: 1 });
        const $executeRaw = jest.fn();
        const $queryRaw = jest.fn();
        const fakePrisma = { knowledgeChunk: { findMany: jest.fn().mockResolvedValue([]), createMany: create }, $executeRaw, $queryRaw };

        const { ingestGlobalCorpus } = require('../../scripts/rag/corpus');
        const result = await ingestGlobalCorpus(fakePrisma, [entry], { keywordOnly: true });

        expect(result).toEqual({ created: 1, skipped: 0, updated: 0, removed: 0, backfilled: 0, embedded: false });
        expect(create).toHaveBeenCalledTimes(1);
        expect(create.mock.calls[0][0].data).toMatchObject([{ tenantId: null, sourceRef: entry.sourceRef, text: entry.text }]);
        expect(getEmbeddingProvider).not.toHaveBeenCalled();
        expect($executeRaw).not.toHaveBeenCalled();
    });

    it('still refuses an unlicensed source in keyword-only mode', async () => {
        const create = jest.fn();
        const fakePrisma = { knowledgeChunk: { findMany: jest.fn().mockResolvedValue([]), create }, $executeRaw: jest.fn(), $queryRaw: jest.fn() };
        const { ingestGlobalCorpus } = require('../../scripts/rag/corpus');
        await expect(
            ingestGlobalCorpus(fakePrisma, [{ ...entry, source: 'Some scraped site' }], { keywordOnly: true }),
        ).rejects.toThrow();
        expect(create).not.toHaveBeenCalled();
    });

    it('the default mode embeds a present chunk that a keyword-only seed left without a vector', async () => {
        process.env.AI_EMBED_BASE_URL = 'https://embeddings.example.com/v1';
        process.env.AI_EMBED_API_KEY = 'embed-key';
        const embed = jest.fn().mockResolvedValue([{ vector: new Array(768).fill(0.02) }]);
        jest.doMock('@/app-layer/ai/provider', () => ({
            asEmbeddingPassages: realPassages,
            getAiProvider: jest.fn(),
            getEmbeddingProvider: jest.fn(() => ({ embed })),
        }));

        const create = jest.fn();
        const $executeRaw = jest.fn().mockResolvedValue(1);
        const $queryRaw = jest.fn().mockResolvedValue([{ id: 'chunk-old', text: entry.text }]);
        const fakePrisma = {
            knowledgeChunk: { findMany: jest.fn().mockResolvedValue([storedRow(entry)]), create },
            $executeRaw,
            $queryRaw,
        };

        const { ingestGlobalCorpus } = require('../../scripts/rag/corpus');
        const result = await ingestGlobalCorpus(fakePrisma, [entry]);

        expect(result).toEqual({ created: 0, skipped: 1, updated: 0, removed: 0, backfilled: 1, embedded: true });
        expect(create).not.toHaveBeenCalled();
        expect(embed).toHaveBeenCalledWith({ texts: [entry.text] });
        expect($executeRaw).toHaveBeenCalledTimes(1);
    });

    it('embeds new and backfilled chunks with the PASSAGE prefix, and stores the text unprefixed (e5, 2026-12-18)', async () => {
        process.env.AI_EMBED_BASE_URL = 'https://embeddings.example.com/v1';
        process.env.AI_EMBED_API_KEY = 'embed-key';
        process.env.AI_EMBED_QUERY_PREFIX = 'query: ';
        process.env.AI_EMBED_PASSAGE_PREFIX = 'passage: ';
        try {
            const embed = jest.fn().mockResolvedValue([
                { vector: new Array(768).fill(0.01) },
                { vector: new Array(768).fill(0.02) },
            ]);
            jest.doMock('@/app-layer/ai/provider', () => ({
                asEmbeddingPassages: realPassages,
                getAiProvider: jest.fn(),
                getEmbeddingProvider: jest.fn(() => ({ embed })),
            }));
            const fresh = { ...entry, sourceRef: `${entry.sourceRef}-new` };
            const create = jest.fn().mockResolvedValue([{ id: 'chunk-new', source: fresh.source, sourceRef: fresh.sourceRef }]);
            const fakePrisma = {
                knowledgeChunk: {
                    findMany: jest.fn().mockResolvedValue([storedRow(entry)]),
                    createManyAndReturn: create,
                },
                $executeRaw: jest.fn().mockResolvedValue(1),
                $queryRaw: jest.fn().mockResolvedValue([{ id: 'chunk-old', text: 'old text' }]),
            };

            const { ingestGlobalCorpus } = require('../../scripts/rag/corpus');
            await ingestGlobalCorpus(fakePrisma, [entry, fresh]);

            expect(embed).toHaveBeenCalledWith({ texts: [`passage: ${fresh.text}`, 'passage: old text'] });
            expect(create.mock.calls[0][0].data[0].text).toBe(fresh.text);
        } finally {
            delete process.env.AI_EMBED_QUERY_PREFIX;
            delete process.env.AI_EMBED_PASSAGE_PREFIX;
        }
    });

    it('the default mode makes no embed call when every present chunk already has a vector', async () => {
        process.env.AI_EMBED_BASE_URL = 'https://embeddings.example.com/v1';
        process.env.AI_EMBED_API_KEY = 'embed-key';
        const embed = jest.fn();
        jest.doMock('@/app-layer/ai/provider', () => ({
            asEmbeddingPassages: realPassages,
            getAiProvider: jest.fn(),
            getEmbeddingProvider: jest.fn(() => ({ embed })),
        }));
        const fakePrisma = {
            knowledgeChunk: { findMany: jest.fn().mockResolvedValue([storedRow(entry)]), create: jest.fn() },
            $executeRaw: jest.fn(),
            $queryRaw: jest.fn().mockResolvedValue([]),
        };
        const { ingestGlobalCorpus } = require('../../scripts/rag/corpus');
        await ingestGlobalCorpus(fakePrisma, [entry]);
        expect(embed).not.toHaveBeenCalled();
    });
});
