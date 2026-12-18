/**
 * The RAG keyword branch against a real Postgres (roadmap A4, owner decision
 * 2026-12-18).
 *
 * The unit suite (`tests/unit/rag-retrieve.test.ts`) fakes `$queryRaw`, so it
 * proves the SHAPE of the statement and the in-memory scoring but not that
 * Postgres accepts the statement, folds Cyrillic case in `ILIKE`, or ranks
 * the way the code assumes. This runs the real `retrieve()` with the
 * embedding provider failing — the production condition in which the keyword
 * branch is the ONLY result — over chunks with no embedding, through
 * `runInTenantContext` (so row-level security applies), and asks:
 *
 *   1. A natural Bulgarian question (not a substring of any chunk) finds the
 *      passage that answers it, first. Until 2026-12-18 the branch matched
 *      the whole question as one substring and returned nothing here.
 *   2. The ranking is by how many of the question's words a chunk holds.
 *   3. Another tenant's private chunk is not returned, however well it
 *      matches.
 */
const mockEmbed = jest.fn();
// A backend that is CONFIGURED and fails: the path where the call is made and
// degrades. With no backend configured the call is skipped altogether
// (`embeddingBackendConfigured`, 2026-12-18), which the unit suite covers; the
// keyword branch this suite measures runs the same either way.
jest.mock('@/app-layer/ai/provider', () => {
    const actual = jest.requireActual('@/app-layer/ai/provider');
    return {
        asEmbeddingQueries: actual.asEmbeddingQueries,
        embeddingCacheIdentity: actual.embeddingCacheIdentity,
        getEmbeddingProvider: () => ({ embed: mockEmbed }),
        getAiProvider: jest.fn(),
        embeddingBackendConfigured: () => true,
    };
});
// The spend gate is not what this measures (see the unit suite's note).
jest.mock('@/app-layer/ai/budget', () => ({
    assertAiSpendAllowed: jest.fn().mockResolvedValue({ ok: true }),
}));

import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';
import { retrieve } from '@/app-layer/ai/rag/retrieve';
import { makeRequestContext } from '../helpers/make-context';
import { DB_URL, DB_AVAILABLE } from './db-helper';

const globalPrisma = new PrismaClient({
    adapter: new PrismaPg({ connectionString: DB_URL }),
});

const describeFn = DB_AVAILABLE ? describe : describe.skip;

const SUFFIX = randomUUID();
const TAG = `rag-kw-${SUFFIX}`;
let TENANT_A = '';
let TENANT_B = '';

async function makeTenant(name: string): Promise<string> {
    const t = await globalPrisma.tenant.create({
        data: { name, slug: `${name}-${SUFFIX}` },
        select: { id: true },
    });
    return t.id;
}

async function chunk(tenantId: string | null, ref: string, text: string): Promise<string> {
    // The owning client bypasses RLS, so a GLOBAL (NULL-tenant) row can be
    // written — the ingestion path. No embedding: the vector branch has
    // nothing to read, as in a corpus ingested without an embedder.
    const row = await globalPrisma.knowledgeChunk.create({
        data: { tenantId, source: TAG, sourceType: 'EXTERNAL', sourceRef: ref, text, language: 'bg' },
        select: { id: true },
    });
    return row.id;
}

describeFn('retrieve — tokenised keyword branch against Postgres', () => {
    let rustId = '';
    let harvestId = '';
    let partialId = '';
    let foreignId = '';

    beforeAll(async () => {
        TENANT_A = await makeTenant('ragkw-a');
        TENANT_B = await makeTenant('ragkw-b');
        rustId = await chunk(
            null,
            `${TAG}-rust`,
            'Жълтата ръжда по пшеницата се появява при хладно и влажно време. Пръскането с фунгицид е оправдано, когато ръждата обхване флаговия лист преди изкласяване.',
        );
        harvestId = await chunk(
            null,
            `${TAG}-harvest`,
            'Жътвата на ечемика започва при влажност на зърното около 14 %. По-влажното зърно се суши преди съхранение.',
        );
        partialId = await chunk(
            null,
            `${TAG}-partial`,
            'Пшеницата се сее през октомври, след като почвата е подготвена.',
        );
        // A tenant-private chunk that matches the question better than any
        // other: RLS and the defence-in-depth filter must both keep it out.
        foreignId = await chunk(
            TENANT_B,
            `${TAG}-foreign`,
            'Ръжда по пшеницата, пръскане, флагов лист, фунгицид — бележка на друго стопанство.',
        );
    });

    beforeEach(() => {
        mockEmbed.mockReset();
        // The production condition the keyword branch exists for.
        mockEmbed.mockRejectedValue(new Error('connect ECONNREFUSED 127.0.0.1:11434'));
    });

    afterAll(async () => {
        // Tenants stay (an AuditLog row pins each; see knowledge-chunk-rls).
        await globalPrisma.knowledgeChunk.deleteMany({ where: { source: TAG } });
        await globalPrisma.$disconnect();
    });

    it('a natural Bulgarian question finds its passage first, with no embedding', async () => {
        const question = 'Кога си струва да пръскам пшеницата срещу ръжда по флаговия лист?';
        const ctx = makeRequestContext('READER', { tenantId: TENANT_A });

        const out = await retrieve(ctx, { query: question, topK: 5 });
        const ours = out.filter((c) => [rustId, harvestId, partialId, foreignId].includes(c.id));

        // The question is not a substring of any chunk — the old branch's miss.
        expect(ours.length).toBeGreaterThan(0);
        expect(ours[0].id).toBe(rustId);
        expect(mockEmbed).toHaveBeenCalled();
    });

    it('ranks by how many of the question\'s words a chunk holds', async () => {
        const ctx = makeRequestContext('READER', { tenantId: TENANT_A });
        const out = await retrieve(ctx, { query: 'Кога да пръскам пшеницата срещу ръжда?', topK: 10 });
        const rank = (id: string) => out.findIndex((c) => c.id === id);

        // Rust passage holds пръск + пшени + ръжда; the sowing passage holds
        // пшени alone; the barley harvest passage holds none of them.
        expect(rank(rustId)).toBeGreaterThanOrEqual(0);
        expect(rank(partialId)).toBeGreaterThan(rank(rustId));
        expect(rank(harvestId)).toBe(-1);
        const rust = out[rank(rustId)];
        const partial = out[rank(partialId)];
        expect(rust.score).toBeGreaterThan(partial.score);
    });

    it('never returns another tenant\'s private chunk', async () => {
        const ctx = makeRequestContext('READER', { tenantId: TENANT_A });
        const out = await retrieve(ctx, { query: 'ръжда пшеница пръскане флагов лист фунгицид', topK: 20 });
        expect(out.map((c) => c.id)).not.toContain(foreignId);
        expect(out.map((c) => c.id)).toContain(rustId);

        // The owner does see it — the exclusion above is isolation, not a
        // statement that failed to match.
        const owner = makeRequestContext('READER', { tenantId: TENANT_B });
        const own = await retrieve(owner, { query: 'ръжда пшеница пръскане флагов лист фунгицид', topK: 20 });
        expect(own.map((c) => c.id)).toContain(foreignId);
    });
});
