/**
 * Withdrawn guidance is not cited, even when the reindex job is lost (A4.H
 * "out-of-date guidance", A5.3 "simulate stale retrieval").
 *
 * The queue is down for the whole file: every enqueue rejects, so whatever a
 * question finds was decided by the publish / archive transaction itself or by
 * the check retrieval makes when it reads.
 */
jest.mock('@/app-layer/jobs/queue', () => ({
    ...jest.requireActual('@/app-layer/jobs/queue'),
    enqueue: jest.fn(async () => {
        throw new Error('redis down');
    }),
}));
jest.mock('@/app-layer/ai/provider', () => ({
    ...jest.requireActual('@/app-layer/ai/provider'),
    embeddingBackendConfigured: () => false,
}));

import { MembershipStatus, PrismaClient, Role } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';
import { DB_URL, DB_AVAILABLE } from './db-helper';
import { makeRequestContext } from '../helpers/make-context';
import { hashForLookup } from '@/lib/security/encryption';
import {
    archiveArticle,
    createArticle,
    createArticleVersion,
    publishArticle,
    unarchiveArticle,
    updateArticleMetadata,
} from '@/app-layer/usecases/knowledge';
import { retrieve } from '@/app-layer/ai/rag/retrieve';

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = `stale-${randomUUID().slice(0, 8)}`;
let tenantId = '';
let ctx: ReturnType<typeof makeRequestContext>;

beforeAll(async () => {
    if (!DB_AVAILABLE) return;
    tenantId = (await prisma.tenant.create({ data: { name: TAG, slug: TAG }, select: { id: true } })).id;
    const email = `${TAG}@example.test`;
    const { id: userId } = await prisma.user.create({ data: { email, emailHash: hashForLookup(email) } });
    await prisma.tenantMembership.create({
        data: { tenantId, userId, role: Role.OWNER, status: MembershipStatus.ACTIVE },
    });
    ctx = makeRequestContext('OWNER', { tenantId, userId });
});
afterAll(() => prisma.$disconnect());

/** What a question about the store finds in this farm's own articles. */
const found = async (query = 'Как се проветрява складът?') =>
    (await retrieve(ctx, { query, includeGlobal: false })).map((c) => c.text);

async function published(title: string, text: string): Promise<string> {
    const article = await createArticle(ctx, { title, contentType: 'HTML', content: `<p>${text}</p>` });
    const version = await prisma.knowledgeArticleVersion.findFirstOrThrow({ where: { articleId: article.id } });
    await publishArticle(ctx, article.id, version.id);
    return article.id;
}

describeFn('with the queue down', () => {
    it('a published article is found, a republished one only by its new text, an archived one not at all', async () => {
        const id = await published('Склад', 'Старо: складът се проветрява нощем.');
        expect(await found()).toEqual(['Старо: складът се проветрява нощем.']);

        const v2 = await createArticleVersion(ctx, id, {
            contentType: 'HTML',
            contentText: '<p>Ново: складът се проветрява само при сух въздух.</p>',
        });
        // A draft changes nothing: the published procedure still applies.
        expect(await found()).toEqual(['Старо: складът се проветрява нощем.']);
        await publishArticle(ctx, id, v2.id);
        expect(await found()).toEqual(['Ново: складът се проветрява само при сух въздух.']);

        await archiveArticle(ctx, id);
        expect(await found()).toEqual([]);
        await unarchiveArticle(ctx, id);
        expect(await found()).toEqual(['Ново: складът се проветрява само при сух въздух.']);
        await archiveArticle(ctx, id);
    });

    it('a crop added to an article counts at once', async () => {
        const id = await published('Сеитба', 'Дълбочина на сеитба: пет сантиметра.');
        expect(await found('Дълбочина на сеитба на царевица')).toHaveLength(1);
        await updateArticleMetadata(ctx, id, { cropTags: ['Пшеница'] });
        expect(await found('Дълбочина на сеитба на царевица')).toEqual([]);
        expect(await found('Дълбочина на сеитба на пшеница')).toHaveLength(1);
    });

    it('text left behind by a row that was changed another way is not cited', async () => {
        const id = await published('Торене', 'Амониевата селитра се внася рано напролет.');
        const ask = () => found('Кога се внася селитрата?');
        expect(await ask()).toHaveLength(1);
        await prisma.knowledgeArticle.update({ where: { id }, data: { status: 'ARCHIVED' } });
        // Its chunk is still in the table, and retrieval will not use it.
        expect(await prisma.knowledgeChunk.count({ where: { articleId: id } })).toBe(1);
        expect(await ask()).toEqual([]);
    });
});
