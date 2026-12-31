/**
 * What erasure saves on a line (`OperationParcel.certificatesJson`) prints
 * only for the erased person's own work, and only the ДНЕВНИК sees it
 * (screening of #3828, 2026-12-22).
 *
 *   - Completed again with ANOTHER applicator, the line prints that person's
 *     certificates: the saved copy is removed in the same write.
 *   - A line still pending at the erasure gets the copy too, so completing it
 *     later, still assigned to the erased person, prints their certificates.
 *   - The job's own read (`getFieldOperation`, which a mechanisator and the
 *     offline snapshot receive) does not carry the saved copy.
 *
 * The journal is OFF, so no entry holds a snapshot and the line is what prints.
 */
import { PrismaClient, Role, MembershipStatus } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';

import { DB_URL, DB_AVAILABLE } from './db-helper';
import { farmToday } from '@/lib/calendar-day-key';
import { hashForLookup } from '@/lib/security/encryption';
import { ALL_MODULES } from '@/lib/modules';
import { makeRequestContext } from '../helpers/make-context';
import { markOperationParcel, getFieldOperation } from '@/app-layer/usecases/field-operation';
import { gatherFarmRecordData } from '@/app-layer/reports/pdf/farm-record-diary';
import { eraseDue } from '../helpers/erase-due';

const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;
const T = `ecr-${randomUUID().slice(0, 8)}`;
// The farm's year, not the server's: the register's days are Bulgarian ones.
const YEAR = farmToday().slice(0, 4);
const FROM = `${YEAR}-01-01`;
const TO = `${YEAR}-12-31`;

let owner = '';
let p = '';
let q = '';
let tenantId = '';
let locationId = '';
let taskId = '';
const lineIds: string[] = [];

const as = (userId: string, role: 'OWNER' | 'EDITOR' = 'EDITOR') =>
    makeRequestContext(role, { userId, tenantId, tenantSlug: `${T}-t` });

async function mkUser(label: string) {
    const email = `${T}-${label}@ag.test`;
    return (await db.user.create({ data: { email, emailHash: hashForLookup(email) } })).id;
}

/** The certificate columns printed per line, keyed by its note. */
async function printed() {
    const data = await gatherFarmRecordData(as(owner, 'OWNER'), locationId, FROM, TO);
    return Object.fromEntries(
        data.sprayLines
            .filter((l) => String(l.targetNote).startsWith(T))
            .map((l) => [l.targetNote, [l.operatorCertNo, l.agronomistName, l.agronomistCertNo]] as const)
            .sort(([a], [b]) => String(a).localeCompare(String(b))),
    );
}

beforeAll(async () => {
    if (!DB_AVAILABLE) return;
    owner = await mkUser('owner');
    p = await mkUser('p');
    q = await mkUser('q');
    tenantId = (await db.tenant.create({ data: { name: `T ${T}`, slug: `${T}-t` } })).id;
    await db.tenantModuleSettings.create({
        data: { tenantId, enabledModules: ALL_MODULES.filter((m) => m !== 'JOURNAL') },
    });
    await db.tenantMembership.createMany({
        data: [
            { tenantId, userId: owner, role: Role.OWNER, status: MembershipStatus.ACTIVE },
            { tenantId, userId: p, role: Role.EDITOR, status: MembershipStatus.ACTIVE,
                applicatorCertNo: 'APP-P', agronomistName: 'Агроном P', agronomistCertNo: 'AGR-P' },
            { tenantId, userId: q, role: Role.EDITOR, status: MembershipStatus.ACTIVE,
                applicatorCertNo: 'APP-Q', agronomistName: 'Агроном Q', agronomistCertNo: 'AGR-Q' },
        ],
    });
    locationId = (await db.location.create({ data: { tenantId, name: `Loc ${T}` } })).id;
    const unitId = (await db.unit.create({ data: { key: `l-ha-${T}`, name: 'L/ha', symbol: 'L/ha', measure: 'RATE' } })).id;
    const itemId = (await db.item.create({ data: { tenantId, name: `Prod ${T}`, category: 'PESTICIDE', defaultUnitId: unitId } })).id;
    taskId = (await db.task.create({
        data: { tenantId, title: `Spray ${T}`, type: 'FIELD_OPERATION', operationType: 'SPRAY',
            createdByUserId: owner, assigneeUserId: p },
    })).id;
    await db.taskLink.create({ data: { tenantId, taskId, entityType: 'LOCATION', entityId: locationId } });
    for (const n of ['a', 'b', 'c']) {
        const parcel = await db.parcel.create({ data: { tenantId, locationId, name: `${n} ${T}`, cropType: 'Wheat', areaHa: 2 } });
        lineIds.push((await db.operationParcel.create({
            data: { tenantId, taskId, parcelId: parcel.id, productItemId: itemId, doseValue: 1, doseUnitId: unitId,
                status: 'PENDING', targetNote: `${T}-${n}` },
        })).id);
    }
});

