/**
 * The vector half of knowledge retrieval against a real Postgres + pgvector
 * (retrieval hardening, 2026-12-24).
 *
 * No embedding service is needed: the embedder is a double that returns known
 * 768-wide vectors, and everything after it is the production path — the
 * `embed-chunks` writes, row-level security, the pgvector ordering and the
 * merge in `retrieve()`. Until this file existed no test ran any of it.
 */
const mockEmbed = jest.fn();
jest.mock('@/app-layer/ai/provider', () => ({
    ...jest.requireActual('@/app-layer/ai/provider'),
    getEmbeddingProvider: () => ({ embed: mockEmbed }),
    embeddingBackendConfigured: () => true,
}));
// The spend gate is not what this measures; its presence is held by
// tests/guards/ai-spend-gate-covers-embeddings.test.ts.
const mockGate = jest.fn();
jest.mock('@/app-layer/ai/budget', () => ({ assertAiSpendAllowed: (...a: unknown[]) => mockGate(...a) }));
const mockEnqueue = jest.fn();
jest.mock('@/app-layer/jobs/queue', () => ({
    ...jest.requireActual('@/app-layer/jobs/queue'),
    enqueue: (...a: unknown[]) => mockEnqueue(...a),
}));

import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';
import { DB_URL, DB_AVAILABLE } from './db-helper';
import { makeRequestContext } from '../helpers/make-context';
import { retrieve } from '@/app-layer/ai/rag/retrieve';
import { runEmbedChunks, runEmbedChunksSweep } from '@/app-layer/jobs/embed-chunks';
import { runReindexKnowledgeArticle } from '@/app-layer/jobs/reindex-knowledge-article';
import { executorRegistry } from '@/app-layer/jobs/executor-registry';
import { codedForbidden } from '@/lib/errors/types';
import { embeddingsCapability, resetEmbeddingsCapabilityCache } from '@/app-layer/ai/rag/embeddings-capability';
import { hashForLookup } from '@/lib/security/encryption';

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

const TAG = `vec-${randomUUID().slice(0, 8)}`;
const WIDTH = 768;

/** A unit vector in the plane of axes 0 and `axis`: similarity to axis 0 is `cos`. */
function near(cos: number, axis = 1): number[] {
    const v = new Array<number>(WIDTH).fill(0);
    v[0] = cos;
    v[axis] = Math.sqrt(1 - cos * cos);
    return v;
}
const QUERY = near(1);

/** The embedder: a text's vector is the one registered for it, else a far one. */
const vectors = new Map<string, number[]>();
async function embedAll(opts: { texts: string[] }) {
    return opts.texts.map((text) => ({ text, vector: vectors.get(text) ?? near(0.05, 7) }));
}

let seq = 0;
async function makeTenant(): Promise<string> {
    const slug = `${TAG}-${++seq}`;
    return (await prisma.tenant.create({ data: { name: slug, slug }, select: { id: true } })).id;
}

async function chunk(tenantId: string | null, text: string, vector?: number[], language = 'bg'): Promise<string> {
    const { id } = await prisma.knowledgeChunk.create({
        data: { tenantId, source: TAG, sourceType: tenantId ? 'KB' : 'EXTERNAL', sourceRef: `${TAG}-${++seq}`, text, language },
        select: { id: true },
    });
    if (vector) {
        await prisma.$executeRaw`UPDATE "KnowledgeChunk" SET "embedding" = ${`[${vector.join(',')}]`}::vector WHERE "id" = ${id}`;
    }
    return id;
}

async function unembedded(tenantId: string): Promise<number> {
    const [{ n }] = await prisma.$queryRaw<[{ n: number }]>`
        SELECT count(*)::int AS n FROM "KnowledgeChunk" WHERE "tenantId" = ${tenantId} AND "embedding" IS NULL`;
    return n;
}

const ctxFor = (tenantId: string) => makeRequestContext('READER', { tenantId });
/** Ids of this file's own chunks: another file's GLOBAL rows are not its business. */
async function search(tenantId: string, query: string, opts: { includeOwn?: boolean; topK?: number } = {}) {
    const hits = await retrieve(ctxFor(tenantId), { query, ...opts });
    return hits.filter((h) => h.source === TAG).map((h) => h.id);
}

