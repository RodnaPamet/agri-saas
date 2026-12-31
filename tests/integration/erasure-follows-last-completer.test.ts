/**
 * An unassigned line's applicator is whoever completed it LAST, for the diary
 * and for erasure alike (#3809).
 *
 * A marks an unassigned line, B reopens it and completes it again. The
 * journal entry keeps A as its author, but the diary prints B's certificates
 * (B's numbers entered after the completion, so the entry holds none and the
 * diary reads B's membership). So:
 *
 *   - erasing A must leave B's line exactly as it prints — the old route,
 *     through the entry's author, wrote A's numbers into it;
 *   - erasing B must save B's numbers into the entry, so the line prints the
 *     same before and after.
 */
import { PrismaClient, Role, MembershipStatus } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';

import { DB_URL, DB_AVAILABLE } from './db-helper';
import { farmToday } from '@/lib/calendar-day-key';
import { hashForLookup } from '@/lib/security/encryption';
import { makeRequestContext } from '../helpers/make-context';
import { markOperationParcel } from '@/app-layer/usecases/field-operation';
import { gatherFarmRecordData } from '@/app-layer/reports/pdf/farm-record-diary';
import { eraseDue } from '../helpers/erase-due';

const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;
const T = `elc-${randomUUID().slice(0, 8)}`;
// The farm's year, not the server's: the register's days are Bulgarian ones.
const YEAR = farmToday().slice(0, 4);
const FROM = `${YEAR}-01-01`;
const TO = `${YEAR}-12-31`;

let owner = '';
let a = '';
let b = '';
let tenantId = '';
let locationId = '';
let taskId = '';
let lineId = '';

const as = (userId: string, role: 'OWNER' | 'EDITOR') =>
    makeRequestContext(role, { userId, tenantId, tenantSlug: `${T}-t` });

async function mkUser(label: string) {
    const email = `${T}-${label}@ag.test`;
    return (await db.user.create({ data: { email, emailHash: hashForLookup(email) } })).id;
}

/** The three certificate columns the diary prints for the line. */
async function printed() {
    const data = await gatherFarmRecordData(as(owner, 'OWNER'), locationId, FROM, TO);
    const l = data.sprayLines.find((x) => x.targetNote === T);
    return l ? [l.operatorCertNo, l.agronomistName, l.agronomistCertNo] : 'line not printed';
}

beforeAll(async () => {
    if (!DB_AVAILABLE) return;
    owner = await mkUser('owner');
    a = await mkUser('a');
    b = await mkUser('b');
    tenantId = (await db.tenant.create({ data: { name: `T ${T}`, slug: `${T}-t` } })).id;
    await db.tenantMembership.createMany({
        data: [
            { tenantId, userId: owner, role: Role.OWNER, status: MembershipStatus.ACTIVE },
            { tenantId, userId: a, role: Role.EDITOR, status: MembershipStatus.ACTIVE,
                applicatorCertNo: 'APP-A', agronomistName: 'Агроном A', agronomistCertNo: 'AGR-A' },
            // B has no numbers yet: they are entered after B's completion.
            { tenantId, userId: b, role: Role.EDITOR, status: MembershipStatus.ACTIVE },
        ],
    });
    locationId = (await db.location.create({ data: { tenantId, name: `Loc ${T}` } })).id;
    const unitId = (await db.unit.create({ data: { key: `l-ha-${T}`, name: 'L/ha', symbol: 'L/ha', measure: 'RATE' } })).id;
    const itemId = (await db.item.create({ data: { tenantId, name: `Prod ${T}`, category: 'PESTICIDE', defaultUnitId: unitId } })).id;
    taskId = (await db.task.create({
        data: { tenantId, title: `Spray ${T}`, type: 'FIELD_OPERATION', operationType: 'SPRAY',
            createdByUserId: owner, assigneeUserId: null },
    })).id;
    await db.taskLink.create({ data: { tenantId, taskId, entityType: 'LOCATION', entityId: locationId } });
    const parcel = await db.parcel.create({ data: { tenantId, locationId, name: `P ${T}`, cropType: 'Wheat', areaHa: 2 } });
    lineId = (await db.operationParcel.create({
        data: { tenantId, taskId, parcelId: parcel.id, productItemId: itemId, doseValue: 1, doseUnitId: unitId,
            status: 'PENDING', targetNote: T },
    })).id;
});

afterAll(async () => {
    if (DB_AVAILABLE) {
        for (const tbl of ['LogEntry', 'StockMovement', 'InventoryLot', 'OperationParcel', 'TaskLink', 'Task', 'Item', 'Parcel', 'Location']) {
            await db.$executeRawUnsafe(`DELETE FROM "${tbl}" WHERE "tenantId" = $1`, tenantId).catch(() => {});
        }
        await db.$executeRawUnsafe(`DELETE FROM "Unit" WHERE key = $1`, `l-ha-${T}`).catch(() => {});
    }
    await db.$disconnect();
});

describeFn('erasure follows the last completer of an unassigned line', () => {
    it('erasing the first marker leaves the line; erasing the last completer saves their numbers', async () => {
        await markOperationParcel(as(a, 'EDITOR'), taskId, lineId, 'DONE');
        await markOperationParcel(as(b, 'EDITOR'), taskId, lineId, 'PENDING');
        await markOperationParcel(as(b, 'EDITOR'), taskId, lineId, 'DONE');
        await db.tenantMembership.updateMany({
            where: { tenantId, userId: b },
            data: { applicatorCertNo: 'APP-B', agronomistName: 'Агроном B', agronomistCertNo: 'AGR-B' },
        });

        // Controls: the fixture is the shape under test — A wrote the entry,
        // B completed the line last, and the diary prints B.
        const entry = await db.logEntry.findFirst({
            where: { operationParcelId: lineId, type: 'INPUT_APPLICATION' },
            select: { id: true, createdByUserId: true },
        });
        expect(entry?.createdByUserId).toBe(a);
        expect((await db.operationParcel.findUnique({ where: { id: lineId }, select: { completedByUserId: true } }))
            ?.completedByUserId).toBe(b);
        const B = ['APP-B', 'Агроном B', 'AGR-B'];
        expect(await printed()).toEqual(B);

        const entryBefore = (await db.logEntry.findUnique({ where: { id: entry!.id }, select: { conditionsJson: true } }))!
            .conditionsJson;
        expect((await eraseDue(a)).applied).toBe(true);
        expect(await printed()).toEqual(B);
        expect((await db.logEntry.findUnique({ where: { id: entry!.id }, select: { conditionsJson: true } }))!
            .conditionsJson).toEqual(entryBefore);

        const outcome = await eraseDue(b);
        expect(outcome.applied).toBe(true);
        expect(outcome.diary.entriesFilled).toBe(1);
        expect(await printed()).toEqual(B);
        expect((await db.logEntry.findUnique({ where: { id: entry!.id }, select: { conditionsJson: true } }))!
            .conditionsJson).toMatchObject({ operatorCertNo: 'APP-B', agronomistName: 'Агроном B', agronomistCertNo: 'AGR-B' });
    });
});
