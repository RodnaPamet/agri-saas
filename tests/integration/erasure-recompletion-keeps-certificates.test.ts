/**
 * After an erasure, completing the erased applicator's line again — or a
 * parcel a correction adds to their treatment — keeps the certificates the
 * diary already holds (screening, 2026-12-22).
 *
 * Erasure copies the person's certificates into the diary and clears the
 * membership, so the completion snapshot's usual source is empty. Without the
 * fix, re-completion wrote nulls over the preserved values, and a parcel added
 * later printed blank columns beside its siblings.
 *
 * Control: the same flow for a NON-erased applicator still snapshots the live
 * membership, so the fix did not freeze certificates for everybody.
 */
import { PrismaClient, Role, MembershipStatus } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';

import { DB_URL, DB_AVAILABLE } from './db-helper';
import { hashForLookup } from '@/lib/security/encryption';
import { makeRequestContext } from '../helpers/make-context';
import { markOperationParcel } from '@/app-layer/usecases/field-operation';
import { eraseDue } from '../helpers/erase-due';

const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;
const T = `erc-${randomUUID().slice(0, 8)}`;

let owner = '';
let p = '';
let r = '';
let tenantId = '';
let unitId = '';
let itemId = '';
let locationId = '';

const ctx = () => makeRequestContext('OWNER', { userId: owner, tenantId, tenantSlug: `${T}-t` });
const P_CERTS = { operatorCertNo: 'APP-P', agronomistName: 'Агроном P', agronomistCertNo: 'AGR-P' };

async function mkUser(label: string) {
    const email = `${T}-${label}@ag.test`;
    return (await db.user.create({ data: { email, emailHash: hashForLookup(email) } })).id;
}
async function mkTask(assignee: string) {
    return (await db.task.create({
        data: { tenantId, title: `Spray ${T}`, type: 'FIELD_OPERATION', operationType: 'SPRAY',
            createdByUserId: owner, assigneeUserId: assignee },
    })).id;
}
async function mkLine(taskId: string, name: string) {
    const parcel = await db.parcel.create({ data: { tenantId, locationId, name: `${name} ${T}` } });
    return (await db.operationParcel.create({
        data: { tenantId, taskId, parcelId: parcel.id, productItemId: itemId, doseValue: 1, doseUnitId: unitId, status: 'PENDING' },
    })).id;
}
async function snapshot(lineId: string) {
    const e = await db.logEntry.findFirst({
        where: { operationParcelId: lineId, type: 'INPUT_APPLICATION' },
        orderBy: { createdAt: 'desc' },
        select: { conditionsJson: true },
    });
    const c = (e?.conditionsJson ?? {}) as Record<string, unknown>;
    return { operatorCertNo: c.operatorCertNo, agronomistName: c.agronomistName, agronomistCertNo: c.agronomistCertNo };
}

beforeAll(async () => {
    if (!DB_AVAILABLE) return;
    owner = await mkUser('owner');
    p = await mkUser('p');
    r = await mkUser('r');
    unitId = (await db.unit.create({ data: { key: `l-ha-${T}`, name: 'L/ha', symbol: 'L/ha', measure: 'RATE' } })).id;
    tenantId = (await db.tenant.create({ data: { name: `T ${T}`, slug: `${T}-t` } })).id;
    await db.tenantMembership.createMany({
        data: [
            { tenantId, userId: owner, role: Role.OWNER, status: MembershipStatus.ACTIVE },
            { tenantId, userId: p, role: Role.EDITOR, status: MembershipStatus.ACTIVE,
                applicatorCertNo: 'APP-P', agronomistName: 'Агроном P', agronomistCertNo: 'AGR-P' },
            { tenantId, userId: r, role: Role.EDITOR, status: MembershipStatus.ACTIVE,
                applicatorCertNo: 'APP-R1', agronomistName: 'Агроном R', agronomistCertNo: 'AGR-R' },
        ],
    });
    locationId = (await db.location.create({ data: { tenantId, name: `Loc ${T}` } })).id;
    itemId = (await db.item.create({ data: { tenantId, name: `Prod ${T}`, category: 'PESTICIDE', defaultUnitId: unitId } })).id;
});

afterAll(async () => {
    if (DB_AVAILABLE) {
        for (const tbl of ['LogEntry', 'StockMovement', 'InventoryLot', 'OperationParcel', 'TaskLink', 'Task', 'Item', 'Parcel', 'Location']) {
            await db.$executeRawUnsafe(`DELETE FROM "${tbl}" WHERE "tenantId" = $1`, tenantId).catch(() => {});
        }
    }
    await db.$disconnect();
});

