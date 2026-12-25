/**
 * The two embedding backends the owner wants measured against each other
 * (2026-12-18): self-hosted multilingual-e5-base behind HuggingFace TEI, and
 * OpenAI's text-embedding-3-small asked for 768 dimensions.
 *
 * Fake transport only — the `openai` SDK is mocked, so nothing here reaches a
 * network. What this holds:
 *
 *   - `AI_EMBED_BACKEND=openai` and `=tei` resolve to backends that EMBED
 *     (the gate), and a hosted OpenAI URL without the explicit value still
 *     resolves to the conservative catch-all, exactly as before;
 *   - `dimensions` is sent to OpenAI and to no other backend, derived over the
 *     whole capability map so a backend added later is covered;
 *   - a response of the wrong width (1536, what text-embedding-3-small gives
 *     unasked) throws, from the provider and from the column helper;
 *   - the five pre-existing backends' capabilities did not move, and the
 *     completion enum does not admit either new value;
 *   - the prefix helpers apply the configured prefix to their own side only.
 *
 * The SIDES (retrieval gets the query prefix, every ingest path the passage
 * prefix) are asserted where each path is exercised: rag-retrieve,
 * jobs-cron-fanout-wave-7 (embed-chunks) and rag-corpus-embedding-guard — and
 * structurally by tests/guards/embedding-prefix-sides.test.ts.
 */
const mockEmbeddingsCreate = jest.fn();

jest.mock('openai', () => {
    class MockOpenAI {
        chat = { completions: { create: jest.fn() } };
        models = { list: jest.fn() };
        embeddings = { create: mockEmbeddingsCreate };
    }
    return { __esModule: true, default: MockOpenAI, OpenAI: MockOpenAI };
});

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
    AiProviderError,
    CAPABILITIES,
    EMBED_BATCH_MAX,
    OpenAiCompatibleProvider,
    sendsEmbedDimensions,
} from '@/app-layer/ai/provider/openai-compatible-provider';
import {
    asEmbeddingPassages,
    asEmbeddingQueries,
    embeddingCacheIdentity,
    getEmbeddingProvider,
    withEmbeddingPrefix,
} from '@/app-layer/ai/provider';
import type { AiBackend } from '@/app-layer/ai/provider/types';
import { EMBED_DIM, toVectorLiteral } from '@/lib/db/embeddings';

const ENV_KEYS = [
    'AI_EMBED_BACKEND',
    'AI_EMBED_BASE_URL',
    'AI_EMBED_API_KEY',
    'AI_EMBED_MODEL',
    'AI_EMBED_QUERY_PREFIX',
    'AI_EMBED_PASSAGE_PREFIX',
    'AI_EMBED_REVISION',
] as const;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
    mockEmbeddingsCreate.mockReset();
    for (const k of ENV_KEYS) {
        saved[k] = process.env[k];
        delete process.env[k];
    }
});
afterEach(() => {
    for (const k of ENV_KEYS) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
    }
});

/** A fake `/embeddings` answer: one vector of `width` per input. */
function answer(count: number, width: number) {
    return {
        data: Array.from({ length: count }, (_, index) => ({ index, embedding: new Array(width).fill(0.01) })),
    };
}

/** The body the provider handed the SDK. */
function sentBody(): Record<string, unknown> {
    expect(mockEmbeddingsCreate).toHaveBeenCalledTimes(1);
    return mockEmbeddingsCreate.mock.calls[0][0] as Record<string, unknown>;
}

function configureOpenAi(): void {
    process.env.AI_EMBED_BACKEND = 'openai';
    process.env.AI_EMBED_BASE_URL = 'https://api.openai.com/v1';
    process.env.AI_EMBED_API_KEY = 'sk-test-not-real'; // pragma: allowlist secret — a fake-transport placeholder, never sent anywhere
    process.env.AI_EMBED_MODEL = 'text-embedding-3-small';
}

function configureTei(): void {
    process.env.AI_EMBED_BACKEND = 'tei';
    process.env.AI_EMBED_BASE_URL = 'http://tei:80/v1';
    process.env.AI_EMBED_API_KEY = 'tei';
    process.env.AI_EMBED_MODEL = 'intfloat/multilingual-e5-base';
}

