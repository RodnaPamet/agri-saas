/**
 * Every switch on the custom-role screen for evidence, tasks and reports is
 * enforced by the operation it names. What each built-in role may do is asserted
 * as a literal table rather than derived from the code under test.
 */
import { randomUUID } from 'node:crypto';
import type { PrismaClient, Role } from '@prisma/client';

import { DB_AVAILABLE } from './db-helper';
import { prismaTestClient } from '../helpers/db';
import { createTenant, createUser } from '../helpers/factories';
import { makeRequestContext } from '../helpers/make-context';
import type { RequestContext } from '@/app-layer/types';
import { generateRentRollPdf } from '@/app-layer/reports/pdf/rent-roll';
import { getCalendarEvents } from '@/app-layer/usecases/calendar';
import { archiveEvidence } from '@/app-layer/usecases/evidence-retention';
import { createEvidence, listEvidence } from '@/app-layer/usecases/evidence';
import { getRentRoll } from '@/app-layer/usecases/rent-roll';
import { getUnifiedSearch } from '@/app-layer/usecases/search';
import { assignTask, createTask, getTask, listTasks, setTaskStatus, updateTask } from '@/app-layer/usecases/task';
import { ALL_ROLES, PERMISSION_SCHEMA, getPermissionsForRole } from '@/lib/permissions';

jest.setTimeout(120_000);
const describeFn = DB_AVAILABLE ? describe : describe.skip;

