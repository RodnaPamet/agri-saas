/**
 * The dashboard briefing grounds itself only in passages about the farm's crop
 * (2026-12-24), against a real Postgres.
 *
 * With vectors on, retrieval has no similarity floor: it returns the nearest
 * passages for any string. So a canola farm was given wheat notes and shown
 * their source as the basis of its briefing. `retrieve()`'s `cropNames` keeps
 * other crops out in BOTH branches, before the cut to `topK`, and this runs the
 * real statement: the array of tags, the Cyrillic comparison and the rule for a
 * farm's own untagged articles are all things a faked `$queryRaw` cannot judge.
 */
const mockEmbed = jest.fn();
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
jest.mock('@/app-layer/ai/budget', () => ({
    assertAiSpendAllowed: jest.fn().mockResolvedValue({ ok: true }),
}));

import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';
import { retrieve, type RetrieveOptions } from '@/app-layer/ai/rag/retrieve';
import { toVectorLiteral } from '@/lib/db/embeddings';
import { makeRequestContext } from '../helpers/make-context';
import { DB_URL, DB_AVAILABLE } from './db-helper';

const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

const TAG = `rag-crop-${randomUUID()}`;
const VECTOR = Array.from({ length: 768 }, (_, i) => (i === 0 ? 1 : 0));
let tenantId = '';
let otherTenantId = '';
const refById = new Map<string, string>();

async function chunk(ref: string, over: { tenantId?: string; text: string; cropTags?: string[]; source?: string }) {
    const row = await db.knowledgeChunk.create({
        data: {
            tenantId: over.tenantId ?? null,
            source: over.source ?? TAG,
            sourceType: 'EXTERNAL',
            // One reference per passage: a GLOBAL one is unique on (source, sourceRef).
            sourceRef: `${TAG}-${ref}`,
            text: over.text,
            language: 'bg',
            cropTags: over.cropTags ?? [],
        },
        select: { id: true },
    });
    // Every passage is equally near, so nothing but the filter keeps one out.
    await db.$executeRawUnsafe(
        `UPDATE "KnowledgeChunk" SET "embedding" = $1::vector WHERE "id" = $2`, toVectorLiteral(VECTOR), row.id,
    );
    refById.set(row.id, ref);
}

describeFn('retrieve — only passages about the crop', () => {
    beforeAll(async () => {
        for (const n of ['a', 'b']) {
            const t = await db.tenant.create({ data: { name: n, slug: `${TAG}-${n}` }, select: { id: true } });
            if (n === 'a') tenantId = t.id;
            else otherTenantId = t.id;
        }
        await chunk('wheat', { text: 'Братене: пшеницата е във фаза 21.', cropTags: ['Wheat'] });
        await chunk('barley', { text: 'Ечемикът съхне по-бързо от пшеница. Wheat too.', cropTags: ['Barley'] });
        await chunk('untagged-global', { text: 'Как се чете сателитна снимка на пшеница, wheat.' });
        await chunk('own-tagged-bg', { tenantId, text: 'Нашият ред на работа.', cropTags: [' пшеница '] });
        await chunk('own-untagged-text', { tenantId, text: 'Третиране на пшеницата при нас.' });
        await chunk('own-untagged-title', { tenantId, text: 'Ред на работа.', source: `Knowledge base: Пшеница ${TAG}` });
        await chunk('own-untagged-other', { tenantId, text: 'Ремонт на трактора.' });
        await chunk('foreign', { tenantId: otherTenantId, text: 'Пшеница на друго стопанство.', cropTags: ['Wheat'] });
    });

    afterAll(async () => {
        // Tenants stay (an AuditLog row pins each; see knowledge-chunk-rls).
        await db.knowledgeChunk.deleteMany({ where: { sourceRef: { startsWith: TAG } } });
        await db.$disconnect();
    });

    const read = async (opts: Partial<RetrieveOptions>) =>
        (await retrieve(makeRequestContext('READER', { tenantId }), { query: 'Wheat Пшеница', topK: 50, ...opts }))
            .map((c) => refById.get(c.id))
            .filter((r): r is string => r !== undefined)
            .sort();
    const WHEAT = ['own-tagged-bg', 'own-untagged-text', 'own-untagged-title', 'wheat'];

    it('with vectors: every passage about the crop, and no other', async () => {
        mockEmbed.mockResolvedValue([{ vector: VECTOR }]);
        expect(await read({ cropNames: ['wheat', 'Пшеница'] })).toEqual(WHEAT);
        // The control: unfiltered, the same call returns the other crops too.
        expect(await read({ applicability: false })).toEqual(
            expect.arrayContaining(['barley', 'untagged-global', 'own-untagged-other']),
        );
        // A QUESTION naming the crop narrows less than a caller naming it: only
        // passages tagged for another crop go, and untagged ones stay.
        const asked = await read({});
        expect(asked).toEqual(expect.arrayContaining(['untagged-global', 'own-untagged-other']));
        expect(asked).not.toContain('barley');
    });

    it('keyword-only: the same rule', async () => {
        mockEmbed.mockRejectedValue(new Error('connect ECONNREFUSED'));
        // The tagged article without the word is found by vector only.
        expect(await read({ query: 'пшеница wheat', cropNames: ['wheat', 'Пшеница'] })).toEqual([
            'own-untagged-text', 'wheat',
        ]);
    });

    it('a crop the corpus says nothing about finds nothing', async () => {
        mockEmbed.mockResolvedValue([{ vector: VECTOR }]);
        expect(await read({ query: 'Canola Рапица', cropNames: ['Canola', 'Рапица'] })).toEqual([]);
    });

    it('the filter runs before the cut to topK', async () => {
        mockEmbed.mockResolvedValue([{ vector: VECTOR }]);
        const out = await retrieve(makeRequestContext('READER', { tenantId }), {
            query: 'Barley Ечемик', topK: 1, cropNames: ['Barley', 'Ечемик'],
        });
        expect(out.map((c) => refById.get(c.id))).toEqual(['barley']);
    });

    it('a name that holds a wildcard is only itself', async () => {
        mockEmbed.mockResolvedValue([{ vector: VECTOR }]);
        expect(await read({ cropNames: ['%'] })).toEqual([]);
        expect(await read({ cropNames: ['W_eat'] })).toEqual([]);
    });
});