describe('AI_EMBED_BACKEND=openai — text-embedding-3-small at 768', () => {
    it('resolves to a backend that embeds, and asks OpenAI for 768 dimensions', async () => {
        configureOpenAi();
        mockEmbeddingsCreate.mockResolvedValueOnce(answer(1, EMBED_DIM));

        const provider = getEmbeddingProvider();
        expect(provider.backend).toBe('openai');
        const [out] = await provider.embed({ texts: ['пшеница'] });

        expect(out.vector).toHaveLength(EMBED_DIM);
        expect(sentBody()).toEqual({
            model: 'text-embedding-3-small',
            input: ['пшеница'],
            encoding_format: 'float',
            dimensions: 768,
        });
    });

    it('throws on a 1536-wide answer (what the model returns unasked), from the provider', async () => {
        configureOpenAi();
        mockEmbeddingsCreate.mockResolvedValueOnce(answer(1, 1536));

        const err = await getEmbeddingProvider()
            .embed({ texts: ['x'] })
            .catch((e: unknown) => e);
        expect(err).toBeInstanceOf(AiProviderError);
        expect(String((err as Error).message)).toMatch(/1536 dimensions, expected 768/);
    });

    it('a hosted OpenAI URL WITHOUT the explicit value is still the conservative catch-all, which refuses to embed', async () => {
        // Nothing is inferred from api.openai.com: inference would also have
        // moved the COMPLETION path's capabilities for anyone pointing
        // AI_BASE_URL there. The explicit value is the only way in.
        configureOpenAi();
        delete process.env.AI_EMBED_BACKEND;

        const provider = getEmbeddingProvider();
        expect(provider.backend).toBe('openai-compatible');
        await expect(provider.embed({ texts: ['x'] })).rejects.toBeInstanceOf(AiProviderError);
        expect(mockEmbeddingsCreate).not.toHaveBeenCalled();
    });
});

describe('AI_EMBED_BACKEND=tei — multilingual-e5-base behind Text Embeddings Inference', () => {
    it('resolves to a backend that embeds, and sends no `dimensions` key at all', async () => {
        configureTei();
        mockEmbeddingsCreate.mockResolvedValueOnce(answer(2, EMBED_DIM));

        const provider = getEmbeddingProvider();
        expect(provider.backend).toBe('tei');
        const out = await provider.embed({ texts: ['a', 'b'] });

        expect(out).toHaveLength(2);
        const body = sentBody();
        expect(body).toEqual({
            model: 'intfloat/multilingual-e5-base',
            input: ['a', 'b'],
            encoding_format: 'float',
        });
        expect('dimensions' in body).toBe(false);
    });

    it('throws on a wrong-width answer (a model of another size behind the same URL)', async () => {
        configureTei();
        mockEmbeddingsCreate.mockResolvedValueOnce(answer(1, 1024));

        await expect(getEmbeddingProvider().embed({ texts: ['x'] })).rejects.toThrow(
            /1024 dimensions, expected 768/,
        );
    });

    it('serves no completion: TEI exposes embeddings only', () => {
        expect(CAPABILITIES.tei).toEqual({ jsonSchema: false, tools: false, streaming: false, embeddings: true });
    });
});

describe('a caller-set deadline is one bounded request (the question path)', () => {
    function provider() {
        return new OpenAiCompatibleProvider({
            backend: 'tei',
            baseURL: 'http://tei:80/v1',
            apiKey: 'tei',
            model: 'unused',
            embedModel: 'intfloat/multilingual-e5-base',
        });
    }

    it('sends timeoutMs as the request timeout with no retries', async () => {
        mockEmbeddingsCreate.mockResolvedValueOnce(answer(1, EMBED_DIM));

        await provider().embed({ texts: ['query: x'], timeoutMs: 3_000 });

        expect(mockEmbeddingsCreate).toHaveBeenCalledTimes(1);
        expect(mockEmbeddingsCreate.mock.calls[0][1]).toEqual({ timeout: 3_000, maxRetries: 0 });
    });

    it('applies the deadline to every slice of a batched call', async () => {
        mockEmbeddingsCreate.mockResolvedValueOnce(answer(EMBED_BATCH_MAX, EMBED_DIM));
        mockEmbeddingsCreate.mockResolvedValueOnce(answer(1, EMBED_DIM));

        await provider().embed({ texts: Array.from({ length: EMBED_BATCH_MAX + 1 }, (_, i) => `t${i}`), timeoutMs: 500 });

        expect(mockEmbeddingsCreate.mock.calls.map((c) => c[1])).toEqual([
            { timeout: 500, maxRetries: 0 },
            { timeout: 500, maxRetries: 0 },
        ]);
    });

    it('control: with no deadline the request carries no options at all (ingestion keeps the SDK defaults)', async () => {
        mockEmbeddingsCreate.mockResolvedValueOnce(answer(1, EMBED_DIM));

        await provider().embed({ texts: ['passage: x'] });

        expect(mockEmbeddingsCreate.mock.calls[0]).toHaveLength(1);
    });
});

