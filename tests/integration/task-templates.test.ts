/**
 * The farm's own task templates (#3656), against a real database: saved and
 * read back newest first above the standard tasks, the description encrypted
 * at rest, a READER refused the write, another farm seeing none of them, and
 * a delete that cannot reach across farms.
 */
import * as dotenv from 'dotenv';
import path from 'node:path';
dotenv.config({ path: path.resolve(__dirname, '../../.env.test') });

import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';
import { DB_URL, DB_AVAILABLE } from './db-helper';
import { makeRequestContext } from '../helpers/make-context';
import { deleteTaskTemplate, getTaskLibrary, saveTaskTemplate } from '@/app-layer/usecases/task-templates';

const globalPrisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;
jest.setTimeout(120_000);

const TAG = randomUUID().slice(0, 8);
const TENANT_A = `tt-a-${TAG}`;
const TENANT_B = `tt-b-${TAG}`;

describe('task templates — execution status', () => {
    it('reports whether the DB-backed assertions actually ran', () => {
        if (!DB_AVAILABLE) console.warn('\n[task-templates] SKIPPED — no database reachable.\n');
        if (process.env.RLS_GUARDRAIL_REQUIRE_DB === '1') expect(DB_AVAILABLE).toBe(true);
        expect(TENANT_A).not.toBe(TENANT_B);
    });
});

describeFn('task templates — real database', () => {
    const A = makeRequestContext('EDITOR', { tenantId: TENANT_A });
    const B = makeRequestContext('EDITOR', { tenantId: TENANT_B });

    beforeAll(async () => {
        for (const id of [TENANT_A, TENANT_B]) await globalPrisma.tenant.create({ data: { id, name: id, slug: id } });
    });

    afterAll(async () => {
        await globalPrisma.taskTemplate.deleteMany({ where: { tenantId: { in: [TENANT_A, TENANT_B] } } });
        await globalPrisma.auditLog.deleteMany({ where: { tenantId: { in: [TENANT_A, TENANT_B] } } }).catch(() => undefined);
        await globalPrisma.tenant.deleteMany({ where: { id: { in: [TENANT_A, TENANT_B] } } }).catch(() => undefined);
        await globalPrisma.$disconnect();
    });

    it('saves a template and serves it newest first, with the standard tasks', async () => {
        await saveTaskTemplate(A, { title: 'Пръскане на рапица', farmTaskType: 'PEST_CONTROL', operationType: 'SPRAY', description: 'Инсектицид, 0,25 л/дка' });
        const second = await saveTaskTemplate(A, { title: 'Смяна на маслото', farmTaskType: 'EQUIPMENT_MAINTENANCE' });

        const library = await getTaskLibrary(A);
        expect(library.standard).toHaveLength(50);
        expect(library.own.map((t) => t.title)).toEqual(['Смяна на маслото', 'Пръскане на рапица']);
        expect(library.own[0].id).toBe(second.id);
        expect(library.own[1]).toMatchObject({ farmTaskType: 'PEST_CONTROL', operationType: 'SPRAY', description: 'Инсектицид, 0,25 л/дка' });
    });

    it('stores the description encrypted, as a task does', async () => {
        const rows = await globalPrisma.$queryRawUnsafe<{ description: string }[]>(
            `SELECT "description" FROM "TaskTemplate" WHERE "tenantId" = $1 AND "description" IS NOT NULL`,
            TENANT_A,
        );
        expect(rows).toHaveLength(1);
        expect(rows[0].description).toMatch(/^v[12]:/);
    });

    it('shows another farm none of them, and will not let it delete one', async () => {
        expect((await getTaskLibrary(B)).own).toEqual([]);
        const [mine] = (await getTaskLibrary(A)).own;
        await expect(deleteTaskTemplate(B, mine.id)).rejects.toMatchObject({ code: 'TASK_TEMPLATE_NOT_FOUND' });
        expect((await getTaskLibrary(A)).own.map((t) => t.id)).toContain(mine.id);
    });

    it('deletes one of the farm\'s own', async () => {
        const [mine] = (await getTaskLibrary(A)).own;
        await deleteTaskTemplate(A, mine.id);
        expect((await getTaskLibrary(A)).own.map((t) => t.id)).not.toContain(mine.id);
    });

    it('refuses a template with no name or an unknown type, and a reader', async () => {
        await expect(saveTaskTemplate(A, { title: '   ', farmTaskType: 'TILLAGE' })).rejects.toMatchObject({ code: 'TASK_TEMPLATE_TITLE_REQUIRED' });
        await expect(saveTaskTemplate(A, { title: 'X', farmTaskType: 'NOPE' })).rejects.toMatchObject({ code: 'INVALID_FARM_TASK_TYPE' });
        const reader = makeRequestContext('READER', { tenantId: TENANT_A });
        await expect(saveTaskTemplate(reader, { title: 'X', farmTaskType: 'TILLAGE' })).rejects.toThrow();
    });
});
