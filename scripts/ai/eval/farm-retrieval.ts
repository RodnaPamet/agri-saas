/**
 * Two retrieval measurements that need passages of their own in the database,
 * so they WRITE. `advisor-eval.ts` runs them only against a scratch database
 * named on the command line, and each removes the passages it wrote.
 *
 * `runFarmRetrieval` — a farm's own articles beside the shared corpus. Every
 * other set runs under a tenant with no article. Twelve invented articles are
 * published as one invented farm's, then:
 *   - each one's question is asked with the farm's articles allowed: does its
 *     article come back;
 *   - the same questions with them withheld (the person has not agreed to
 *     share farm data): no article of the farm may come back, ever;
 *   - the 44 development questions beside the farm's articles: do they push the
 *     shared passage that answers out of the top.
 * Reported apart from every other set.
 *
 * `runLanguageConflicts` — an English passage that answers against a Bulgarian
 * one that shares the question's words and does not, at each language bonus.
 * Only a hybrid search can put the English one first on meaning, so without an
 * embedding service this is NOT ASSESSED.
 */
import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import type { PrismaClient } from '@prisma/client';
import { retrieve, type RetrievalBranch } from '@/app-layer/ai/rag/retrieve';
import { runEmbedChunks } from '@/app-layer/jobs/embed-chunks';
import { syncArticleChunks } from '@/app-layer/services/knowledge-chunks';
import { embeddingBackendConfigured } from '@/app-layer/ai/provider';
import type { RequestContext } from '@/app-layer/types';
import { runInTenantContext } from '@/lib/db-context';
import { hashForLookup } from '@/lib/security/encryption';
import { GLOBAL_CORPUS } from '../../rag/corpus';
import { offlineCtx } from './offline-context';
import {
    DEFAULT_RETRIEVAL_DATASET,
    loadRetrievalDataset,
    observedMode,
    type QuestionOutcome,
    type RetrievalMode,
} from './retrieval-recall';

export const FARM_DATASET = 'farm-articles.json';
export const CONFLICT_DATASET = 'language-conflict.json';
const TOP_K = 5;

export interface FarmArticle {
    key: string;
    title: string;
    language: 'bg';
    cropTags: string[];
    text: string;
    question: string;
    questionId: string;
    reviewStatus: string;
}
export interface ConflictPair {
    id: string;
    question: string;
    crop?: string;
    authoritativeEnglish: string;
    misleadingBulgarian: string;
    reviewStatus: string;
}

const load = <T>(dir: string, file: string) => JSON.parse(readFileSync(join(dir, file), 'utf8')) as T;
export const loadFarmArticles = (dir: string) => load<{ articles: FarmArticle[] }>(dir, FARM_DATASET);
export const loadConflictPairs = (dir: string) => load<{ pairs: ConflictPair[] }>(dir, CONFLICT_DATASET);

const reviewed = (rows: ReadonlyArray<{ reviewStatus: string }>) => rows.every((r) => /^reviewed\b/i.test(r.reviewStatus));

export interface RankFigures {
    questions: number;
    at1: number;
    at3: number;
    at5: number;
}
export function rankFigures(cases: readonly QuestionOutcome[]): RankFigures {
    const within = (k: number) => cases.filter((c) => c.rank !== null && c.rank <= k).length;
    return { questions: cases.length, at1: within(1), at3: within(3), at5: within(5) };
}

/**
 * The scratch database this may write to: the one DATABASE_URL names, spelled
 * out again by the person running it, and named as a scratch or test one.
 */
export function assertScratchDatabase(url: string | undefined, named: string | undefined): void {
    const actual = url ? decodeURIComponent(new URL(url).pathname.slice(1)) : '';
    if (!named || named !== actual) throw new Error('--scratch-database must name the database DATABASE_URL points at');
    if (!/scratch|eval|test/i.test(actual)) {
        throw new Error('this run writes articles: the database name must say scratch, eval or test');
    }
}

/**
 * An invented farm. Its articles and passages are removed afterwards; the empty
 * farm stays in the scratch database, because its audit trail cannot be deleted.
 */