describe('requests carry at most EMBED_BATCH_MAX inputs (TEI refuses more than 32)', () => {
    /** Answers each request in REVERSE server order; each vector's first value is its text's number. */
    function answerByText(): void {
        mockEmbeddingsCreate.mockImplementation(async (body: { input: string[] }) => ({
            data: body.input
                .map((t, index) => ({ index, embedding: new Array(EMBED_DIM).fill(Number(t.slice(1))) }))
                .reverse(),
        }));
    }

    it('is TEI\'s own default', () => {
        expect(EMBED_BATCH_MAX).toBe(32);
    });

    it('70 texts go out as 32 + 32 + 6, and come back in input order', async () => {
        configureTei();
        answerByText();
        const texts = Array.from({ length: 70 }, (_, i) => `t${i}`);

        const out = await getEmbeddingProvider().embed({ texts });

        expect(mockEmbeddingsCreate.mock.calls.map((c) => (c[0] as { input: string[] }).input.length)).toEqual([
            32, 32, 6,
        ]);
        expect(out.map((e) => e.text)).toEqual(texts);
        expect(out.map((e) => e.vector[0])).toEqual(texts.map((_, i) => i));
    });

    it('exactly 32 is one request (the boundary)', async () => {
        configureTei();
        answerByText();
        await getEmbeddingProvider().embed({ texts: Array.from({ length: 32 }, (_, i) => `t${i}`) });
        expect(mockEmbeddingsCreate).toHaveBeenCalledTimes(1);
    });

    it('a bad vector in a later slice is named by its position in the whole call', async () => {
        configureTei();
        mockEmbeddingsCreate
            .mockResolvedValueOnce(answer(32, EMBED_DIM))
            .mockResolvedValueOnce({ data: [{ index: 0, embedding: [] }] });

        await expect(
            getEmbeddingProvider().embed({ texts: Array.from({ length: 33 }, (_, i) => `t${i}`) }),
        ).rejects.toThrow(/Embedding 32 came back empty/);
    });
});

describe('`dimensions` reaches OpenAI and nothing else', () => {
    const backends = Object.keys(CAPABILITIES) as AiBackend[];

    it('sendsEmbedDimensions is true for exactly one backend', () => {
        expect(backends.filter((b) => sendsEmbedDimensions(b))).toEqual(['openai']);
    });

    // Derived from the map, so a backend added later is in the population the
    // day it exists. Every backend that embeds is given the width and must not
    // pass it on unless it is OpenAI.
    const embedding = backends.filter((b) => CAPABILITIES[b].embeddings && b !== 'openai');

    it('the population is not empty', () => {
        console.log(`[embed-dimensions] non-OpenAI embedding backends: ${embedding.join(', ')}`);
        expect(embedding.length).toBeGreaterThanOrEqual(3);
    });

    it.each(embedding)('%s is never sent `dimensions`', async (backend) => {
        mockEmbeddingsCreate.mockResolvedValueOnce(answer(1, EMBED_DIM));
        const provider = new OpenAiCompatibleProvider({
            backend,
            baseURL: 'http://embed.example/v1',
            apiKey: 'k',
            model: 'm',
            embedModel: 'e',
            embedDimensions: EMBED_DIM,
        });
        await provider.embed({ texts: ['x'] });
        expect('dimensions' in sentBody()).toBe(false);
    });

    it('control: without a configured width, not even OpenAI is sent one (the completion router builds providers this way)', async () => {
        mockEmbeddingsCreate.mockResolvedValueOnce(answer(1, 1536));
        const provider = new OpenAiCompatibleProvider({
            backend: 'openai',
            baseURL: 'https://api.openai.com/v1',
            apiKey: 'k',
            model: 'm',
            embedModel: 'text-embedding-3-small',
        });
        await provider.embed({ texts: ['x'] });
        expect('dimensions' in sentBody()).toBe(false);
    });
});

