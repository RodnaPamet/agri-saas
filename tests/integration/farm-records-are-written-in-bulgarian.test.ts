/**
 * What the product writes INTO a farm's own records is in the farm's language
 * (#3864): the expiring-document task, the sample rows, and no starter tasks.
 *
 * Reads go through `withTenantDb`, because `Task.description` is under the
 * farm's own key and reads as ciphertext outside it.
 */
import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { DB_AVAILABLE } from './db-helper';
import { prismaTestClient } from '../helpers/db';
import { createTenant, createUser } from '../helpers/factories';
import { makeRequestContext } from '../helpers/make-context';
import { withTenantDb } from '@/lib/db-context';
import { runWithRequestContext } from '@/lib/observability/context';
import { resolveSystemUserId } from '@/lib/auth/system-user';
import { createDateFormatters } from '@/lib/format-date';
import { runEvidenceRetentionNotifications } from '@/app-layer/jobs/retention-notifications';
import { loadSampleData, clearSampleData } from '@/app-layer/usecases/sample-data';
import { startOnboarding, completeOnboardingStep } from '@/app-layer/usecases/onboarding';

jest.setTimeout(60_000);
const describeFn = DB_AVAILABLE ? describe : describe.skip;
const DAY = 86_400_000;
const CYRILLIC = /[а-я]/i;
const LATIN_WORD = /[A-Za-z]{2,}/;