describeFn('knowledge vectors: writes, ranking, isolation', () => {
    beforeEach(() => {
        mockEmbed.mockReset();
        mockEmbed.mockImplementation(embedAll);
        mockGate.mockReset();
        mockGate.mockResolvedValue({ ok: true });
        mockEnqueue.mockReset();
        mockEnqueue.mockResolvedValue(undefined);
    });

    afterAll(async () => {
        await prisma.knowledgeChunk.deleteMany({ where: { source: { startsWith: TAG } } });
        await prisma.$disconnect();
    });

    describe('embed-chunks', () => {
        it('stores the vectors when the embedder takes longer than a transaction may', async () => {
            const t = await makeTenant();
            await chunk(t, 'първи абзац');
            await chunk(t, 'втори абзац');
            // Prisma closes an interactive transaction after 5 s.
            mockEmbed.mockImplementation(async (o: { texts: string[] }) => {
                await new Promise((r) => setTimeout(r, 5_600));
                return embedAll(o);
            });

            await expect(runEmbedChunks({ tenantId: t })).resolves.toMatchObject({ scanned: 2, embedded: 2, more: false });
            expect(await unembedded(t)).toBe(0);
        }, 20_000);

        it('sends no farm record to the embedder, only articles', async () => {
            const t = await makeTenant();
            await chunk(t, 'статия');
            for (const sourceType of ['JOURNAL', 'CROP_PLAN', 'LABEL'] as const) {
                await prisma.knowledgeChunk.create({
                    data: { tenantId: t, source: TAG, sourceType, sourceRef: sourceType, text: `запис ${sourceType}` },
                });
            }
            await expect(runEmbedChunks({ tenantId: t })).resolves.toMatchObject({ scanned: 1, embedded: 1 });
            // Asked again, and by the hourly sweep: nothing is left to do.
            await expect(runEmbedChunks({ tenantId: t })).resolves.toMatchObject({ scanned: 0, embedded: 0 });
            await runEmbedChunksSweep();
            expect(mockEmbed.mock.calls.flatMap(([o]) => o.texts).join(' ')).not.toMatch(/запис/);
        });

        it('finishes an article longer than one batch, through the runs the executor enqueues', async () => {
            const t = await makeTenant();
            await prisma.knowledgeChunk.createMany({
                data: Array.from({ length: 129 }, (_, i) => ({
                    tenantId: t, source: TAG, sourceType: 'KB' as const, sourceRef: 'long', chunkIndex: i, text: `абзац ${i}`,
                })),
            });

            const jobs: Array<{ tenantId: string }> = [{ tenantId: t }];
            mockEnqueue.mockImplementation(async (name: string, payload: { tenantId: string }) => {
                expect(name).toBe('embed-chunks');
                jobs.push(payload);
            });
            let runs = 0;
            for (let job = jobs.shift(); job; job = jobs.shift()) {
                expect(++runs).toBeLessThan(5);
                await executorRegistry.execute('embed-chunks', job);
            }

            expect(await unembedded(t)).toBe(0);
            expect(runs).toBe(2);
            // Never more than the embedding server takes in one request.
            expect(Math.max(...mockEmbed.mock.calls.map(([o]) => o.texts.length))).toBeLessThanOrEqual(32);
        });

        it('keeps the vectors of the slices before a failure', async () => {
            const t = await makeTenant();
            await prisma.knowledgeChunk.createMany({
                data: Array.from({ length: 40 }, (_, i) => ({
                    tenantId: t, source: TAG, sourceType: 'KB' as const, sourceRef: 'fail', chunkIndex: i, text: `част ${i}`,
                })),
            });
            mockEmbed.mockImplementationOnce(embedAll).mockRejectedValueOnce(new Error('connect ECONNREFUSED'));

            await expect(runEmbedChunks({ tenantId: t })).rejects.toThrow('ECONNREFUSED');
            expect(await unembedded(t)).toBe(8);
        });

        it('gives no vector to a chunk whose text changed while the embedder worked', async () => {
            const t = await makeTenant();
            const id = await chunk(t, 'стар текст');
            mockEmbed.mockImplementation(async (o: { texts: string[] }) => {
                await prisma.knowledgeChunk.update({ where: { id }, data: { text: 'нов текст' } });
                return embedAll(o);
            });

            await expect(runEmbedChunks({ tenantId: t })).resolves.toMatchObject({ scanned: 1, embedded: 0, more: false });
            expect(await unembedded(t)).toBe(1);
        });

        it('a spend refusal ends the run without failing the job or calling the embedder', async () => {
            const t = await makeTenant();
            await chunk(t, 'абзац');
            mockGate.mockRejectedValue(codedForbidden('AI_BUDGET_EXCEEDED', 'spent'));

            await expect(runEmbedChunks({ tenantId: t })).resolves.toMatchObject({
                embedded: 0, more: false, refused: 'AI_BUDGET_EXCEEDED',
            });
            expect(mockEmbed).not.toHaveBeenCalled();
        });
    });

    describe('the sweep', () => {
        it('embeds what earlier runs left, passes over a farm still being embedded, and survives one farm failing', async () => {
            const left = await makeTenant();
            const busy = await makeTenant();
            const broken = await makeTenant();
            const deleted = await makeTenant();
            await prisma.tenant.update({ where: { id: deleted }, data: { deletedAt: new Date() } });
            await chunk(deleted, 'на изтрито стопанство');
            await chunk(left, 'остатък');
            await chunk(busy, 'на опашката');
            // A vector written a moment ago: this farm's own runs are at work.
            await chunk(busy, 'току-що', near(0.5));
            await chunk(broken, 'счупен');
            mockEmbed.mockImplementation(async (o: { texts: string[] }) => {
                if (o.texts.includes('счупен')) throw new Error('413');
                return embedAll(o);
            });

            const reading = await runEmbedChunksSweep();

            expect(await unembedded(left)).toBe(0);
            expect(await unembedded(busy)).toBe(1);
            expect(await unembedded(broken)).toBe(1);
            // A deleted farm's text goes to no embedder.
            expect(await unembedded(deleted)).toBe(1);
            expect(mockEmbed.mock.calls.flatMap(([o]) => o.texts)).not.toContain('на изтрито стопанство');
            expect(reading.failed).toBe(1);

            // An hour on, the busy farm's leftovers are nobody's any more.
            await prisma.$executeRaw`
                UPDATE "KnowledgeChunk" SET "updatedAt" = "updatedAt" - interval '1 hour' WHERE "tenantId" = ${busy}`;
            await runEmbedChunksSweep();
            expect(await unembedded(busy)).toBe(0);
        });

        it('starts no new farm once its time is up', async () => {
            const t = await makeTenant();
            await chunk(t, 'чака');
            let calls = 0;
            const reading = await runEmbedChunksSweep({ now: () => (calls++ === 0 ? 0 : 31 * 60_000) });
            expect(reading.notReached).toBe(reading.tenants);
            expect(reading.tenants).toBeGreaterThan(0);
            expect(await unembedded(t)).toBe(1);
        });
    });

    it('readyz counts the chunks somebody will embed, not those of a deleted farm', async () => {
        const missing = async () => {
            resetEmbeddingsCapabilityCache();
            return (await embeddingsCapability(prisma)).missingVectors;
        };
        const waitingSince = new Date(Date.now() - 2 * 3_600_000);
        const hundred = (tenantId: string | null) => Array.from({ length: 100 }, (_, i) => ({
            tenantId, source: TAG, sourceType: tenantId ? 'KB' as const : 'EXTERNAL' as const,
            sourceRef: `${TAG}-waiting`, chunkIndex: i, text: `чака ${i}`, updatedAt: waitingSince,
        }));
        const t = await makeTenant();
        await prisma.knowledgeChunk.createMany({ data: hundred(t) });
        expect(await missing()).toBe('many');

        await prisma.tenant.update({ where: { id: t }, data: { deletedAt: new Date() } });
        expect(await missing()).not.toBe('many');

        // The shared passages belong to no farm, and still count.
        await prisma.knowledgeChunk.createMany({ data: hundred(null) });
        expect(await missing()).toBe('many');
        await prisma.knowledgeChunk.deleteMany({ where: { tenantId: null, sourceRef: `${TAG}-waiting` } });
    });

    describe('retrieve', () => {
        // No word of this question is in any chunk, so only the vector branch
        // can supply a hit.
        const QUESTION = 'qqxz wwyk';

        beforeEach(() => vectors.set(QUESTION, QUERY));

        it('orders by similarity, and never returns another farm\'s chunk', async () => {
            const a = await makeTenant();
            const b = await makeTenant();
            vectors.set('близък', near(0.9));
            vectors.set('среден', near(0.6));
            vectors.set('чужд', near(0.99));
            const mid = await chunk(a, 'среден');
            const close = await chunk(a, 'близък');
            const shared = await chunk(null, 'общ', near(0.75));
            const foreign = await chunk(b, 'чужд');
            await runEmbedChunks({ tenantId: a });
            await runEmbedChunks({ tenantId: b });

            expect(await search(a, QUESTION)).toEqual([close, shared, mid]);
            // Positive control: the foreign chunk is found, by its own farm.
            expect(await search(b, QUESTION)).toEqual([foreign, shared]);
            // Without the second AI consent the farm's own chunks stay out.
            expect(await search(a, QUESTION, { includeOwn: false })).toEqual([shared]);
        });

        it('returns a chunk that holds the question\'s words but has no vector yet', async () => {
            const t = await makeTenant();
            const question = 'мътеница септориоза чечевица';
            vectors.set(question, QUERY);
            const embedded = [];
            for (let i = 0; i < 12; i++) embedded.push(await chunk(t, `пасаж ${i}`, near(0.9 - i * 0.01)));
            const waiting = await chunk(t, 'Чечевица: мътеница и септориоза в нашето стопанство.');
            const weak = await chunk(t, 'Само чечевица.');

            const got = await search(t, question);
            expect(got).toHaveLength(6);
            expect(got).toContain(waiting);
            expect(got.slice(0, 5)).toEqual(embedded.slice(0, 5));
            // One word of three is not a claim to a reserved place.
            expect(got).not.toContain(weak);

            // Once it has a vector it competes like any other, and the answer
            // is the plain best six: the reserved places leave no trace.
            await runEmbedChunks({ tenantId: t });
            expect(await search(t, question)).toEqual(embedded.slice(0, 6));
        });

        it('finds the true nearest chunks among many (no approximate index)', async () => {
            const t = await makeTenant();
            // ~1,600 chunks in 30 topics: past the size at which Postgres
            // started to use the ivfflat index that was built on an empty table,
            // and then returned 4 of the 12 nearest.
            await prisma.$executeRaw`
                INSERT INTO "KnowledgeChunk" ("id","tenantId","source","sourceType","sourceRef","text","chunkIndex","updatedAt","embedding")
                SELECT ${`${TAG}-n`} || g, ${t}, ${TAG}, 'KB', 'many', 'x' || g, g, now(),
                       (SELECT array_agg((sin((g % 30) * 7.13 * i) + 0.9 * sin(g * 3.77 * i + i * i))::real ORDER BY i)
                          FROM generate_series(1, 768) i)::vector(768)
                FROM generate_series(1, 1600) g`;
            await prisma.$executeRaw`ANALYZE "KnowledgeChunk"`;
            const q = Array.from({ length: WIDTH }, (_, k) => {
                const i = k + 1;
                return Math.sin(5 * 7.13 * i) + 0.9 * Math.sin(99_999 * 3.77 * i + i * i);
            });
            vectors.set(QUESTION, q);

            const got = await retrieve(ctxFor(t), { query: QUESTION, includeGlobal: false, topK: 6 });
            // `+ 0` keeps any index out of the comparison.
            const exact = await prisma.$queryRaw<Array<{ id: string }>>`
                SELECT "id" FROM "KnowledgeChunk" WHERE "tenantId" = ${t}
                ORDER BY ("embedding" <=> ${`[${q.join(',')}]`}::vector) + 0 LIMIT 6`;
            expect(got.map((c) => c.id)).toEqual(exact.map((c) => c.id));
        }, 30_000);
    });

    it('a tag edit keeps the vectors of an article whose text did not change', async () => {
        const t = await makeTenant();
        const article = await prisma.knowledgeArticle.create({
            data: { tenantId: t, slug: `${TAG}-a`, title: 'Пръскане', language: 'en', status: 'PUBLISHED', source: TAG },
        });
        const author = await prisma.user.create({ data: { email: `${TAG}@example.test`, emailHash: hashForLookup(`${TAG}@example.test`) } });
        const version = await prisma.knowledgeArticleVersion.create({
            data: { tenantId: t, articleId: article.id, versionNumber: 1, contentType: 'HTML', contentText: '<p>Първо.</p><p>Второ.</p>', createdById: author.id },
        });
        await prisma.knowledgeArticle.update({ where: { id: article.id }, data: { currentVersionId: version.id } });
        await runReindexKnowledgeArticle({ tenantId: t, articleId: article.id });
        await runEmbedChunks({ tenantId: t });

        await prisma.knowledgeArticle.update({ where: { id: article.id }, data: { language: 'bg', cropTags: ['Wheat'] } });
        await expect(runReindexKnowledgeArticle({ tenantId: t, articleId: article.id })).resolves.toMatchObject({
            action: 'indexed', chunksWritten: 0, chunksRetagged: 2,
        });

        const rows = await prisma.knowledgeChunk.findMany({ where: { articleId: article.id } });
        expect(rows.map((r) => [r.language, r.cropTags])).toEqual([['bg', ['Wheat']], ['bg', ['Wheat']]]);
        expect(await unembedded(t)).toBe(0);

        // Every chunk write is in the audit trail, by no person: a job has none.
        const audited = await prisma.auditLog.findMany({
            where: { tenantId: t, entity: 'KnowledgeChunk' },
            select: { action: true, userId: true, actorType: true },
            orderBy: { createdAt: 'asc' },
        });
        expect(audited).toEqual(['DELETEMANY', 'CREATEMANY', 'UPDATEMANY'].map((action) => (
            { action, userId: null, actorType: 'SYSTEM' }
        )));
    });
});
