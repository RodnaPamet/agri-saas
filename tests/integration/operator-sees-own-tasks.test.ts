/**
 * A machine operator sees their own tasks and every task on a parcel, and no
 * others (owner, 2026-12-28), through every task address they may read, and
 * the three changes they may make to a task by its id.
 *
 * The read addresses come from the FILESYSTEM and `isOperatorAllowedPath`, so a
 * route added under `/tasks` is asked here the day it exists.
 */
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { PrismaClient } from '@prisma/client';
import { NextRequest } from 'next/server';

import { DB_AVAILABLE } from './db-helper';
import { prismaTestClient } from '../helpers/db';
import { createTenant, createUser } from '../helpers/factories';
import { makeRequestContext } from '../helpers/make-context';
import type { RequestContext } from '@/app-layer/types';
import { isOperatorAllowedPath } from '@/lib/auth/guard';

let current: RequestContext;
jest.mock('@/app-layer/context', () => ({
    ...jest.requireActual('@/app-layer/context'),
    getTenantCtx: jest.fn(async () => current),
}));

jest.setTimeout(120_000);
const describeFn = DB_AVAILABLE ? describe : describe.skip;

const API = path.join(process.cwd(), 'src/app/api/t/[tenantSlug]');
const GETS = readdirSync(API, { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('/route.ts') && /^(tasks|farm-tasks|field-operations)\//.test(f))
    .filter((f) => /export const GET\b/.test(readFileSync(path.join(API, f), 'utf8')))
    .map((f) => f.replace(/\/route\.ts$/, ''))
    .sort();
const OF_ONE_TASK = GETS.filter((r) => r.includes('[taskId]'));

describeFn('a machine operator sees their own tasks (integration)', () => {
    const prisma = prismaTestClient() as PrismaClient;
    const tenantId = randomUUID();
    const tenantSlug = `op-${tenantId.slice(0, 8)}`;
    const me = randomUUID();
    const colleague = randomUUID();
    const parcelId = randomUUID();
    const ids: Record<'mine' | 'theirs' | 'nobodys' | 'linked' | 'sprayed', string> = {} as never;

    const operator = () => makeRequestContext('MECHANISATOR', { tenantId, tenantSlug, userId: me });
    /** A custom role calls them something else; the membership is an operator's. */
    const renamed = () => makeRequestContext('READER', { tenantId, tenantSlug, userId: me, confinedOperator: true });
    const editor = () => makeRequestContext('EDITOR', { tenantId, tenantSlug, userId: me });

    const get = async (ctx: RequestContext, route: string, taskId = '', query = '') => {
        current = ctx;
        const url = `/api/t/${tenantSlug}/${route.replace('[taskId]', taskId)}`;
        const { GET } = require(path.join(API, route, 'route.ts'));
        const res: Response = await GET(new NextRequest(`https://app.example.test${url}${query}`), {
            params: Promise.resolve({ tenantSlug, taskId }),
        });
        return { status: res.status, body: await res.json() };
    };
    const listed = (body: { id: string }[] | { rows: { id: string }[] }) =>
        (Array.isArray(body) ? body : body.rows).map((t) => t.id).sort();

    beforeAll(async () => {
        await createTenant(prisma, { id: tenantId, slug: tenantSlug });
        for (const id of [me, colleague]) {
            await createUser(prisma, { id, email: `${id}@test.local` });
            await prisma.tenantMembership.create({ data: { tenantId, userId: id, role: 'MECHANISATOR', status: 'ACTIVE' } });
        }
        const block = await prisma.location.create({ data: { tenantId, name: 'Блок 1' } });
        await prisma.parcel.create({ data: { id: parcelId, tenantId, locationId: block.id, name: 'Нива 1' } });
        const task = async (title: string, assigneeUserId: string | null, type: 'FARM_TASK' | 'FIELD_OPERATION' = 'FARM_TASK') =>
            (await prisma.task.create({ data: { tenantId, title, type, createdByUserId: colleague, assigneeUserId } })).id;
        ids.mine = await task('mine', me);
        ids.theirs = await task('theirs', colleague);
        ids.nobodys = await task('nobodys', null);
        ids.linked = await task('linked', colleague);
        await prisma.taskLink.create({ data: { tenantId, taskId: ids.linked, entityType: 'PARCEL', entityId: parcelId } });
        ids.sprayed = await task('sprayed', colleague, 'FIELD_OPERATION');
        await prisma.operationParcel.create({ data: { tenantId, taskId: ids.sprayed, parcelId } });
    });
    afterAll(async () => { await prisma.$disconnect(); });

    it('asks every address, and the operator may reach each of them', () => {
        expect(OF_ONE_TASK.length).toBeGreaterThanOrEqual(8);
        for (const route of GETS) expect(isOperatorAllowedPath(`/api/t/${tenantSlug}/${route}`, tenantSlug)).toBe(true);
    });

    const LISTS: [string, string][] = [
        ['farm-tasks', ''], ['farm-tasks', '?scope=all'], ['tasks', ''], ['tasks', '?limit=50'],
    ];
    it.each(LISTS)('GET /%s%s lists only their own', async (route, query) => {
        const all = listed((await get(editor(), route, '', query)).body);
        if (query !== '' || route === 'tasks') expect(all).toEqual(expect.arrayContaining([ids.theirs, ids.mine]));
        expect(listed((await get(operator(), route, '', query)).body)).toEqual([ids.mine]);
        expect(listed((await get(renamed(), route, '', query)).body)).toEqual([ids.mine]);
    });

    it.each([['farm-tasks', ''], ['farm-tasks', '&scope=all'], ['tasks', ''], ['tasks', '&limit=50']])(
        'GET /%s?assigneeUserId=…%s finds nothing of a colleague\'s', async (route, rest) => {
            const query = `?assigneeUserId=${colleague}${rest}`;
            expect(listed((await get(editor(), route, '', query)).body)).toContain(ids.theirs);
            expect(listed((await get(operator(), route, '', query)).body)).toEqual([]);
        },
    );

    it('counts only their own', async () => {
        expect((await get(operator(), 'tasks/metrics')).body.total).toBe(1);
        expect((await get(editor(), 'tasks/metrics')).body.total).toBe(5);
    });

    it.each(OF_ONE_TASK)('GET /%s: another person\'s and nobody\'s answer as no task', async (route) => {
        for (const ctx of [operator(), renamed()]) {
            for (const id of [ids.theirs, ids.nobodys, 'no-such-task']) {
                const { status, body } = await get(ctx, route, id);
                expect([id, status]).toEqual([id, 404]);
                expect(body.error.code).toBe('TASK_NOT_FOUND');
            }
        }
    });

    it.each(OF_ONE_TASK)('GET /%s: their own, and one on a parcel, are not refused', async (route) => {
        // A machine is shown only to the assignee; a job page only for a field job.
        if (route === 'farm-tasks/[taskId]/machine') return;
        const theirs = route.startsWith('field-operations') ? [ids.sprayed] : [ids.mine, ids.linked, ids.sprayed];
        for (const id of theirs) expect([id, (await get(operator(), route, id)).status]).toEqual([id, 200]);
    });

    it('comments on a colleague\'s task on a parcel, and on no other of theirs', async () => {
        const { addTaskComment } = await import('@/app-layer/usecases/task');
        await expect(addTaskComment(operator(), ids.linked, 'Мокро е')).resolves.toBeDefined();
        await expect(addTaskComment(operator(), ids.theirs, 'Мокро е')).rejects.toMatchObject({ code: 'TASK_NOT_FOUND' });
        expect(await prisma.taskComment.count({ where: { taskId: ids.theirs } })).toBe(0);
    });

    it('refuses a change to a hidden task as it refuses one that is missing', async () => {
        const { setTaskStatus } = await import('@/app-layer/usecases/task');
        const { createParcelWeedObservation } = await import('@/app-layer/usecases/parcel-history');
        const weeds = { parcelId, observedAt: new Date('2026-05-01T08:00:00Z'), weeds: ['бурен'], notes: null };
        for (const id of [ids.theirs, 'no-such-task']) {
            await expect(setTaskStatus(operator(), id, 'IN_PROGRESS')).rejects.toMatchObject({ code: 'TASK_NOT_FOUND' });
            await expect(createParcelWeedObservation(operator(), weeds, { taskId: id })).rejects.toMatchObject({ code: 'TASK_NOT_FOUND' });
        }
        // One they can see says why instead.
        await expect(setTaskStatus(operator(), ids.linked, 'IN_PROGRESS')).rejects.toMatchObject({ code: 'WRITE_FORBIDDEN_FOR_ROLE' });
        await expect(setTaskStatus(operator(), ids.mine, 'IN_PROGRESS')).resolves.toBeDefined();
    });

    it('a farm that let its operator change every task lets them see every task', async () => {
        const trusted = makeRequestContext('EDITOR', { tenantId, tenantSlug, userId: me, confinedOperator: true });
        expect(listed((await get(trusted, 'farm-tasks', '', '?scope=all')).body)).toContain(ids.theirs);
        expect((await get(trusted, 'tasks/[taskId]', ids.theirs)).status).toBe(200);
    });

    it('a parcel\'s screen still lists every task on it', async () => {
        const { listTasksForParcel } = await import('@/app-layer/usecases/task');
        const { rows } = await listTasksForParcel(operator(), parcelId);
        expect(rows.map((r) => r.id).sort()).toEqual([ids.linked, ids.sprayed].sort());
    });

    it('changes nothing for anybody else', async () => {
        for (const route of OF_ONE_TASK.filter((r) => r.startsWith('tasks/'))) {
            expect((await get(editor(), route, ids.theirs)).status).toBe(200);
        }
    });
});