describeFn('records written into a farm (integration)', () => {
    const prisma = prismaTestClient() as PrismaClient;

    async function farm(
        members: { role: 'OWNER' | 'EDITOR'; status: 'ACTIVE' | 'REMOVED'; uiLanguage: string }[],
    ) {
        const tenantId = randomUUID();
        await createTenant(prisma, { id: tenantId, slug: `lang-${tenantId.slice(0, 8)}` });
        const userIds: string[] = [];
        for (const [i, m] of members.entries()) {
            const userId = randomUUID();
            await createUser(prisma, { id: userId, email: `${userId}@test.local` });
            await prisma.user.update({ where: { id: userId }, data: { uiLanguage: m.uiLanguage } });
            await prisma.tenantMembership.create({
                data: {
                    tenantId, userId, role: m.role, status: m.status,
                    createdAt: new Date(Date.now() - (members.length - i) * DAY),
                },
            });
            userIds.push(userId);
        }
        return { tenantId, userIds };
    }

    async function expiring(tenantId: string, title = 'Договор 12') {
        return prisma.evidence.create({
            data: { tenantId, title, type: 'TEXT', retentionUntil: new Date(Date.now() + 5 * DAY) },
        });
    }
    const tasksOf = (tenantId: string) =>
        withTenantDb(tenantId, (db) =>
            db.task.findMany({ where: { tenantId }, select: { title: true, description: true } }),
        );

    afterAll(async () => {
        await prisma.$disconnect();
    });

    describe('the expiring-document task', () => {
        it('is Bulgarian, date included, for a Bulgarian owner', async () => {
            const { tenantId } = await farm([{ role: 'OWNER', status: 'ACTIVE', uiLanguage: 'bg' }]);
            const ev = await expiring(tenantId);
            await runEvidenceRetentionNotifications({ tenantId });

            const [task, ...rest] = await tasksOf(tenantId);
            expect(rest).toEqual([]);
            expect(task.title).toContain('Договор 12');
            expect(task.description).toContain(createDateFormatters('bg').formatDate(ev.retentionUntil));
            for (const text of [task.title, task.description!]) {
                expect(text).toMatch(CYRILLIC);
                expect(text).not.toMatch(LATIN_WORD);
                expect(text).not.toMatch(/[{}]/);
            }
        });

        it('follows the longest-standing ACTIVE owner, not a former owner or an editor', async () => {
            const { tenantId } = await farm([
                { role: 'OWNER', status: 'REMOVED', uiLanguage: 'bg' },
                { role: 'EDITOR', status: 'ACTIVE', uiLanguage: 'bg' },
                { role: 'OWNER', status: 'ACTIVE', uiLanguage: 'en' },
                { role: 'OWNER', status: 'ACTIVE', uiLanguage: 'bg' },
            ]);
            await expiring(tenantId, 'Lease 12');
            await runEvidenceRetentionNotifications({ tenantId });

            const [task] = await tasksOf(tenantId);
            expect(task.title).toBe('Renew an expiring document: Lease 12');
            expect(task.description).not.toMatch(CYRILLIC);
        });

        it('falls back to Bulgarian for a farm with no owner', async () => {
            const { tenantId } = await farm([]);
            await expiring(tenantId);
            await runEvidenceRetentionNotifications({ tenantId });
            const [task] = await tasksOf(tenantId);
            expect(task.title).toMatch(CYRILLIC);
            expect(task.title).not.toMatch(LATIN_WORD);
        });

        it('makes no second task beside one already written in English', async () => {
            const { tenantId } = await farm([{ role: 'OWNER', status: 'ACTIVE', uiLanguage: 'bg' }]);
            const ev = await expiring(tenantId);
            const createdByUserId = await resolveSystemUserId(tenantId);
            const old = 'Refresh expiring evidence: Договор 12';
            await withTenantDb(tenantId, async (db) => {
                const t = await db.task.create({
                    data: { tenantId, type: 'IMPROVEMENT', title: old, status: 'OPEN', createdByUserId },
                    select: { id: true },
                });
                await db.taskLink.create({
                    data: { tenantId, taskId: t.id, entityType: 'EVIDENCE', entityId: ev.id },
                });
            });

            const out = await runEvidenceRetentionNotifications({ tenantId });
            expect(out).toMatchObject({ scanned: 1, tasksCreated: 0, skippedDuplicate: 1 });
            expect((await tasksOf(tenantId)).map((t) => t.title)).toEqual([old]);
        });
    });

    it('sample data names its rows in Bulgarian and plants the wheat on the wheat parcel', async () => {
        const { tenantId, userIds } = await farm([{ role: 'OWNER', status: 'ACTIVE', uiLanguage: 'bg' }]);
        const ctx = makeRequestContext('OWNER', { tenantId, userId: userIds[0] });
        await runWithRequestContext({ requestId: randomUUID(), tenantId, userId: userIds[0] } as never, () =>
            loadSampleData(ctx),
        );

        const rows = await withTenantDb(tenantId, async (db) => ({
            locations: await db.location.findMany({ where: { tenantId }, select: { name: true, description: true } }),
            parcels: await db.parcel.findMany({ where: { tenantId }, select: { name: true } }),
            entries: await db.logEntry.findMany({ where: { tenantId }, select: { title: true, notes: true } }),
            plantings: await db.planting.findMany({
                where: { tenantId },
                select: { parcel: { select: { cropType: true } } },
            }),
        }));
        const texts = [...rows.locations, ...rows.parcels, ...rows.entries]
            .flatMap((r) => Object.values(r) as string[])
            .map((s) => s.split(/<\/?p>/).join(''));
        expect(texts.length).toBeGreaterThanOrEqual(9);
        expect(texts.filter((s) => !CYRILLIC.test(s) || LATIN_WORD.test(s))).toEqual([]);
        // The stored crop is a catalogue key the screens translate.
        expect(rows.plantings).toEqual([{ parcel: { cropType: 'Wheat' } }]);
        await clearSampleData(ctx);
    });

    it('finishing the set-up wizard adds no tasks', async () => {
        const { tenantId, userIds } = await farm([{ role: 'OWNER', status: 'ACTIVE', uiLanguage: 'bg' }]);
        const ctx = makeRequestContext('OWNER', { tenantId, userId: userIds[0] });
        await startOnboarding(ctx);
        await completeOnboardingStep(ctx, 'COMPANY_PROFILE');
        const done = await completeOnboardingStep(ctx, 'TEAM_SETUP');
        expect(done.completedSteps).toEqual(['COMPANY_PROFILE', 'TEAM_SETUP']);
        expect(await tasksOf(tenantId)).toEqual([]);
    });
});
