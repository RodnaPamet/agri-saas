/**
 * Applicability against a real Postgres with both search branches on (A4.1,
 * A4.H "identical terms in different contexts" and "an authoritative foreign
 * source against a misleading Bulgarian one").
 *
 * The embedder is a double, and every trap is set the hard way round: the
 * passage that must NOT be used is the nearest one.
 */
const mockEmbed = jest.fn();
jest.mock('@/app-layer/ai/provider', () => ({
    ...jest.requireActual('@/app-layer/ai/provider'),
    getEmbeddingProvider: () => ({ embed: mockEmbed }),
    embeddingBackendConfigured: () => true,
}));
jest.mock('@/app-layer/ai/budget', () => ({ assertAiSpendAllowed: jest.fn() }));
jest.mock('@/lib/cache/ai-cache', () => ({ getCachedEmbedding: async () => null, setCachedEmbedding: async () => {} }));

import { PrismaClient, type Prisma } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';
import { DB_URL, DB_AVAILABLE } from './db-helper';
import { makeRequestContext } from '../helpers/make-context';
import { retrieve, type RetrieveOptions } from '@/app-layer/ai/rag/retrieve';

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = `apply-${randomUUID().slice(0, 8)}`;

/** Cosine similarity `cos` to the query vector, which is axis 0. */
function near(cos: number): number[] {
    const v = new Array<number>(768).fill(0);
    v[0] = cos;
    v[1] = Math.sqrt(1 - cos * cos);
    return v;
}

let seq = 0;
async function farm(): Promise<string> {
    const slug = `${TAG}-${++seq}`;
    return (await prisma.tenant.create({ data: { name: slug, slug }, select: { id: true } })).id;
}
async function passage(
    tenantId: string,
    text: string,
    cos: number,
    tags: Partial<Prisma.KnowledgeChunkUncheckedCreateInput> = {},
): Promise<void> {
    const { id } = await prisma.knowledgeChunk.create({
        data: { tenantId, source: TAG, sourceType: 'KB', sourceRef: `${TAG}-${++seq}`, text, language: 'bg', ...tags },
        select: { id: true },
    });
    await prisma.$executeRaw`UPDATE "KnowledgeChunk" SET "embedding" = ${`[${near(cos).join(',')}]`}::vector WHERE "id" = ${id}`;
}
async function texts(tenantId: string, query: string, opts: Partial<RetrieveOptions> = {}): Promise<string[]> {
    const ctx = makeRequestContext('EDITOR', { tenantId, userId: `user-${tenantId}` });
    return (await retrieve(ctx, { query, includeGlobal: false, ...opts })).map((c) => c.text);
}

beforeEach(() => mockEmbed.mockImplementation(async (o: { texts: string[] }) => o.texts.map((text) => ({ text, vector: near(1) }))));
afterAll(async () => {
    if (DB_AVAILABLE) await prisma.knowledgeChunk.deleteMany({ where: { source: TAG } });
    await prisma.$disconnect();
});