afterAll(async () => {
    if (DB_AVAILABLE) {
        for (const tbl of ['LogEntry', 'StockMovement', 'InventoryLot', 'OperationParcel', 'TaskLink', 'Task', 'Item', 'Parcel', 'Location', 'TenantModuleSettings']) {
            await db.$executeRawUnsafe(`DELETE FROM "${tbl}" WHERE "tenantId" = $1`, tenantId).catch(() => {});
        }
        await db.$executeRawUnsafe(`DELETE FROM "Unit" WHERE key = $1`, `l-ha-${T}`).catch(() => {});
    }
    await db.$disconnect();
});

describeFn('the saved copy belongs to the erased person alone', () => {
    it('is used for their own work, replaced for anybody else, and never shipped with the job', async () => {
        const [a, b, c] = lineIds as [string, string, string];
        await markOperationParcel(as(p), taskId, a, 'DONE');
        await markOperationParcel(as(p), taskId, b, 'DONE');
        // c is still pending when P is erased.

        const outcome = await eraseDue(p);
        expect(outcome.applied).toBe(true);
        // All three lines have no entry; the pending one is saved too.
        expect(outcome.diary).toEqual({ entriesFilled: 0, linesFilled: 3 });

        const P = ['APP-P', 'Агроном P', 'AGR-P'];
        const Q = ['APP-Q', 'Агроном Q', 'AGR-Q'];

        // The job read carries no saved copy, for any line.
        const job = await getFieldOperation(as(owner, 'OWNER'), taskId);
        expect(job.lines).toHaveLength(3);
        for (const line of job.lines) expect(Object.keys(line)).not.toContain('certificatesJson');
        // Control: the copy is there in the row the read leaves it out of.
        expect((await db.operationParcel.findUnique({ where: { id: a }, select: { certificatesJson: true } }))
            ?.certificatesJson).toMatchObject({ operatorCertNo: 'APP-P' });

        // The pending line, completed later while still assigned to P.
        await markOperationParcel(as(owner, 'OWNER'), taskId, c, 'DONE');
        expect(await printed()).toEqual({ [`${T}-a`]: P, [`${T}-b`]: P, [`${T}-c`]: P });

        // The job goes to Q; line a is reopened and redone by Q.
        await db.task.update({ where: { id: taskId }, data: { assigneeUserId: q } });
        await markOperationParcel(as(q), taskId, a, 'PENDING');
        // A revert alone keeps the copy.
        expect((await db.operationParcel.findUnique({ where: { id: a }, select: { certificatesJson: true } }))
            ?.certificatesJson).toMatchObject({ operatorCertNo: 'APP-P' });
        await markOperationParcel(as(q), taskId, a, 'DONE');
        expect((await db.operationParcel.findUnique({ where: { id: a }, select: { certificatesJson: true } }))
            ?.certificatesJson).toBeNull();
        // a prints Q's work; b, done by P and untouched, still prints P's.
        expect(await printed()).toEqual({ [`${T}-a`]: Q, [`${T}-b`]: P, [`${T}-c`]: P });
    });
});
