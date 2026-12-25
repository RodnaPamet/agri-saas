/**
 * Every published article's whole text can be found by a question (final
 * review, 2026-12-25): the demo guides are written with their passages, and
 * the hourly sweep writes again those of an article that lost text, or never
 * had any, before this change.
 */
const mockSync = jest.fn();
jest.mock('@/app-layer/services/knowledge-chunks', () => {
    const actual = jest.requireActual('@/app-layer/services/knowledge-chunks');
    mockSync.mockImplementation(actual.syncArticleChunks);
    return { ...actual, syncArticleChunks: (...a: unknown[]) => mockSync(...a) };
});
jest.mock('@/app-layer/ai/provider', () => ({
    ...jest.requireActual('@/app-layer/ai/provider'),
    // An install without an embedding service is repaired too.
    embeddingBackendConfigured: () => false,
}));

import { MembershipStatus, PrismaClient, Role } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';
import { DB_URL, DB_AVAILABLE } from './db-helper';
import { makeRequestContext } from '../helpers/make-context';
import { hashForLookup } from '@/lib/security/encryption';
import { chunkHtmlByParagraph } from '@/app-layer/ai/rag/chunk';
import { retrieve } from '@/app-layer/ai/rag/retrieve';
import { runKnowledgeResync } from '@/app-layer/jobs/reindex-knowledge-article';
import { executorRegistry } from '@/app-layer/jobs/executor-registry';
import { ALL_SEED_ARTICLES, importKnowledge } from '../../scripts/import-knowledge';

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = `resync-${randomUUID().slice(0, 8)}`;

let seq = 0;
async function farm(): Promise<{ tenantId: string; userId: string; slug: string }> {
    const slug = `${TAG}-${++seq}`;
    const tenantId = (await prisma.tenant.create({ data: { name: slug, slug }, select: { id: true } })).id;
    const email = `${slug}@example.test`;
    const { id: userId } = await prisma.user.create({ data: { email, emailHash: hashForLookup(email) } });
    await prisma.tenantMembership.create({ data: { tenantId, userId, role: Role.OWNER, status: MembershipStatus.ACTIVE } });
    return { tenantId, userId, slug };
}

/** An article as the database held it before the change: its rows, and whatever passages it had. */
async function article(
    f: { tenantId: string; userId: string },
    contentText: string,
    passages: string[],
    status: 'PUBLISHED' | 'DRAFT' | 'ARCHIVED' = 'PUBLISHED',
): Promise<string> {
    const slug = `a-${++seq}`;
    const { id } = await prisma.knowledgeArticle.create({
        data: { tenantId: f.tenantId, slug, title: slug, ownerUserId: f.userId, status },
    });
    const v = await prisma.knowledgeArticleVersion.create({
        data: { tenantId: f.tenantId, articleId: id, versionNumber: 1, contentType: 'MARKDOWN', contentText, createdById: f.userId },
    });
    await prisma.knowledgeArticle.update({ where: { id }, data: { currentVersionId: v.id } });
    await prisma.knowledgeChunk.createMany({
        data: passages.map((text, chunkIndex) => ({
            tenantId: f.tenantId, articleId: id, source: slug, sourceType: 'KB' as const, sourceRef: id, text, chunkIndex,
        })),
    });
    return id;
}
const texts = async (articleId: string) =>
    (await prisma.knowledgeChunk.findMany({ where: { articleId }, orderBy: { chunkIndex: 'asc' } })).map((c) => c.text);

afterAll(() => prisma.$disconnect());

