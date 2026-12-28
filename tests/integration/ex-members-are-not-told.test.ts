/**
 * A person who has left a farm is not sent its records.
 *
 * Tasks and evidence keep naming whoever they were assigned to, so every
 * producer that turns that id into mail or a bell row must ask whether the
 * person is still an ACTIVE member. Each case carries an active person in the
 * same run, because "nothing was written" is also what a broken sweep writes.
 */
import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';

import { DB_AVAILABLE } from './db-helper';
import { prismaTestClient } from '../helpers/db';
import { createTenant, createUser } from '../helpers/factories';

const mockEnqueue = jest.fn().mockResolvedValue(undefined);
jest.mock('@/app-layer/jobs/queue', () => ({
    ...jest.requireActual('@/app-layer/jobs/queue'),
    enqueue: (...a: unknown[]) => mockEnqueue(...a),
}));

import { runDeadlineMonitor } from '@/app-layer/jobs/deadline-monitor';
import { processEpordReminders } from '@/app-layer/jobs/epord-reminder';
import { runPushSend } from '@/app-layer/jobs/push-send';
import { runEvidenceRetentionNotifications } from '@/app-layer/jobs/retention-notifications';
import { processTaskDueNotifications } from '@/app-layer/jobs/task-due-notification';
import { dispatchDigest } from '@/app-layer/notifications/digest-dispatcher';
import * as webPush from '@/lib/notifications/web-push';

jest.setTimeout(60_000);
const describeFn = DB_AVAILABLE ? describe : describe.skip;
const DAY = 86_400_000;

describeFn('ex-members are not told (integration)', () => {
    const prisma = prismaTestClient() as PrismaClient;
    const tenantId = randomUUID();
    const otherTenantId = randomUUID();
    const mail = (id: string) => `${id}@test.local`;
    const ids = {
        owner: randomUUID(),
        active: randomUUID(),
        removed: randomUUID(),
        deactivated: randomUUID(),
    };

    beforeAll(async () => {
        await createTenant(prisma, { id: tenantId, slug: `exm-${tenantId.slice(0, 8)}` });
        await createTenant(prisma, { id: otherTenantId, slug: `exo-${otherTenantId.slice(0, 8)}` });
        for (const id of Object.values(ids)) await createUser(prisma, { id, email: mail(id) });
        await prisma.tenantMembership.createMany({
            data: [
                { tenantId, userId: ids.owner, role: 'OWNER', status: 'ACTIVE' },
                { tenantId, userId: ids.active, role: 'EDITOR', status: 'ACTIVE' },
                { tenantId, userId: ids.removed, role: 'EDITOR', status: 'REMOVED' },
                { tenantId, userId: ids.deactivated, role: 'EDITOR', status: 'DEACTIVATED' },
                // Active SOMEWHERE is not active here.
                { tenantId: otherTenantId, userId: ids.removed, role: 'OWNER', status: 'ACTIVE' },
            ],
        });
    });

    beforeEach(async () => {
        mockEnqueue.mockClear();
        await prisma.notificationOutbox.deleteMany({ where: { tenantId } });
        await prisma.notification.deleteMany({ where: { tenantId } });
        await prisma.taskLink.deleteMany({ where: { tenantId } });
        await prisma.task.deleteMany({ where: { tenantId } });
        await prisma.evidence.deleteMany({ where: { tenantId } });
    });

    afterAll(async () => {
        await prisma.$disconnect();
    });

    async function taskFor(userId: string, dueAt: Date, extra: Record<string, unknown> = {}) {
        return prisma.task.create({
            data: { tenantId, title: `for ${userId}`, createdByUserId: ids.owner, assigneeUserId: userId, dueAt, ...extra },
        });
    }
    const mailed = async () =>
        [...new Set((await prisma.notificationOutbox.findMany({ where: { tenantId }, select: { toEmail: true } })).map((r) => r.toEmail))].sort();
    const belled = async () =>
        [...new Set((await prisma.notification.findMany({ where: { tenantId }, select: { userId: true } })).map((r) => r.userId))].sort();

    it('mails the deadline digest to the active assignee, and the leaver’s task to the owner', async () => {
        const due = new Date(Date.now() + 2 * DAY);
        for (const id of [ids.active, ids.removed, ids.deactivated]) await taskFor(id, due);

        const { items } = await runDeadlineMonitor({ tenantId });
        expect(items).toHaveLength(3);
        await dispatchDigest({ category: 'DEADLINE_DIGEST', items });

        expect(await mailed()).toEqual([mail(ids.active), mail(ids.owner)].sort());
        const ownerMail = await prisma.notificationOutbox.findFirstOrThrow({ where: { tenantId, toEmail: mail(ids.owner) } });
        expect(ownerMail.bodyText).toContain(`for ${ids.removed}`);
        expect(ownerMail.bodyText).not.toContain(`for ${ids.active}`);
    });

    it('rings only the active assignee’s bell for a task due today', async () => {
        const now = new Date();
        for (const id of [ids.active, ids.removed, ids.deactivated]) await taskFor(id, now);
        await processTaskDueNotifications(prisma, { tenantId, now });
        expect(await belled()).toEqual([ids.active]);
    });

    it('asks only active people about an ЕПОРД notice', async () => {
        const now = new Date();
        const due = new Date(now.getTime() + 6 * DAY);
        for (const id of [ids.active, ids.removed]) await taskFor(id, due, { operationType: 'SPRAY' });
        await processEpordReminders(prisma, { tenantId, now });
        expect(await belled()).toEqual([ids.active, ids.owner].sort());
    });

    it('mails the evidence notice to active owners, admins and editors', async () => {
        await prisma.evidence.create({
            data: { tenantId, title: 'soil test', type: 'TEXT', retentionUntil: new Date(Date.now() + 5 * DAY) },
        });
        await runEvidenceRetentionNotifications({ tenantId });
        expect(await mailed()).toEqual([mail(ids.active), mail(ids.owner)].sort());
    });

    it('drops a push queued before the person left', async () => {
        const send = jest.spyOn(webPush, 'sendWebPushToUser').mockResolvedValue({ sent: 1, retryable: 0 } as never);
        for (const id of [ids.active, ids.removed]) {
            await prisma.pushSubscription.create({
                data: { tenantId, userId: id, platform: 'WEB', endpoint: `https://fcm.googleapis.com/fcm/send/${id}`, p256dh: 'k', auth: 'a' },
            });
        }
        // Midday, so the quiet window cannot be what withheld it.
        jest.useFakeTimers({ now: new Date('2026-06-10T10:00:00Z'), doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'queueMicrotask', 'performance'] });
        try {
            const base = { tenantId, title: 't', body: 'b', link: null, collapseKey: 'c' };
            await runPushSend({ ...base, recipientUserId: ids.removed });
            expect(send).not.toHaveBeenCalled();
            await runPushSend({ ...base, recipientUserId: ids.active });
            expect(send).toHaveBeenCalledTimes(1);
            // Suspended while still a member: they cannot open the farm.
            await prisma.user.update({ where: { id: ids.active }, data: { suspendedAt: new Date() } });
            await runPushSend({ ...base, recipientUserId: ids.active });
            expect(send).toHaveBeenCalledTimes(1);
        } finally {
            jest.useRealTimers();
            send.mockRestore();
            await prisma.user.update({ where: { id: ids.active }, data: { suspendedAt: null } });
            await prisma.pushSubscription.deleteMany({ where: { tenantId } });
        }
    });
});
