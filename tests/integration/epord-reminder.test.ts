/**
 * «Нужно ли е уведомление в ЕПОРД?» — the notification half (#3654), against a
 * real database: a planned spraying 3–15 Sofia days ahead tells its assignee
 * and the farm's OWNER/ADMIN once, by bell and push; the library's
 * PEST_CONTROL task counts as a spraying; nothing outside the window, nothing
 * finished, nothing a farm already prepared a notice for, nobody who turned
 * the reminder off — and a second run tells nobody twice.
 */
import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';

import { DB_AVAILABLE } from './db-helper';
import { prismaTestClient } from '../helpers/db';
import { logger } from '@/lib/observability/logger';
import { createTenant, createUser } from '../helpers/factories';

const mockEnqueue = jest.fn().mockResolvedValue(undefined);
jest.mock('@/app-layer/jobs/queue', () => ({
    enqueue: (...a: unknown[]) => mockEnqueue(...a),
}));

import { buildEpordReminderDedupeKey, processEpordReminders } from '@/app-layer/jobs/epord-reminder';

jest.setTimeout(60_000);
const describeFn = DB_AVAILABLE ? describe : describe.skip;

describe('epord-reminder — execution status', () => {
    it('reports whether the DB-backed assertions actually ran', () => {
        if (!DB_AVAILABLE) console.warn('\n[epord-reminder] SKIPPED — no database reachable.\n');
        if (process.env.RLS_GUARDRAIL_REQUIRE_DB === '1') expect(DB_AVAILABLE).toBe(true);
        expect(typeof processEpordReminders).toBe('function');
    });
});

