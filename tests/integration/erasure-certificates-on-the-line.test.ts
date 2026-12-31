/**
 * A farm with the journal OFF keeps its ДНЕВНИК certificate columns through
 * an erasure (2026-12-22).
 *
 * With the journal off, completing a line writes no journal entry, so the
 * diary prints the certificates from the applicator's live membership — the
 * row erasure clears. Erasure now saves what printed on the line itself
 * (`OperationParcel.certificatesJson`), and the diary reads that after an
 * entry's snapshot and before the membership. Re-completing the line after
 * the erasure keeps it too.
 */
import { PrismaClient, Role, MembershipStatus } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';

import { DB_URL, DB_AVAILABLE } from './db-helper';
import { farmToday } from '@/lib/calendar-day-key';
import { hashForLookup } from '@/lib/security/encryption';
import { ALL_MODULES } from '@/lib/modules';
import { makeRequestContext } from '../helpers/make-context';
import { markOperationParcel } from '@/app-layer/usecases/field-operation';
import { gatherFarmRecordData } from '@/app-layer/reports/pdf/farm-record-diary';
import { eraseDue } from '../helpers/erase-due';

const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;
const T = `ecl-${randomUUID().slice(0, 8)}`;
// The farm's year, not the server's: the register's days are Bulgarian ones.
const YEAR = farmToday().slice(0, 4);
const FROM = `${YEAR}-01-01`;
const TO = `${YEAR}-12-31`;

let owner = '';
let p = '';
let tenantId = '';
let locationId = '';
let taskId = '';
const lineIds: string[] = [];

const as = (userId: string, role: 'OWNER' | 'EDITOR') =>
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
    tenantId = (await db.tenant.create({ data: { name: `T ${T}`, slug: `${T}-t` } })).id;
    await db.tenantModuleSettings.create({
        data: { tenantId, enabledModules: ALL_MODULES.filter((m) => m !== 'JOURNAL') },
    });
    await db.tenantMembership.createMany({
        data: [
            { tenantId, userId: owner, role: Role.OWNER, status: MembershipStatus.ACTIVE },
            { tenantId, userId: p, role: Role.EDITOR, status: MembershipStatus.ACTIVE,
                applicatorCertNo: 'APP-P', agronomistName: 'Агроном P', agronomistCertNo: 'AGR-P' },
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
    for (const n of ['a', 'b']) {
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

describeFn('journal off: the certificates are saved on the line', () => {
    it('prints the same before and after the erasure, and after re-completion', async () => {
        for (const id of lineIds) await markOperationParcel(as(p, 'EDITOR'), taskId, id, 'DONE');

        // Control: the journal is off, so there is no entry to hold anything.
        expect(await db.logEntry.count({ where: { operationParcelId: { in: lineIds } } })).toBe(0);
        const P = ['APP-P', 'Агроном P', 'AGR-P'];
        const before = await printed();
        expect(before).toEqual({ [`${T}-a`]: P, [`${T}-b`]: P });

        const outcome = await eraseDue(p);
        expect(outcome.applied).toBe(true);
        expect(outcome.diary).toEqual({ entriesFilled: 0, linesFilled: 2 });
        // The membership is cleared; what prints now comes from the line.
        expect((await db.tenantMembership.findFirst({ where: { tenantId, userId: p }, select: { applicatorCertNo: true } }))
            ?.applicatorCertNo).toBeNull();
        expect(await printed()).toEqual(before);
        expect((await db.operationParcel.findUnique({ where: { id: lineIds[0] }, select: { certificatesJson: true } }))
            ?.certificatesJson).toEqual({ operatorCertNo: 'APP-P', agronomistName: 'Агроном P', agronomistCertNo: 'AGR-P' });

        // Reopened and completed again after the erasure: still the same.
        await markOperationParcel(as(owner, 'OWNER'), taskId, lineIds[0]!, 'PENDING');
        await markOperationParcel(as(owner, 'OWNER'), taskId, lineIds[0]!, 'DONE');
        expect(await printed()).toEqual(before);

        // The farm turns the journal ON and the other line is completed again:
        // now an entry IS written, and its snapshot takes what the line holds
        // rather than the cleared membership's nulls.
        await db.tenantModuleSettings.update({ where: { tenantId }, data: { enabledModules: [...ALL_MODULES] } });
        await markOperationParcel(as(owner, 'OWNER'), taskId, lineIds[1]!, 'PENDING');
        await markOperationParcel(as(owner, 'OWNER'), taskId, lineIds[1]!, 'DONE');
        const entry = await db.logEntry.findFirst({
            where: { operationParcelId: lineIds[1], type: 'INPUT_APPLICATION' }, select: { conditionsJson: true },
        });
        expect(entry?.conditionsJson).toMatchObject({ operatorCertNo: 'APP-P', agronomistName: 'Агроном P', agronomistCertNo: 'AGR-P' });
        expect(await printed()).toEqual(before);
    });
});