describeFn('importKnowledge', () => {
    it('writes each guide with its passages, so a question finds it at once', async () => {
        const f = await farm();
        await expect(importKnowledge(prisma, { tenantSlug: f.slug })).resolves.toMatchObject({
            created: ALL_SEED_ARTICLES.length, skipped: 0,
        });
        const guides = await prisma.knowledgeArticle.findMany({
            where: { tenantId: f.tenantId }, include: { currentVersion: true },
        });
        expect(guides).toHaveLength(ALL_SEED_ARTICLES.length);
        for (const g of guides) {
            const expected = chunkHtmlByParagraph(g.currentVersion!.contentText);
            expect(expected.length).toBeGreaterThan(0);
            expect(await texts(g.id)).toEqual(expected);
        }
        const hits = await retrieve(makeRequestContext('OWNER', f), { query: 'Кога се сее пшеница?', includeGlobal: false });
        expect(hits.length).toBeGreaterThan(0);

        await expect(importKnowledge(prisma, { tenantSlug: f.slug })).resolves.toMatchObject({ created: 0 });
    });

    it('leaves nothing of a guide whose passages could not be written', async () => {
        const f = await farm();
        mockSync.mockRejectedValueOnce(new Error('connection lost'));
        await expect(importKnowledge(prisma, { tenantSlug: f.slug })).rejects.toThrow('connection lost');
        // So the next run writes it, rather than skipping an article with no text.
        expect(await prisma.knowledgeArticle.count({ where: { tenantId: f.tenantId } })).toBe(0);
    });
});

describeFn('the hourly repair', () => {
    const long = Array.from({ length: 200 }, (_, i) => `Стъпка ${i + 1}: проверете дюзите, преди да започнете.`).join(' ');

    it('writes again an article that was cut, and one that never had passages', async () => {
        const f = await farm();
        const cut = await article(f, `${long}\n\nНакрая измийте пръскачката.`, [`${long}`.slice(0, 4000)]);
        const missing = await article(f, 'Първи абзац.\n\nВтори абзац.', []);
        const healthy = await article(f, 'Един абзац.', ['Един абзац.']);
        const draft = await article(f, 'Чернова.', [], 'DRAFT');
        const empty = await article(f, '<p> </p>', []);
        const before = await prisma.knowledgeChunk.findFirstOrThrow({ where: { articleId: healthy } });

        // Through the executor: the hourly job is what runs in production.
        await executorRegistry.execute('embed-chunks-sweep', {});

        expect((await texts(cut)).join(' ')).toBe(`${long} Накрая измийте пръскачката.`);
        expect(await texts(missing)).toEqual(['Първи абзац.', 'Втори абзац.']);
        expect(await texts(draft)).toEqual([]);
        expect(await texts(empty)).toEqual([]);
        // An article that has its text keeps its rows, and so its vectors.
        expect(await prisma.knowledgeChunk.findFirstOrThrow({ where: { articleId: healthy } })).toEqual(before);

        // Once written, an article is not found again.
        mockSync.mockClear();
        await runKnowledgeResync();
        expect(mockSync.mock.calls.filter(([, tenantId]) => tenantId === f.tenantId)).toEqual([]);
    });

    it('goes on after one article fails, and leaves a deleted farm alone', async () => {
        const gone = await farm();
        const left = await article(gone, 'Текст.', []);
        await prisma.tenant.update({ where: { id: gone.tenantId }, data: { deletedAt: new Date() } });
        const f = await farm();
        const ids = [await article(f, 'Едно.', []), await article(f, 'Две.', [])];
        // The first of this farm's own: another file's articles are not its business.
        const real = mockSync.getMockImplementation()!;
        let refused = false;
        mockSync.mockImplementation((db, tenantId, id) => {
            if (tenantId !== f.tenantId || refused) return real(db, tenantId, id);
            refused = true;
            return Promise.reject(new Error('lock timeout'));
        });

        const reading = await runKnowledgeResync();
        expect(reading.failed).toBe(1);
        expect((await Promise.all(ids.map(texts))).flat()).toHaveLength(1);
        expect(await texts(left)).toEqual([]);

        await runKnowledgeResync();
        expect((await Promise.all(ids.map(texts))).flat().sort()).toEqual(['Две.', 'Едно.']);
    });
});