describeFn('custom-role switches (integration)', () => {
    const prisma = prismaTestClient() as PrismaClient;
    const tenantId = randomUUID();
    const tenantSlug = `sw-${tenantId.slice(0, 8)}`;
    const me = randomUUID();
    const other = randomUUID();

    const ctx = (role: Role, off: string[] = []): RequestContext => {
        const grid = structuredClone(getPermissionsForRole(role)) as unknown as Record<string, Record<string, boolean>>;
        for (const key of off) {
            const [d, a] = key.split('.');
            grid[d][a] = false;
        }
        return makeRequestContext(role, {
            tenantId, tenantSlug, userId: me,
            appPermissions: grid as unknown as RequestContext['appPermissions'],
        });
    };
    const task = (createdByUserId = me, assigneeUserId: string | null = null) =>
        prisma.task.create({ data: { tenantId, title: 'switchwork', createdByUserId, assigneeUserId } });

    beforeAll(async () => {
        await createTenant(prisma, { id: tenantId, slug: tenantSlug });
        for (const id of [me, other]) {
            await createUser(prisma, { id, email: `${id}@test.local` });
            await prisma.tenantMembership.create({ data: { tenantId, userId: id, role: 'EDITOR', status: 'ACTIVE' } });
        }
    });
    afterAll(async () => { await prisma.$disconnect(); });

    /** One real operation per switch. */
    const OPS: Record<string, (c: RequestContext) => Promise<unknown>> = {
        'evidence.view': (c) => listEvidence(c),
        'evidence.upload': (c) => createEvidence(c, { title: 'note', type: 'TEXT', content: 'x' } as Parameters<typeof createEvidence>[1]),
        'evidence.edit': async (c) => {
            const e = await prisma.evidence.create({ data: { tenantId, title: 'switchnote', type: 'TEXT', content: 'x' } });
            return archiveEvidence(c, e.id);
        },
        'tasks.view': (c) => listTasks(c),
        'tasks.create': (c) => createTask(c, { title: 'new' }),
        'tasks.edit': async (c) => updateTask(c, (await task()).id, { title: 'renamed' }),
        'tasks.assign': async (c) => assignTask(c, (await task()).id, other),
        'reports.view': (c) => getRentRoll(c, { expiringWithinDays: 30 }),
        'reports.export': async (c) => { (await generateRentRollPdf(c)).end(); },
    };
    const outcome = async (run: Promise<unknown>) => {
        try {
            await run;
            return 'ok';
        } catch (e) {
            const err = e as { status?: number; code?: string };
            if (err.status !== 403) throw e;
            return err.code === 'ROLE_PERMISSION_WITHHELD' ? 'withheld' : 'role';
        }
    };

    it('has an operation for every switch of the three domains', () => {
        const keys = (['evidence', 'tasks', 'reports'] as const).flatMap((d) => PERMISSION_SCHEMA[d].map((a) => `${d}.${a}`));
        // `evidence.download` is the route's own `requirePermission` gate.
        expect(Object.keys(OPS).sort()).toEqual(keys.filter((k) => k !== 'evidence.download').sort());
    });

    const READS = ['evidence.view', 'tasks.view', 'reports.view'];
    // The one switch a built-in role is refused by itself (`assertCanExport`).
    const MAY_NOT_EXPORT: Role[] = ['READER', 'MECHANISATOR'];
    const WRITERS: Role[] = ['OWNER', 'ADMIN', 'EDITOR'];
    it.each(ALL_ROLES.flatMap((r) => Object.keys(OPS).map((k) => [r, k] as const)))(
        'built-in %s and %s',
        async (role, key) => {
            const expected = key === 'reports.export'
                ? MAY_NOT_EXPORT.includes(role) ? 'withheld' : 'ok'
                : READS.includes(key) || WRITERS.includes(role) ? 'ok' : 'role';
            expect(await outcome(OPS[key](ctx(role)))).toBe(expected);
        },
    );

    it.each(Object.keys(OPS))('a custom role with %s off is refused it, and only it', async (key) => {
        expect(await outcome(OPS[key](ctx('ADMIN', [key])))).toBe('withheld');
        for (const [k, op] of Object.entries(OPS)) {
            // An export is a report too, so it needs `reports.view` as well.
            if (k === key || (key === 'reports.view' && k === 'reports.export')) continue;
            expect([k, await outcome(op(ctx('ADMIN', [key])))]).toEqual([k, 'ok']);
        }
    });

    it('leaves an API key to its own scopes', async () => {
        const c = { ...ctx('EDITOR', ['tasks.view']), apiKeyId: 'k1' };
        expect(await outcome(listTasks(c))).toBe('ok');
    });

    it('keeps a person’s own assigned work open to them', async () => {
        const c = ctx('EDITOR', ['tasks.view', 'tasks.edit']);
        const [mine, theirs] = [await task(other, me), await task(other, other)];
        expect((await listTasks(c, { assigneeUserId: [me] })).map((t) => t.id)).toContain(mine.id);
        expect(await getTask(c, mine.id)).toMatchObject({ id: mine.id });
        expect(await outcome(setTaskStatus(c, mine.id, 'TRIAGED'))).toBe('ok');
        expect(await outcome(getTask(c, theirs.id))).toBe('withheld');
        expect(await outcome(setTaskStatus(c, theirs.id, 'TRIAGED'))).toBe('withheld');
        expect(await outcome(listTasks(c, { assigneeUserId: [me, other] }))).toBe('withheld');
    });

    it('needs the assign switch to create a task for somebody else', async () => {
        const c = ctx('EDITOR', ['tasks.assign']);
        expect(await outcome(createTask(c, { title: 'a', assigneeUserId: me }))).toBe('ok');
        expect(await outcome(createTask(c, { title: 'b', assigneeUserId: other }))).toBe('withheld');
    });

    it('leaves the switched-off kind out of search and the calendar', async () => {
        const dueAt = new Date('2027-05-05T09:00:00Z');
        const row = await prisma.task.create({ data: { tenantId, title: 'zebradue', createdByUserId: me, dueAt } });
        const range = { from: new Date('2027-05-01'), to: new Date('2027-05-31') };
        const seen = async (c: RequestContext) => ({
            search: (await getUnifiedSearch(c, 'zebradue')).hits.length,
            calendar: (await getCalendarEvents(c, range)).events.filter((e) => e.id.includes(row.id)).length,
        });
        expect(await seen(ctx('EDITOR'))).toEqual({ search: 1, calendar: 1 });
        expect(await seen(ctx('EDITOR', ['tasks.view']))).toEqual({ search: 0, calendar: 0 });
    });
});
