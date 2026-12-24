/**
 * `seed.mjs corpus` against a real Postgres: corrections reach the stored
 * passages, withdrawn ones go, and two runs at once store one copy
 * (retrieval hardening, 2026-12-24). Also the data steps of migration
 * `20261224110000_knowledge_retrieval_hardening`, replayed from its own file.
 */
const mockEmbed = jest.fn();
jest.mock('@/app-layer/ai/provider', () => ({
    ...jest.requireActual('@/app-layer/ai/provider'),
    getEmbeddingProvider: () => ({ embed: mockEmbed }),
}));

import { readFileSync } from 'fs';
import { join } from 'path';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';
import { DB_URL, DB_AVAILABLE } from './db-helper';
import { hashForLookup } from '@/lib/security/encryption';
import { articleLanguageFromText } from '@/lib/knowledge/article-language';
import { ingestGlobalCorpus, type CorpusEntry } from '../../scripts/rag/corpus';

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

const TAG = `seed-${randomUUID().slice(0, 8)}`;
const SOURCE = 'Agri-SaaS agronomy desk (original)' as const;
const entry = (ref: string, text: string, over: Partial<CorpusEntry> = {}): CorpusEntry => ({
    source: SOURCE, sourceRef: `${TAG}-${ref}`, text, language: 'bg', ...over,
});

/** The vector a text gets says which text it was made from. */
const marker = (text: string) => text.length / 1000;
const embedAll = async ({ texts }: { texts: string[] }) =>
    texts.map((text) => ({ text, vector: [marker(text), ...new Array<number>(767).fill(0.5)] }));

async function stored() {
    return prisma.$queryRaw<Array<{ ref: string; text: string; cropTags: string[]; first: number | null }>>`
        SELECT replace("sourceRef", ${`${TAG}-`}, '') AS ref, "text", "cropTags",
               round((("embedding"::real[])[1])::numeric, 3)::float8 AS first
        FROM "KnowledgeChunk" WHERE "sourceRef" LIKE ${`${TAG}-%`} ORDER BY "sourceRef"`;
}