describeFn('epord-reminder (integration)', () => {
    const prisma = prismaTestClient() as PrismaClient;
    /** 08:00 Sofia in winter is 06:00 UTC. */
    const NOW = new Date('2026-12-21T06:00:00.000Z');
    const tenantId = randomUUID();
    const ids = { owner: randomUUID(), assignee: randomUUID(), silent: randomUUID(), reader: randomUUID() };
    const tasks: Record<string, string> = {};

    /** Midday Sofia on the day `offset` days from NOW. */
    function inDays(offset: number): Date {
        return new Date(Date.UTC(2026, 11, 21 + offset, 10, 0, 0));
    }

    async function task(name: string, data: Record<string, unknown>) {
        const row = await prisma.task.create({
            data: { tenantId, title: name, createdByUserId: ids.owner, ...data },
        });
        tasks[name] = row.id;
    }

    beforeAll(async () => {
        await createTenant(prisma, { id: tenantId, slug: `epord-${tenantId.slice(0, 8)}` });
        for (const [key, id] of Object.entries(ids)) {
            await createUser(prisma, { id, email: `${id}@test.local` });
            await prisma.tenantMembership.create({
                data: {
                    tenantId,
                    userId: id,
                    role: key === 'owner' ? 'OWNER' : key === 'reader' ? 'READER' : 'EDITOR',
                    status: 'ACTIVE',
                },
            });
        }
        await prisma.user.update({ where: { id: ids.silent }, data: { epordReminderEnabled: false } });

        await task('spray-in-window', { operationType: 'SPRAY', dueAt: inDays(5), assigneeUserId: ids.assignee });
        await task('library-spraying', { metadataJson: { farmTaskType: 'PEST_CONTROL' }, dueAt: inDays(15) });
        await task('too-soon', { operationType: 'SPRAY', dueAt: inDays(2), assigneeUserId: ids.assignee });
        await task('too-far', { operationType: 'SPRAY', dueAt: inDays(16), assigneeUserId: ids.assignee });
        await task('closed', { operationType: 'SPRAY', dueAt: inDays(6), assigneeUserId: ids.assignee, status: 'CLOSED' });
        await task('not-spraying', { operationType: 'FERTILIZE', dueAt: inDays(6), assigneeUserId: ids.assignee });
        await task('assigned-to-silent', { operationType: 'SPRAY', dueAt: inDays(8), assigneeUserId: ids.silent });
        const location = await prisma.location.create({ data: { tenantId, name: 'Блок' } });
        const field = async (name: string, locationId = location.id) =>
            (await prisma.parcel.create({ data: { tenantId, locationId, name } })).id;
        const [north, south, west] = [await field('Север'), await field('Юг'), await field('Запад')];
        const small = await prisma.location.create({ data: { tenantId, name: 'Малък блок' } });
        const only = await field('Единствен', small.id);
        const on = (...parcels: string[]) => ({ operationParcels: { create: parcels.map((parcelId) => ({ tenantId, parcelId })) } });
        const link = (entityType: 'PARCEL' | 'LOCATION', entityId: string) => ({ links: { create: { tenantId, entityType, entityId } } });
        const day9 = { operationType: 'SPRAY', dueAt: inDays(9), assigneeUserId: ids.assignee };
        await task('already-noticed', { ...day9, ...on(north) });
        await task('noticed-by-link', { ...day9, ...link('PARCEL', north) });
        await task('noticed-whole-block', { ...day9, ...link('LOCATION', small.id) });
        // The same day, and the notice does not cover the whole spraying.
        await task('same-day-other-field', { ...day9, ...on(south) });
        await task('same-day-half-covered', { ...day9, ...on(north, west) });
        await task('same-day-no-field-named', day9);
        await prisma.epordNotice.create({
            data: {
                tenantId,
                startAt: new Date(Date.UTC(2026, 11, 30, 6, 0, 0)),
                endAt: new Date(Date.UTC(2026, 11, 30, 10, 0, 0)),
                products: [],
                blocks: [north, only].map((id) => ({ blockId: `20898-149-${id.slice(0, 4)}`, areaDka: 10, crops: [], parcels: [{ id, name: 'x' }], submittedAt: null })),
                createdById: ids.owner,
            },
        });
    });

    afterAll(async () => {
        await prisma.notification.deleteMany({ where: { tenantId } });
        await prisma.epordNotice.deleteMany({ where: { tenantId } });
        await prisma.task.deleteMany({ where: { tenantId } });
        await prisma.parcel.deleteMany({ where: { tenantId } });
        await prisma.location.deleteMany({ where: { tenantId } });
        // Memberships stay: the last-OWNER trigger refuses removing the only
        // owner, and the tenant is unique to this run.
        await prisma.$disconnect();
    });

    it('tells the assignee and the owner about each planned spraying in the window, once', async () => {
        const result = await processEpordReminders(prisma, { tenantId, now: NOW });
        const rows = await prisma.notification.findMany({ where: { tenantId }, select: { userId: true, dedupeKey: true, type: true, linkUrl: true, title: true } });
        const told = (name: string) => rows.filter((r) => r.dedupeKey?.includes(tasks[name])).map((r) => r.userId).sort();

        expect(told('spray-in-window')).toEqual([ids.assignee, ids.owner].sort());
        // The library's «Пръскане» has no assignee: the owner still hears.
        expect(told('library-spraying')).toEqual([ids.owner]);
        // The silent assignee turned it off; the owner did not.
        expect(told('assigned-to-silent')).toEqual([ids.owner]);
        for (const name of ['too-soon', 'too-far', 'closed', 'not-spraying', 'already-noticed', 'noticed-by-link', 'noticed-whole-block']) {
            expect({ name, told: told(name) }).toEqual({ name, told: [] });
        }
        // A notice for one field says nothing about another sprayed that day.
        for (const name of ['same-day-other-field', 'same-day-half-covered', 'same-day-no-field-named']) {
            expect({ name, told: told(name) }).toEqual({ name, told: [ids.assignee, ids.owner].sort() });
        }
        // A READER is never an addressee — only the assignee and OWNER/ADMIN.
        expect(rows.some((r) => r.userId === ids.reader)).toBe(false);

        expect(rows.every((r) => r.type === 'TASK_DUE')).toBe(true);
        expect(rows.find((r) => r.dedupeKey === buildEpordReminderDedupeKey(tasks['spray-in-window'], ids.owner))?.linkUrl)
            .toMatch(new RegExp(`/farm-tasks/${tasks['spray-in-window']}$`));
        expect(rows[0].title).toBe('Нужно ли е уведомление в ЕПОРД?');

        expect(result).toMatchObject({ inWindow: 9, skippedNoticed: 3, created: 10, skippedDuplicate: 0 });
        // One push per bell row, never carrying the task's title.
        expect(mockEnqueue).toHaveBeenCalledTimes(10);
        for (const [name, payload] of mockEnqueue.mock.calls) {
            expect(name).toBe('push-send');
            expect(JSON.stringify(payload)).not.toContain('spray-in-window');
        }
    });

    it('tells nobody twice', async () => {
        mockEnqueue.mockClear();
        const again = await processEpordReminders(prisma, { tenantId, now: NOW });
        expect(again.created).toBe(0);
        expect(again.skippedDuplicate).toBe(10);
        expect(mockEnqueue).not.toHaveBeenCalled();
    });

    it.each([
        { rows: 5000, reads: ['notices', 'recipients'] },
        { rows: 4999, reads: [] },
    ])('says which read was full: $rows rows', async ({ rows, reads }) => {
        const fill = <T,>(row: T) => ({ findMany: async () => Array.from({ length: rows }, () => row) });
        const db = new Proxy(prisma, {
            get: (target, name) => {
                if (name === 'epordNotice') return fill({ tenantId: 'other', startAt: NOW });
                if (name === 'tenantMembership') return fill({ tenantId: 'other', userId: 'other', user: null });
                return Reflect.get(target, name);
            },
        });
        const warn = jest.spyOn(logger, 'warn');
        try {
            await processEpordReminders(db, { tenantId, now: NOW });
            const capped = warn.mock.calls.filter(([message]) => message === 'job.related_read_capped');
            expect(capped.map(([, fields]) => fields?.read)).toEqual(reads);
        } finally {
            warn.mockRestore();
        }
    });
});
