/**
 * A rule a record has on its own page holds on the other ways to reach it.
 *
 * Each case pairs the refusal with the same call by somebody entitled to it:
 * a usecase that refuses everybody would pass the refusals alone.
 */
import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';

import { DB_AVAILABLE } from './db-helper';
import { prismaTestClient } from '../helpers/db';
import { createTenant, createUser } from '../helpers/factories';
import { makeRequestContext } from '../helpers/make-context';
import { updateEvidenceRetention } from '@/app-layer/usecases/evidence-retention';
import { deleteLogEntry, updateLogEntry } from '@/app-layer/usecases/journal';
import { getArticle } from '@/app-layer/usecases/knowledge';
import { getUnifiedSearch } from '@/app-layer/usecases/search';
import { bulkAssignTasks, bulkSetTaskDueDate } from '@/app-layer/usecases/task';

jest.setTimeout(60_000);
const describeFn = DB_AVAILABLE ? describe : describe.skip;
const DAY = 86_400_000;

describeFn('record rules hold on every path (integration)', () => {
    const prisma = prismaTestClient() as PrismaClient;
    const tenantId = randomUUID();
    const tenantSlug = `rec-${tenantId.slice(0, 8)}`;
    const creator = randomUUID();
    const colleague = randomUUID();
    const admin = randomUUID();
    const ctx = (role: 'ADMIN' | 'EDITOR' | 'READER', userId: string) =>
        makeRequestContext(role, { tenantId, tenantSlug, userId });

    beforeAll(async () => {
        await createTenant(prisma, { id: tenantId, slug: tenantSlug });
        for (const [id, role] of [[creator, 'EDITOR'], [colleague, 'EDITOR'], [admin, 'ADMIN']] as const) {
            await createUser(prisma, { id, email: `${id}@test.local` });
            await prisma.tenantMembership.create({ data: { tenantId, userId: id, role, status: 'ACTIVE' } });
        }
    });
    afterAll(async () => {
        await prisma.$disconnect();
    });

    const task = (createdByUserId: string, extra: Record<string, unknown> = {}) =>
        prisma.task.create({ data: { tenantId, title: 'spray', createdByUserId, ...extra } });
    const auditCount = (entityId: string) => prisma.auditLog.count({ where: { tenantId, entityId } });

    describe('bulk due date follows the single task’s edit rule', () => {
        const due = '2027-03-01T00:00:00.000Z';

        it('refuses the whole selection when one task is somebody else’s', async () => {
            const [mine, theirs] = [await task(colleague), await task(creator)];
            await expect(
                bulkSetTaskDueDate(ctx('EDITOR', colleague), [mine.id, theirs.id], due),
            ).rejects.toMatchObject({ code: 'TASK_EDIT_NOT_PERMITTED', details: { refusedTaskIds: [theirs.id] } });
            const after = await prisma.task.findMany({ where: { id: { in: [mine.id, theirs.id] } } });
            expect(after.map((t) => t.dueAt)).toEqual([null, null]);
        });

        it('lets the creator, and an admin, move it', async () => {
            const own = await task(creator);
            for (const c of [ctx('EDITOR', creator), ctx('ADMIN', admin)]) {
                expect(await bulkSetTaskDueDate(c, [own.id], due)).toEqual({ count: 1 });
            }
        });

        it('records nothing for an id that matched nothing', async () => {
            const own = await task(creator);
            const ghost = randomUUID();
            await bulkSetTaskDueDate(ctx('EDITOR', creator), [own.id, ghost], due);
            await bulkAssignTasks(ctx('EDITOR', creator), [own.id, ghost], colleague);
            expect(await auditCount(ghost)).toBe(0);
            expect(await auditCount(own.id)).toBeGreaterThanOrEqual(2);
        });
    });

    describe('a journal row of a treatment follows the treatment’s rule', () => {
        const entry = (treatmentGroupId: string) =>
            prisma.logEntry.create({
                data: { tenantId, type: 'OBSERVATION', title: 'row', occurredAt: new Date(), treatmentGroupId, createdByUserId: creator },
            });

        it('refuses a colleague who did not record it, on edit and on delete', async () => {
            const handle = randomUUID();
            await task(creator, { treatmentGroupId: handle });
            const row = await entry(handle);
            await expect(updateLogEntry(ctx('EDITOR', colleague), row.id, { title: 'x' })).rejects.toMatchObject({ code: 'TREATMENT_EDIT_NOT_PERMITTED' });
            await expect(deleteLogEntry(ctx('EDITOR', colleague), row.id)).rejects.toMatchObject({ code: 'TREATMENT_DELETE_NOT_PERMITTED' });
            expect((await prisma.logEntry.findUniqueOrThrow({ where: { id: row.id } })).title).toBe('row');

            await updateLogEntry(ctx('EDITOR', creator), row.id, { title: 'fixed' });
            await deleteLogEntry(ctx('ADMIN', admin), row.id);
            expect(await prisma.logEntry.count({ where: { id: row.id } })).toBe(0);
        });

        it('leaves an ordinary note open to every writer', async () => {
            const row = await entry(randomUUID());
            await updateLogEntry(ctx('EDITOR', colleague), row.id, { title: 'x' });
            await deleteLogEntry(ctx('EDITOR', colleague), row.id);
            expect(await prisma.logEntry.count({ where: { id: row.id } })).toBe(0);
        });
    });

    describe('an unpublished article is a writer’s', () => {
        const word = `zyx${tenantId.slice(0, 6)}`;
        const article = async (status: 'DRAFT' | 'PUBLISHED' | 'ARCHIVED') => {
            const a = await prisma.knowledgeArticle.create({
                data: { tenantId, title: `${word} ${status}`, slug: `${word}-${status}-${randomUUID().slice(0, 6)}`, status },
            });
            const versions = [];
            for (const versionNumber of [1, 2]) {
                versions.push(await prisma.knowledgeArticleVersion.create({
                    data: { tenantId, articleId: a.id, versionNumber, contentText: `edition ${versionNumber}`, createdById: creator },
                }));
            }
            await prisma.knowledgeArticle.update({ where: { id: a.id }, data: { currentVersionId: versions[0].id } });
            return a.id;
        };
        const reader = () => ctx('READER', colleague);

        it('is not found, and not in search, for a reader', async () => {
            const [draft, archived, published] = [await article('DRAFT'), await article('ARCHIVED'), await article('PUBLISHED')];
            for (const id of [draft, archived]) {
                await expect(getArticle(reader(), id)).rejects.toMatchObject({ code: 'ARTICLE_NOT_FOUND' });
            }
            const hits = async (c: ReturnType<typeof reader>) =>
                (await getUnifiedSearch(c, word)).hits.filter((h) => h.type === 'knowledge').map((h) => h.id).sort();
            expect(await hits(reader())).toEqual([published]);
            expect(await hits(ctx('EDITOR', creator))).toEqual([draft, archived, published].sort());

            // The published one, without the draft of its next edition.
            expect((await getArticle(reader(), published)).versions.map((v) => v.versionNumber)).toEqual([1]);
            expect((await getArticle(ctx('EDITOR', creator), published)).versions.map((v) => v.versionNumber)).toEqual([2, 1]);
            expect((await getArticle(ctx('EDITOR', creator), draft)).id).toBe(draft);
        });
    });

    describe('only an admin brings the end of retention closer', () => {
        const at = (days: number) => new Date(Date.now() + days * DAY).toISOString();
        const evidence = (days: number | null) =>
            prisma.evidence.create({
                data: { tenantId, title: 'soil test', type: 'TEXT', retentionUntil: days === null ? null : new Date(Date.now() + days * DAY) },
            });

        it.each([
            ['a past date on an open record', null, { retentionUntil: at(-1) }],
            ['an earlier date', 60, { retentionUntil: at(10) }],
            ['a derived date that is earlier', 60, { retentionPolicy: 'DAYS_AFTER_UPLOAD', retentionDays: 1 }],
        ])('refuses an editor %s, and lets an admin', async (_name, stored, data) => {
            const ev = await evidence(stored);
            await expect(updateEvidenceRetention(ctx('EDITOR', creator), ev.id, data)).rejects.toMatchObject({
                code: 'EVIDENCE_RETENTION_SHORTEN_NOT_PERMITTED',
            });
            expect((await prisma.evidence.findUniqueOrThrow({ where: { id: ev.id } })).retentionUntil).toEqual(ev.retentionUntil);
            await updateEvidenceRetention(ctx('ADMIN', admin), ev.id, data);
        });

        it('lets an editor set a first date, extend it and clear it', async () => {
            const ev = await evidence(null);
            for (const retentionUntil of [at(30), at(90), null]) {
                await updateEvidenceRetention(ctx('EDITOR', creator), ev.id, { retentionUntil });
            }
            expect((await prisma.evidence.findUniqueOrThrow({ where: { id: ev.id } })).retentionUntil).toBeNull();
        });
    });
});