describeFn('the GLOBAL corpus seed', () => {
    const saved = { url: process.env.AI_EMBED_BASE_URL, key: process.env.AI_EMBED_API_KEY };

    beforeAll(() => {
        process.env.AI_EMBED_BASE_URL = 'http://embedder.test/v1';
        process.env.AI_EMBED_API_KEY = 'unused';
    });
    beforeEach(async () => {
        mockEmbed.mockReset();
        mockEmbed.mockImplementation(embedAll);
        await prisma.knowledgeChunk.deleteMany({ where: { tenantId: null, source: SOURCE } });
    });
    afterAll(async () => {
        for (const [k, v] of [['AI_EMBED_BASE_URL', saved.url], ['AI_EMBED_API_KEY', saved.key]] as const) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
        await prisma.knowledgeChunk.deleteMany({ where: { tenantId: null, source: SOURCE } });
        await prisma.$disconnect();
    });

    it('rewrites a corrected passage and its vector, leaves the others, and reports it', async () => {
        const a = entry('a', 'Пшеницата се сее през октомври.');
        const b = entry('b', 'Ечемикът се жъне през юни.', { cropTags: ['Barley'] });
        await ingestGlobalCorpus(prisma, [a, b]);

        const fixed = entry('a', 'Пшеницата се сее от края на септември до средата на октомври.');
        const retagged = { ...b, cropTags: ['Barley', 'Wheat'] };
        mockEmbed.mockClear();
        await expect(ingestGlobalCorpus(prisma, [fixed, retagged])).resolves.toEqual({
            created: 0, skipped: 2, updated: 2, removed: 0, backfilled: 1, embedded: true,
        });

        // Only the changed TEXT is embedded again; a tag does not move a vector.
        expect(mockEmbed.mock.calls.flatMap(([o]) => o.texts)).toEqual([fixed.text]);
        expect(await stored()).toEqual([
            { ref: 'a', text: fixed.text, cropTags: [], first: marker(fixed.text) },
            { ref: 'b', text: b.text, cropTags: ['Barley', 'Wheat'], first: marker(b.text) },
        ]);

        mockEmbed.mockClear();
        await expect(ingestGlobalCorpus(prisma, [fixed, retagged])).resolves.toMatchObject({ updated: 0, backfilled: 0 });
        expect(mockEmbed).not.toHaveBeenCalled();
    });

    it('a keyword-only run corrects the text and drops the vector made from the old one', async () => {
        await ingestGlobalCorpus(prisma, [entry('a', 'Старо твърдение.')]);
        await expect(
            ingestGlobalCorpus(prisma, [entry('a', 'Поправено твърдение.')], { keywordOnly: true }),
        ).resolves.toMatchObject({ updated: 1, embedded: false });
        expect(await stored()).toEqual([{ ref: 'a', text: 'Поправено твърдение.', cropTags: [], first: null }]);
    });

    it('deletes a withdrawn passage only when given the whole corpus, and only the desk\'s own', async () => {
        const [a, b] = [entry('a', 'Остава.'), entry('b', 'Оттеглено.')];
        await ingestGlobalCorpus(prisma, [a, b]);
        const other = await prisma.knowledgeChunk.create({
            data: { tenantId: null, source: 'KCC (GODL)', sourceType: 'EXTERNAL', sourceRef: `${TAG}-kcc`, text: 'other' },
        });

        await expect(ingestGlobalCorpus(prisma, [a])).resolves.toMatchObject({ removed: 0 });
        expect((await stored()).map((r) => r.ref)).toEqual(['a', 'b', 'kcc']);

        await expect(ingestGlobalCorpus(prisma, [a], { complete: true })).resolves.toMatchObject({ removed: 1 });
        expect((await stored()).map((r) => r.ref)).toEqual(['a', 'kcc']);
        await prisma.knowledgeChunk.delete({ where: { id: other.id } });
    });

    it('two runs at once store each passage once, with its vector', async () => {
        const corpus = [entry('a', 'Първи пасаж.'), entry('b', 'Втори по-дълъг пасаж.')];
        // Hold both embeds until both runs have read the empty table.
        let arrived = 0;
        let open!: () => void;
        const both = new Promise<void>((r) => { open = r; });
        mockEmbed.mockImplementation(async (o: { texts: string[] }) => {
            if (++arrived === 2) open();
            await both;
            return embedAll(o);
        });

        const [x, y] = await Promise.all([ingestGlobalCorpus(prisma, corpus), ingestGlobalCorpus(prisma, corpus)]);

        expect(x.created + y.created).toBe(2);
        expect(await stored()).toEqual([
            { ref: 'a', text: corpus[0].text, cropTags: [], first: marker(corpus[0].text) },
            { ref: 'b', text: corpus[1].text, cropTags: [], first: marker(corpus[1].text) },
        ]);
    });

    // ── The migration's own statements, replayed on rows of the old shape ──

    const migration = readFileSync(
        join(__dirname, '../../prisma/migrations/20261224110000_knowledge_retrieval_hardening/migration.sql'),
        'utf8',
    );
    const statements = migration
        .split('\n').filter((l) => !l.trimStart().startsWith('--')).join('\n')
        // `'<[^>]*>|&…;'` holds a semicolon, so split on end-of-line ones.
        .split(/;\s*\n/).map((s) => s.trim()).filter(Boolean);

    it('dropped the vector index', async () => {
        const rows = await prisma.$queryRaw<Array<{ indexdef: string }>>`
            SELECT indexdef FROM pg_indexes WHERE tablename = 'KnowledgeChunk'`;
        expect(rows.length).toBeGreaterThan(0);
        expect(rows.filter((r) => /embedding/.test(r.indexdef))).toEqual([]);
    });

    it('removes existing copies, keeping an embedded one, before the unique index', async () => {
        const [dedupe, createIndex] = [
            statements.find((s) => s.startsWith('DELETE FROM "KnowledgeChunk"'))!,
            statements.find((s) => s.startsWith('CREATE UNIQUE INDEX'))!,
        ];
        await prisma.$executeRaw`DROP INDEX "KnowledgeChunk_global_external_key"`;
        try {
            for (const text of ['копие 1', 'копие 2']) {
                await prisma.knowledgeChunk.create({
                    data: { tenantId: null, source: SOURCE, sourceType: 'EXTERNAL', sourceRef: `${TAG}-dup`, text },
                });
            }
            await prisma.$executeRaw`
                UPDATE "KnowledgeChunk" SET "embedding" = array_fill(0.1::real, ARRAY[768])::vector
                WHERE "sourceRef" = ${`${TAG}-dup`} AND "text" = 'копие 2'`;
            await prisma.$executeRawUnsafe(dedupe);
        } finally {
            await prisma.$executeRawUnsafe(createIndex);
        }
        expect((await stored()).map((r) => r.text)).toEqual(['копие 2']);
    });

    it('re-tags farm articles written in Cyrillic, by the same rule the app uses now', async () => {
        const slug = `${TAG}-farm`;
        const tenant = await prisma.tenant.create({ data: { name: slug, slug } });
        const email = `${slug}@example.test`;
        const author = await prisma.user.create({ data: { email, emailHash: hashForLookup(email) } });
        const cases: Array<[string, string, string]> = [
            ['Пръскане срещу ръжда', '<p>Нашата&nbsp;процедура за Triticum aestivum.</p>', 'bg'],
            ['Spray SOP', '<p>Wear gloves. Known locally as ръжда.</p>', 'en'],
            // Markup and entities are Latin letters, but not the author's.
            ['Жътва', '<blockquote><strong>&nbsp;Да&nbsp;</strong></blockquote>', 'bg'],
        ];
        const ids: string[] = [];
        for (const [i, [title, contentText]] of cases.entries()) {
            const a = await prisma.knowledgeArticle.create({ data: { tenantId: tenant.id, slug: `${slug}-${i}`, title, language: 'en' } });
            const v = await prisma.knowledgeArticleVersion.create({
                data: { tenantId: tenant.id, articleId: a.id, versionNumber: 1, contentText, createdById: author.id },
            });
            await prisma.knowledgeArticle.update({ where: { id: a.id }, data: { currentVersionId: v.id } });
            await prisma.knowledgeChunk.create({
                data: { tenantId: tenant.id, articleId: a.id, source: 'kb', sourceType: 'KB', sourceRef: a.id, text: contentText, language: 'en' },
            });
            ids.push(a.id);
        }

        const updates = statements.filter((s) => s.startsWith('UPDATE'));
        expect(updates).toHaveLength(2);
        for (const s of updates) await prisma.$executeRawUnsafe(s);

        for (const [i, [title, content, expected]] of cases.entries()) {
            const a = await prisma.knowledgeArticle.findUniqueOrThrow({ where: { id: ids[i] }, include: { chunks: true } });
            expect([title, a.language]).toEqual([title, expected]);
            expect(a.chunks.map((c) => c.language)).toEqual([expected]);
            expect(articleLanguageFromText(title, content) ?? 'en').toBe(expected);
        }
    });
});