describe('the column helper still refuses a 1536-wide vector', () => {
    it('toVectorLiteral throws on 1536 and accepts 768', () => {
        expect(() => toVectorLiteral(new Array(1536).fill(0))).toThrow(/1536 dims, expected 768/);
        expect(toVectorLiteral(new Array(EMBED_DIM).fill(0))).toMatch(/^\[0(,0){767}\]$/);
    });
});

describe('nothing else moved', () => {
    it('the five pre-existing OpenAI-compatible backends keep their capabilities', () => {
        expect({
            ollama: CAPABILITIES.ollama,
            openrouter: CAPABILITIES.openrouter,
            groq: CAPABILITIES.groq,
            together: CAPABILITIES.together,
            'openai-compatible': CAPABILITIES['openai-compatible'],
        }).toEqual({
            ollama: { jsonSchema: false, tools: true, streaming: true, embeddings: true },
            openrouter: { jsonSchema: true, tools: true, streaming: true, embeddings: true },
            groq: { jsonSchema: true, tools: true, streaming: true, embeddings: false },
            together: { jsonSchema: true, tools: true, streaming: true, embeddings: false },
            'openai-compatible': { jsonSchema: false, tools: true, streaming: true, embeddings: false },
        });
    });

    it('AI_BACKEND (completions) admits neither embedding-only value; AI_EMBED_BACKEND admits both', () => {
        const source = readFileSync(join(__dirname, '../../src/env.ts'), 'utf8');
        const enumOf = (key: string): string[] => {
            const m = new RegExp(`\\b${key}: z\\s*\\.enum\\(\\[([^\\]]*)\\]\\)`).exec(source);
            expect(m).not.toBeNull();
            return [...m![1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
        };
        const completion = enumOf('AI_BACKEND');
        const embedding = enumOf('AI_EMBED_BACKEND');
        expect(completion).not.toContain('openai');
        expect(completion).not.toContain('tei');
        expect(embedding).toEqual(expect.arrayContaining(['openai', 'tei']));
        // Every value either enum admits is a real backend the map knows.
        for (const b of [...completion, ...embedding]) expect(Object.keys(CAPABILITIES)).toContain(b);
    });
});

describe('prefixes', () => {
    it('withEmbeddingPrefix: empty is a no-op; one separating space, never two', () => {
        expect(withEmbeddingPrefix('', 'пшеница')).toBe('пшеница');
        expect(withEmbeddingPrefix('query: ', 'пшеница')).toBe('query: пшеница');
        // An env file that trimmed the trailing space changes nothing.
        expect(withEmbeddingPrefix('query:', 'пшеница')).toBe('query: пшеница');
    });

    it('queries take the query prefix and passages the passage prefix, never the other', () => {
        process.env.AI_EMBED_QUERY_PREFIX = 'query: ';
        process.env.AI_EMBED_PASSAGE_PREFIX = 'passage: ';
        expect(asEmbeddingQueries(['a', 'b'])).toEqual(['query: a', 'query: b']);
        expect(asEmbeddingPassages(['a', 'b'])).toEqual(['passage: a', 'passage: b']);
    });

    it('unset prefixes leave every text exactly as it was before 2026-12-18', () => {
        expect(asEmbeddingQueries(['a'])).toEqual(['a']);
        expect(asEmbeddingPassages(['a'])).toEqual(['a']);
    });

    it('the prefixed text is what reaches the wire', async () => {
        configureTei();
        process.env.AI_EMBED_PASSAGE_PREFIX = 'passage: ';
        mockEmbeddingsCreate.mockResolvedValueOnce(answer(1, EMBED_DIM));
        await getEmbeddingProvider().embed({ texts: asEmbeddingPassages(['листни въшки']) });
        expect(sentBody().input).toEqual(['passage: листни въшки']);
    });
});

describe('embeddingCacheIdentity', () => {
    it('names the backend, model, the width ASKED for, the query prefix and the revision', () => {
        configureOpenAi();
        process.env.AI_EMBED_QUERY_PREFIX = '';
        expect(embeddingCacheIdentity()).toEqual({
            backend: 'openai',
            model: 'text-embedding-3-small',
            dimensions: 768,
            queryPrefix: '',
            revision: null,
        });

        configureTei();
        process.env.AI_EMBED_QUERY_PREFIX = 'query: ';
        process.env.AI_EMBED_REVISION = 'd1287505';
        expect(embeddingCacheIdentity()).toEqual({
            backend: 'tei',
            model: 'intfloat/multilingual-e5-base',
            dimensions: null,
            queryPrefix: 'query: ',
            revision: 'd1287505',
        });
    });
});
