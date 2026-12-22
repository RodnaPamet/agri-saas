/**
 * A deployment-wide sweep reads every farm, however much one farm holds.
 *
 * «The N oldest rows anywhere» hands the whole read to the farm with the
 * longest backlog and leaves the others silently unread. Farm A here holds
 * more old rows than one farm's quota; farm B holds one row, newer than all of
 * them, which must still be found.
 */
import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';

import { DB_AVAILABLE } from './db-helper';
import { prismaTestClient } from '../helpers/db';
import { createTenant, createUser } from '../helpers/factories';

const mockExtract = jest.fn();
jest.mock('@/app-layer/ai/memory-extractor', () => ({
    extractMemoryPoints: (...a: unknown[]) => mockExtract(...a),
}));
const mockFlag = jest.fn();
jest.mock('@/lib/feature-flags', () => ({
    ...jest.requireActual('@/lib/feature-flags'),
    isFeatureEnabled: (...a: unknown[]) => mockFlag(...a),
}));

import { runDeadlineMonitor } from '@/app-layer/jobs/deadline-monitor';
import { runEvidenceExpiryMonitor } from '@/app-layer/jobs/evidence-expiry-monitor';
import { runMemoryExtract } from '@/app-layer/jobs/memory-extract';
import { PER_FARM_SCAN_CAP } from '@/app-layer/jobs/per-farm-scan';
import { AI_CONSENT_VERSION } from '@/lib/legal/ai-consent';

jest.setTimeout(120_000);
const describeFn = DB_AVAILABLE ? describe : describe.skip;
const DAY = 86_400_000;

describeFn('deployment-wide sweeps are fair across farms (integration)', () => {
    const prisma = prismaTestClient() as PrismaClient;
    const farmA = randomUUID();
    const farmB = randomUUID();
    const userA = randomUUID();
    const userB = randomUUID();
    const userOff = randomUUID();
    const many = PER_FARM_SCAN_CAP + 5;

    beforeAll(async () => {
        await createTenant(prisma, { id: farmA, slug: `fair-a-${farmA.slice(0, 8)}` });
        await createTenant(prisma, { id: farmB, slug: `fair-b-${farmB.slice(0, 8)}` });
        for (const id of [userA, userB, userOff]) {
            await createUser(prisma, { id, email: `${id}@test.local` });
            await prisma.user.update({ where: { id }, data: {
                // Both switches: remembered notes are «extra data», so the
                // memory-extract queue reads only people with the second one on.
                aiConsentAt: new Date(), aiConsentVersion: AI_CONSENT_VERSION,
                aiExtraDataConsentAt: new Date(), aiExtraDataConsentVersion: AI_CONSENT_VERSION,
            } });
        }
    });

    afterAll(async () => {
        for (const tenantId of [farmA, farmB]) {
            await prisma.task.deleteMany({ where: { tenantId } });
            await prisma.evidence.deleteMany({ where: { tenantId } });
            await prisma.assistantTurn.deleteMany({ where: { conversation: { tenantId } } });
            await prisma.assistantConversation.deleteMany({ where: { tenantId } });
        }
        await prisma.$disconnect();
    });

    it('finds one farm’s due task beside another farm’s long backlog, and caps the backlog', async () => {
        await prisma.task.createMany({
            data: Array.from({ length: many }, (_, i) => ({
                tenantId: farmA, title: `old ${i}`, createdByUserId: userA, dueAt: new Date(i * 1000),
            })),
        });
        await prisma.task.create({
            data: { tenantId: farmB, title: 'mine', createdByUserId: userB, dueAt: new Date(Date.now() + DAY) },
        });

        const { items } = await runDeadlineMonitor();
        expect(items.filter((i) => i.tenantId === farmB).map((i) => i.name)).toEqual(['mine']);
        expect(items.filter((i) => i.tenantId === farmA)).toHaveLength(PER_FARM_SCAN_CAP);
    });

    it('does the same for evidence', async () => {
        await prisma.evidence.createMany({
            data: Array.from({ length: many }, (_, i) => ({
                tenantId: farmA, title: `old ${i}`, type: 'TEXT' as const, retentionUntil: new Date(i * 1000),
            })),
        });
        await prisma.evidence.create({
            data: { tenantId: farmB, title: 'mine', type: 'TEXT', retentionUntil: new Date(Date.now() + DAY) },
        });
        const { items } = await runEvidenceExpiryMonitor();
        expect(items.filter((i) => i.tenantId === farmB).map((i) => i.name)).toEqual(['mine']);
        expect(items.filter((i) => i.tenantId === farmA)).toHaveLength(PER_FARM_SCAN_CAP);
    });

    it('extracts each farm’s conversations in turn, and lets skipped ones hold nobody up', async () => {
        const conversation = async (tenantId: string, userId: string, minutesAgo: number) => {
            const c = await prisma.assistantConversation.create({
                data: { tenantId, userId, lastTurnAt: new Date(Date.now() - minutesAgo * 60_000) },
            });
            await prisma.assistantTurn.create({
                data: { conversationId: c.id, tenantId, role: 'user', content: 'question' },
            });
            return c.id;
        };
        // Farm A: three skipped people's rows and then three of its own, all
        // older than farm B's one.
        for (let i = 0; i < 3; i += 1) await conversation(farmA, userOff, 1000 - i);
        for (let i = 0; i < 3; i += 1) await conversation(farmA, userA, 900 - i);
        const b = await conversation(farmB, userB, 60);

        mockFlag.mockImplementation(async (_k: string, id: string) => id !== userOff);
        mockExtract.mockResolvedValue({ points: [], discarded: [] });

        await runMemoryExtract({ limit: 2 });

        const done = await prisma.assistantConversation.findMany({
            where: { tenantId: { in: [farmA, farmB] }, extractedAt: { not: null } },
            select: { id: true, tenantId: true },
        });
        expect(done.map((d) => d.id)).toContain(b);
        // The batch still bounds the work, and farm A was served in it too.
        expect(done).toHaveLength(2);
        expect(done.filter((d) => d.tenantId === farmA)).toHaveLength(1);
    });
});