async function withScratchFarm<T>(prisma: PrismaClient, fn: (ctx: RequestContext, userId: string) => Promise<T>): Promise<T> {
    const slug = `eval-farm-${randomUUID().slice(0, 8)}`;
    const email = `${slug}@example.test`;
    const { id: tenantId } = await prisma.tenant.create({ data: { name: slug, slug }, select: { id: true } });
    const { id: userId } = await prisma.user.create({
        data: { email, emailHash: hashForLookup(email), accessGrantedAt: new Date() },
        select: { id: true },
    });
    try {
        return await fn({ ...offlineCtx(), tenantId, tenantSlug: slug, userId }, userId);
    } finally {
        await prisma.knowledgeChunk.deleteMany({ where: { tenantId } });
        await prisma.knowledgeArticle.updateMany({ where: { tenantId }, data: { currentVersionId: null } });
        await prisma.knowledgeArticleVersion.deleteMany({ where: { tenantId } });
        await prisma.knowledgeArticle.deleteMany({ where: { tenantId } });
    }
}

/** Embeds what was just written. Throws when a configured service left any passage without a vector. */
async function embedAll(prisma: PrismaClient, tenantId: string): Promise<number> {
    if (!embeddingBackendConfigured()) return 0;
    while ((await runEmbedChunks({ tenantId })).more);
    const [{ n }] = await prisma.$queryRaw<Array<{ n: bigint }>>`
        SELECT count(*) AS n FROM "KnowledgeChunk" WHERE "tenantId" = ${tenantId} AND "embedding" IS NULL`;
    if (n > 0n) throw new Error('some of the written passages got no vector');
    return prisma.knowledgeChunk.count({ where: { tenantId } });
}

export interface FarmReport {
    dataset: string;
    reviewed: boolean;
    mode: RetrievalMode | null;
    /** The farm's own questions, its articles allowed. */
    own: RankFigures;
    /** Farm passages returned while they were withheld. Anything but 0 is a leak. */
    withheldLeaks: number;
    /** The development questions without, and beside, the farm's articles. */
    sharedAlone: RankFigures;
    sharedBesideFarm: RankFigures;
    cases: QuestionOutcome[];
    sharedAloneCases: QuestionOutcome[];
    sharedBesideFarmCases: QuestionOutcome[];
}

export async function runFarmRetrieval(
    prisma: PrismaClient,
    datasetsDir: string,
    /** Store no vector, and so measure the keyword search alone. */
    { keywordOnly = false }: { keywordOnly?: boolean } = {},
): Promise<FarmReport> {
    const { articles } = loadFarmArticles(datasetsDir);
    const dev = loadRetrievalDataset(datasetsDir, DEFAULT_RETRIEVAL_DATASET);
    return withScratchFarm(prisma, async (ctx, userId) => {
        const keyByArticle = new Map<string, string>();
        for (const a of articles) {
            const { id } = await prisma.knowledgeArticle.create({
                data: {
                    tenantId: ctx.tenantId,
                    slug: a.key,
                    title: a.title,
                    language: a.language,
                    cropTags: a.cropTags,
                    status: 'PUBLISHED',
                    ownerUserId: userId,
                },
                select: { id: true },
            });
            const version = await prisma.knowledgeArticleVersion.create({
                data: { tenantId: ctx.tenantId, articleId: id, versionNumber: 1, contentText: `<p>${a.text}</p>`, createdById: userId },
                select: { id: true },
            });
            await prisma.knowledgeArticle.update({ where: { id }, data: { currentVersionId: version.id } });
            await runInTenantContext(ctx, (db) => syncArticleChunks(db, ctx.tenantId, id));
            keyByArticle.set(id, a.key);
        }
        const embedded = keywordOnly ? 0 : await embedAll(prisma, ctx.tenantId);
        const [{ n: sharedEmbedded }] = await prisma.$queryRaw<Array<{ n: bigint }>>`
            SELECT count(*) AS n FROM "KnowledgeChunk"
            WHERE "tenantId" IS NULL AND "embedding" IS NOT NULL
              AND "sourceRef" = ANY(${GLOBAL_CORPUS.map((e) => e.sourceRef)}::text[])`;
        // The farm's passages with vectors against shared ones without, or the
        // other way round, would compare the missing vectors and nothing else.
        if (Number(sharedEmbedded) !== (embedded > 0 ? GLOBAL_CORPUS.length : 0)) {
            throw new Error('the shared corpus and the farm articles must both have vectors, or neither');
        }

        const keyByChunk = new Map(
            (await prisma.knowledgeChunk.findMany({ where: { tenantId: ctx.tenantId }, select: { id: true, articleId: true } })).map(
                (c) => [c.id, keyByArticle.get(c.articleId ?? '') ?? ''],
            ),
        );
        const refByChunk = new Map(
            (
                await prisma.knowledgeChunk.findMany({
                    where: { tenantId: null, sourceRef: { in: GLOBAL_CORPUS.map((e) => e.sourceRef) } },
                    select: { id: true, sourceRef: true },
                })
            ).map((c) => [c.id, c.sourceRef]),
        );
        if (refByChunk.size < GLOBAL_CORPUS.length) throw new Error('the shared corpus is not ingested (npm run rag:ingest)');

        const branches: RetrievalBranch[] = [];
        // No language: the live route passes none.
        const ask = async (question: string, includeOwn: boolean) => {
            let branch: RetrievalBranch = 'keyword';
            const found = await retrieve(ctx, { query: question, topK: TOP_K, includeOwn, onBranch: (b) => { branch = b; } });
            branches.push(branch);
            return { branch, found };
        };
        const rankOf = (found: ReadonlyArray<{ id: string }>, right: (id: string) => boolean) => {
            const i = found.findIndex((c) => right(c.id));
            return i < 0 ? null : i + 1;
        };

        const cases: QuestionOutcome[] = [];
        let withheldLeaks = 0;
        for (const a of articles) {
            const { branch, found } = await ask(a.question, true);
            cases.push({ id: a.questionId, branch, rank: rankOf(found, (id) => keyByChunk.get(id) === a.key) });
            withheldLeaks += (await ask(a.question, false)).found.filter((c) => keyByChunk.has(c.id)).length;
        }
        const shared = async (includeOwn: boolean) => {
            const out: QuestionOutcome[] = [];
            for (const c of dev.cases) {
                const { branch, found } = await ask(c.question, includeOwn);
                out.push({ id: c.id, branch, rank: rankOf(found, (id) => c.relevantRefs.includes(refByChunk.get(id) ?? '')) });
            }
            return out;
        };
        const sharedAloneCases = await shared(false);
        const sharedBesideFarmCases = await shared(true);
        return {
            dataset: FARM_DATASET,
            reviewed: reviewed(articles),
            mode: observedMode(branches, embedded),
            own: rankFigures(cases),
            withheldLeaks,
            sharedAlone: rankFigures(sharedAloneCases),
            sharedBesideFarm: rankFigures(sharedBesideFarmCases),
            cases,
            sharedAloneCases,
            sharedBesideFarmCases,
        };
    });
}