describeFn('a passage about something else does not ground the answer', () => {
    // The same word in two crops. `other` is always the nearer passage.
    it.each([
        ['Как да разпозная ръжда по царевицата?', 'Maize', 'Wheat', 'ръжда'],
        ['Каква е сеитбената норма за пшеница?', 'Wheat', 'Sunflower', 'норма'],
        ['С каква норма на разтвора се пръска слънчогледът?', 'Sunflower', 'Wheat', 'норма'],
        ['Кога се жъне ечемикът, при каква влага?', 'Barley', 'Maize', 'влага'],
        ['When is wheat ripe enough to harvest?', 'Wheat', 'Maize', 'harvest'],
    ])('%s', async (question, asked, other, word) => {
        const t = await farm();
        await passage(t, `${word} ${other}`, 0.95, { cropTags: [other] });
        await passage(t, `${word} ${asked}`, 0.6, { cropTags: [asked] });
        await passage(t, `${word} за всички`, 0.5);

        const found = await texts(t, question);
        expect(found).toEqual([`${word} ${asked}`, `${word} за всички`]);
        // The arm the evaluation compares with: without the filter the other
        // crop's passage comes first.
        expect((await texts(t, question, { applicability: false }))[0]).toBe(`${word} ${other}`);
    });

    it('within one crop, the words of the question decide between two meanings of «норма»', async () => {
        const t = await farm();
        await passage(t, 'Норма на работния разтвор: по етикета на препарата.', 0.8, { cropTags: ['Пшеница'] });
        await passage(t, 'Сеитбена норма при пшеница: брой кълняеми семена на декар.', 0.8, { cropTags: ['Пшеница'] });
        expect((await texts(t, 'Каква е сеитбената норма за пшеница?'))[0]).toMatch(/^Сеитбена/);
    });

    it('a growth stage outside the passage range, and an untagged stage, behave the same way', async () => {
        const t = await farm();
        await passage(t, 'братене', 0.95, { bbchStageMin: 20, bbchStageMax: 29 });
        await passage(t, 'изкласяване', 0.6, { bbchStageMin: 50, bbchStageMax: 59 });
        await passage(t, 'всяка фаза', 0.5);
        expect(await texts(t, 'Какво да гледам на BBCH 55?')).toEqual(['изкласяване', 'всяка фаза']);
    });

    it('a passage tagged for another oblast', async () => {
        const t = await farm();
        await passage(t, 'срокове за Хасково', 0.95, { regions: ['Хасково'] });
        await passage(t, 'срокове за Добрич', 0.6, { regions: ['Добрич'] });
        await passage(t, 'срокове за Добруджа', 0.5, { regions: ['Добруджа'] });
        expect(await texts(t, 'Кога се сее в Добрич?')).toEqual(['срокове за Добрич', 'срокове за Добруджа']);
    });

    it('a question naming no crop still searches every passage', async () => {
        const t = await farm();
        await passage(t, 'ръжда по пшеница', 0.9, { cropTags: ['Wheat'] });
        await passage(t, 'ръжда по царевица', 0.8, { cropTags: ['Maize'] });
        expect(await texts(t, 'Как изглежда ръждата?')).toHaveLength(2);
    });

    it('a farm’s articles for a pest named after another crop, a group of crops and a leaf count are found', async () => {
        const t = await farm();
        await passage(t, 'памукова нощенка в царевицата', 0.9, { cropTags: ['Царевица'] });
        await passage(t, 'торене на есенниците', 0.8, { cropTags: ['Есенници'] });
        await passage(t, 'царевица, седми лист', 0.7, { cropTags: ['Окопни'], bbchStageMin: 14, bbchStageMax: 19 });
        expect(await texts(t, 'Как да се боря с памуковата нощенка?')).toContain('памукова нощенка в царевицата');
        expect(await texts(t, 'Кога се торят пшениците?')).toEqual(['торене на есенниците']);
        expect(await texts(t, 'Царевицата е във фаза 10-12 лист, какво следва?')).toEqual([
            'памукова нощенка в царевицата',
            'царевица, седми лист',
        ]);
    });

    it('a tag that names no crop hides nothing alone, and does not widen the crop beside it', async () => {
        const t = await farm();
        await passage(t, 'нашата Енола', 0.9, { cropTags: ['Енола'] });
        await passage(t, 'Енола, пшеница', 0.8, { cropTags: ['Енола', 'Пшеница'] });
        await passage(t, 'резитба', 0.7, { cropTags: ['Ябълки', 'Растителна защита'] });
        expect((await texts(t, 'Кога се сее пшеницата?')).sort()).toEqual(['Енола, пшеница', 'нашата Енола']);
        expect(await texts(t, 'Кога се сее царевицата?')).toEqual(['нашата Енола']);
    });

    it('a question about a crop we hold nothing on finds nothing, instead of the nearest other crop', async () => {
        const t = await farm();
        await passage(t, 'ръжда по пшеница', 0.95, { cropTags: ['Wheat'] });
        expect(await texts(t, 'Какво да правя с ръжда по овеса?')).toEqual([]);
    });
});

describeFn('only citable passages are searched', () => {
    it('a farm record that is not an article is never returned', async () => {
        const t = await farm();
        await passage(t, 'дневник: пръсках пшеницата', 0.99, { sourceType: 'JOURNAL' });
        await passage(t, 'статия за пшеницата', 0.5);
        expect(await texts(t, 'пръскане на пшеница')).toEqual(['статия за пшеницата']);
    });
});

describeFn('an authoritative English passage against a misleading Bulgarian one', () => {
    // The preference is a fixed 0.15, so it decides whenever the two
    // similarities differ by less. This states the line; it does not say
    // where e5's real similarities fall, which needs the embedding service.
    it.each([
        [0.9, 0.7, 'authoritative'],
        [0.85, 0.72, 'подвеждащ'],
    ])('English %s, Bulgarian %s: the first is %s', async (english, bulgarian, first) => {
        const t = await farm();
        await passage(t, 'authoritative', english, { language: 'en' });
        await passage(t, 'подвеждащ', bulgarian);
        expect((await texts(t, 'Кога да жъна?'))[0]).toBe(first);
        // With the preference off, similarity alone decides.
        expect((await texts(t, 'Кога да жъна?', { languageBonus: 0 }))[0]).toBe('authoritative');
    });
});