describeFn('completing an erased applicator\'s line again keeps the diary\'s certificates', () => {
    it('re-completion and a parcel added later both keep P\'s copied certificates', async () => {
        const taskId = await mkTask(p);
        const lineA = await mkLine(taskId, 'A');
        await mkLine(taskId, 'hold'); // keeps the task open
        await markOperationParcel(ctx(), taskId, lineA, 'DONE');
        expect(await snapshot(lineA)).toEqual(P_CERTS);

        expect((await eraseDue(p)).applied).toBe(true);

        // Re-open and complete the line again.
        await markOperationParcel(ctx(), taskId, lineA, 'PENDING');
        await markOperationParcel(ctx(), taskId, lineA, 'DONE');
        expect(await snapshot(lineA)).toEqual(P_CERTS);

        // A parcel added to the same treatment (as a correction does).
        const lineB = await mkLine(taskId, 'B');
        await markOperationParcel(ctx(), taskId, lineB, 'DONE');
        expect(await snapshot(lineB)).toEqual(P_CERTS);
    });

    it('a line reopened BEFORE the erasure keeps what the diary printed when completed again', async () => {
        // P completes the line while the membership holds nothing, so the
        // entry stores nulls; the certificates are added later, and the
        // diary prints them from the membership. The line is then reopened,
        // P is erased while it is open, and it is completed again.
        const s = await mkUser('s');
        await db.tenantMembership.create({ data: { tenantId, userId: s, role: Role.EDITOR, status: MembershipStatus.ACTIVE } });
        const taskId = await mkTask(s);
        const lineA = await mkLine(taskId, 'SA');
        await mkLine(taskId, 'Shold');
        await markOperationParcel(ctx(), taskId, lineA, 'DONE');
        expect(await snapshot(lineA)).toEqual({ operatorCertNo: null, agronomistName: null, agronomistCertNo: null });
        await db.tenantMembership.updateMany({
            where: { tenantId, userId: s },
            data: { applicatorCertNo: 'APP-S', agronomistName: 'Агроном S', agronomistCertNo: 'AGR-S' },
        });

        await markOperationParcel(ctx(), taskId, lineA, 'PENDING');
        expect((await eraseDue(s)).applied).toBe(true);
        await markOperationParcel(ctx(), taskId, lineA, 'DONE');
        expect(await snapshot(lineA)).toEqual({ operatorCertNo: 'APP-S', agronomistName: 'Агроном S', agronomistCertNo: 'AGR-S' });
    });

    it('a sibling entry holding only empty values is not taken as the snapshot', async () => {
        // An entry the copy did not reach can hold the three keys with no
        // values; a parcel added later must keep searching past it.
        const u = await mkUser('u');
        await db.tenantMembership.create({
            data: { tenantId, userId: u, role: Role.EDITOR, status: MembershipStatus.ACTIVE,
                applicatorCertNo: 'APP-U', agronomistName: 'Агроном U', agronomistCertNo: 'AGR-U' },
        });
        const taskId = await mkTask(u);
        const lineA = await mkLine(taskId, 'UA');
        const lineB = await mkLine(taskId, 'UB');
        await mkLine(taskId, 'Uhold');
        await markOperationParcel(ctx(), taskId, lineA, 'DONE');
        await markOperationParcel(ctx(), taskId, lineB, 'DONE');
        expect((await eraseDue(u)).applied).toBe(true);
        // Line A's entry becomes the EARLIEST sibling and holds empty values.
        await db.logEntry.updateMany({
            where: { operationParcelId: lineA, type: 'INPUT_APPLICATION' },
            data: {
                occurredAt: new Date('2020-01-01T00:00:00Z'),
                conditionsJson: { operatorCertNo: null, agronomistName: '', agronomistCertNo: null },
            },
        });
        const lineC = await mkLine(taskId, 'UC');
        await markOperationParcel(ctx(), taskId, lineC, 'DONE');
        expect(await snapshot(lineC)).toEqual({ operatorCertNo: 'APP-U', agronomistName: 'Агроном U', agronomistCertNo: 'AGR-U' });
    });

    it('control: a non-erased applicator still snapshots the LIVE membership', async () => {
        const taskId = await mkTask(r);
        const lineA = await mkLine(taskId, 'RA');
        await mkLine(taskId, 'Rhold');
        await markOperationParcel(ctx(), taskId, lineA, 'DONE');
        await db.tenantMembership.updateMany({ where: { tenantId, userId: r }, data: { applicatorCertNo: 'APP-R2' } });
        const lineB = await mkLine(taskId, 'RB');
        await markOperationParcel(ctx(), taskId, lineB, 'DONE');
        expect((await snapshot(lineB)).operatorCertNo).toBe('APP-R2');
    });
});