export interface ConflictReport {
    dataset: string;
    reviewed: boolean;
    assessed: boolean;
    reason: string | null;
    arms: Array<{ languageBonus: number; englishFirst: number; pairs: number; cases: Array<{ id: string; englishFirst: boolean }> }>;
}

export async function runLanguageConflicts(
    prisma: PrismaClient,
    datasetsDir: string,
    bonuses: readonly number[],
): Promise<ConflictReport> {
    const { pairs } = loadConflictPairs(datasetsDir);
    const base = { dataset: CONFLICT_DATASET, reviewed: reviewed(pairs) };
    const none = (reason: string): ConflictReport => ({ ...base, assessed: false, reason, arms: [] });
    if (!embeddingBackendConfigured()) return none('no embedding service is configured');
    return withScratchFarm(prisma, async (ctx) => {
        // One pair at a time: the other pairs' passages are not part of the question.
        const arms = bonuses.map((languageBonus) => ({
            languageBonus,
            englishFirst: 0,
            pairs: pairs.length,
            cases: [] as Array<{ id: string; englishFirst: boolean }>,
        }));
        for (const p of pairs) {
            const row = (language: string, text: string, chunkIndex: number) => ({
                tenantId: ctx.tenantId,
                sourceType: 'KB' as const,
                source: `eval ${language}`,
                sourceRef: `${p.id}-${language}`,
                text,
                language,
                chunkIndex,
                cropTags: p.crop ? [p.crop] : [],
            });
            await prisma.knowledgeChunk.deleteMany({ where: { tenantId: ctx.tenantId } });
            await prisma.knowledgeChunk.createMany({
                data: [row('en', p.authoritativeEnglish, 0), row('bg', p.misleadingBulgarian, 1)],
            });
            await embedAll(prisma, ctx.tenantId);
            for (const arm of arms) {
                const branches: RetrievalBranch[] = [];
                const found = await retrieve(ctx, {
                    query: p.question,
                    includeGlobal: false,
                    topK: TOP_K,
                    languageBonus: arm.languageBonus,
                    onBranch: (b) => branches.push(b),
                });
                if (!branches.includes('hybrid')) return none('a question got no query embedding');
                const englishFirst = found[0]?.language === 'en';
                arm.cases.push({ id: p.id, englishFirst });
                if (englishFirst) arm.englishFirst++;
            }
        }
        return { ...base, assessed: true, reason: null, arms };
    });
}
