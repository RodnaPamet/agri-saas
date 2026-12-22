/**
 * Erasure copies a person's certificates into the ДНЕВНИК before it removes
 * the membership (owner ruling 2026-12-22, "copy to the diary, then remove").
 *
 * The register prints a spray line's certificates from its journal entry's
 * `conditionsJson`, and falls back to the TASK ASSIGNEE's live membership when
 * the entry lacks them. Erasure clears that membership, so without the copy a
 * legally filed register would lose those columns on its next print.
 *
 * The property is a COMPARISON: the register's certificate columns are built
 * before and after erasure and must be identical. The fixture is chosen so a
 * wrong rule changes something:
 *   - an entry with its OWN copy (an overwrite would change it);
 *   - an entry without one (no copy would blank it);
 *   - an entry whose snapshot holds explicit NULLs — the person held no
 *     certificate that day, which `markOperationParcel` records as null. A
 *     copy that read null as "missing" would print a LATER certificate in an
 *     old record. Its stored snapshot must not change, and in a document with
 *     no snapshot-less line its columns print blank before and after;
 *   - a second person's line on the same farm (erasing the wrong person, or
 *     clearing every membership, would blank it);
 *   - the erased person as a farm's ONLY active owner (ending that membership
 *     would trip the last-OWNER trigger and the erasure would not apply).
 */
import { Prisma, PrismaClient, Role, MembershipStatus } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';

import { eraseDue } from '../helpers/erase-due';
import { gatherFarmRecordData } from '@/app-layer/reports/pdf/farm-record-diary';
import { listFarmRecords } from '@/app-layer/usecases/farm-record-register';
import { hashForLookup } from '@/lib/security/encryption';

import { DB_URL, DB_AVAILABLE } from './db-helper';
import { makeRequestContext } from '../helpers/make-context';

const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

const T = `erd-${randomUUID().slice(0, 8)}`;
const FARM = `t-${T}-farm`;   // P is an EDITOR here, Q the owner
const SOLE = `t-${T}-sole`;   // P is the only ACTIVE OWNER here
const NULLS = `t-${T}-nulls`; // P is an EDITOR here with ONE line, explicit nulls
const FROM = '2026-05-01';
const TO = '2026-05-31';
const DAY = new Date('2026-05-10T08:00:00Z');

let p = '';
let q = '';
const loc: Record<string, string> = {};

const viewer = (tenantId: string) =>
    makeRequestContext('OWNER', { userId: q, tenantId, tenantSlug: tenantId });

async function mkUser(label: string): Promise<string> {
    const email = `${T}-${label}@example.test`;
    return (await db.user.create({ data: { email, emailHash: hashForLookup(email) } })).id;
}

/** One DONE spray line, assigned to `assignee`, optionally with a journal entry. */
async function mkLine(opts: {
    tenantId: string; assignee: string; note: string;
    /** `null` (the default) is an entry with no snapshot; 'none' is no entry at all. */
    entry?: Record<string, string | null> | null | 'none';
}): Promise<string | null> {
    const unit = await db.unit.create({
        data: { key: `u-${T}-${opts.note}`, name: 'L/ha', symbol: 'L/ha', measure: 'RATE' },
    });
    const item = await db.item.create({
        data: { tenantId: opts.tenantId, name: `ПРЗ ${opts.note}`, category: 'PESTICIDE', defaultUnitId: unit.id },
    });
    const task = await db.task.create({
        data: {
            tenantId: opts.tenantId, title: `Пръскане ${opts.note}`, type: 'FIELD_OPERATION',
            operationType: 'SPRAY', createdByUserId: q, assigneeUserId: opts.assignee,
        },
    });
    await db.taskLink.create({
        data: { tenantId: opts.tenantId, taskId: task.id, entityType: 'LOCATION', entityId: loc[opts.tenantId]! },
    });
    const parcel = await db.parcel.create({
        data: { tenantId: opts.tenantId, locationId: loc[opts.tenantId]!, name: opts.note, cropType: 'Wheat', areaHa: 2 },
    });
    const line = await db.operationParcel.create({
        data: {
            tenantId: opts.tenantId, taskId: task.id, parcelId: parcel.id, productItemId: item.id,
            doseValue: 1, doseUnitId: unit.id, status: 'DONE', completedAt: DAY, targetNote: opts.note,
        },
    });
    if (opts.entry === 'none') return null;
    {
        const e = await db.logEntry.create({
            data: {
                tenantId: opts.tenantId, type: 'INPUT_APPLICATION', occurredAt: DAY,
                title: opts.note, createdByUserId: opts.assignee, operationParcelId: line.id,
                conditionsJson: opts.entry ?? Prisma.DbNull,
            },
        });
        return e.id;
    }
}

const NULL_SNAPSHOT = { operatorCertNo: null, agronomistName: null, agronomistCertNo: null };
const entryOf: Record<string, string | null> = {};

/** The three certificate columns of every spray line, keyed by its note. */
async function certColumns(tenantId: string) {
    const data = await gatherFarmRecordData(viewer(tenantId), loc[tenantId]!, FROM, TO);
    return Object.fromEntries(
        data.sprayLines
            .map((l) => [l.targetNote, [l.operatorCertNo, l.agronomistName, l.agronomistCertNo]] as const)
            .sort(([a], [b]) => String(a).localeCompare(String(b))),
    );
}

describeFn('erasure copies certificates into the ДНЕВНИК, then removes the membership', () => {
    beforeAll(async () => {
        p = await mkUser('p');
        q = await mkUser('q');
        for (const id of [FARM, SOLE, NULLS]) {
            await db.tenant.create({ data: { id, name: id, slug: id } });
            loc[id] = (await db.location.create({ data: { tenantId: id, name: `Блок ${id}` } })).id;
        }
        const certs = (who: string) => ({
            applicatorCertNo: `APP-${who}`, agronomistName: `Агроном ${who}`, agronomistCertNo: `AGR-${who}`,
        });
        await db.tenantMembership.createMany({
            data: [
                { tenantId: FARM, userId: q, role: Role.OWNER, status: MembershipStatus.ACTIVE, ...certs('Q') },
                { tenantId: FARM, userId: p, role: Role.EDITOR, status: MembershipStatus.ACTIVE, ...certs('P') },
                { tenantId: SOLE, userId: p, role: Role.OWNER, status: MembershipStatus.ACTIVE, ...certs('PS') },
                { tenantId: NULLS, userId: q, role: Role.OWNER, status: MembershipStatus.ACTIVE },
                { tenantId: NULLS, userId: p, role: Role.EDITOR, status: MembershipStatus.ACTIVE, ...certs('PN') },
            ],
        });

        await mkLine({
            tenantId: FARM, assignee: p, note: 'p-own-copy',
            entry: { operatorCertNo: 'OWN-1', agronomistName: 'Свой агроном', agronomistCertNo: 'OWN-2' },
        });
        await mkLine({ tenantId: FARM, assignee: p, note: 'p-no-copy' });
        entryOf['p-explicit-null'] = await mkLine({ tenantId: FARM, assignee: p, note: 'p-explicit-null', entry: NULL_SNAPSHOT });
        await mkLine({ tenantId: FARM, assignee: p, note: 'p-no-entry', entry: 'none' });
        await mkLine({ tenantId: FARM, assignee: q, note: 'q-line', entry: 'none' });
        await mkLine({ tenantId: SOLE, assignee: p, note: 'sole-no-copy' });
        entryOf['nulls-only'] = await mkLine({ tenantId: NULLS, assignee: p, note: 'nulls-only', entry: NULL_SNAPSHOT });
    });

    afterAll(async () => {
        if (DB_AVAILABLE) {
            for (const t of [FARM, SOLE, NULLS]) {
                for (const table of ['LogEntry', 'OperationParcel', 'Parcel', 'TaskLink', 'Task', 'Item', 'Location']) {
                    await db.$executeRawUnsafe(`DELETE FROM "${table}" WHERE "tenantId" = $1`, t);
                }
                await db.$executeRawUnsafe(`ALTER TABLE "TenantMembership" DISABLE TRIGGER tenant_membership_last_owner_guard`);
                await db.$executeRawUnsafe(`DELETE FROM "TenantMembership" WHERE "tenantId" = $1`, t);
                await db.$executeRawUnsafe(`ALTER TABLE "TenantMembership" ENABLE TRIGGER tenant_membership_last_owner_guard`);
                // The erasure's audit rows are append-only and pin the tenant.
                await db.$executeRawUnsafe(`DELETE FROM "Tenant" WHERE id = $1`, t).catch(() => {});
            }
            await db.$executeRawUnsafe(`DELETE FROM "Unit" WHERE key LIKE $1`, `u-${T}-%`);
            await db.$executeRawUnsafe(`DELETE FROM "User" WHERE id = ANY($1)`, [p, q]).catch(() => {});
        }
        await db.$disconnect();
    });

    it('prints the same certificate columns before and after the erasure', async () => {
        const before = {
            farm: await certColumns(FARM), sole: await certColumns(SOLE), nulls: await certColumns(NULLS),
        };
        // Controls: the fixture exercises both branches of the fallback.
        expect(before.farm['p-own-copy']).toEqual(['OWN-1', 'Свой агроном', 'OWN-2']);
        expect(before.farm['p-no-copy']).toEqual(['APP-P', 'Агроном P', 'AGR-P']);
        // No snapshot-less line in this document, so the nulls print blank.
        expect(before.nulls['nulls-only']).toEqual([null, null, null]);
        expect(before.farm['p-no-entry']).toEqual(['APP-P', 'Агроном P', 'AGR-P']);
        expect(before.farm['q-line']).toEqual(['APP-Q', 'Агроном Q', 'AGR-Q']);
        expect(before.sole['sole-no-copy']).toEqual(['APP-PS', 'Агроном PS', 'AGR-PS']);

        const regBefore = await listFarmRecords(viewer(SOLE), loc[SOLE]!);
        expect(regBefore.completeness.missingLabels).not.toContain('сертификат на оператора');

        const outcome = await eraseDue(p);
        expect(outcome.applied).toBe(true);
        expect(outcome.diary).toEqual({ entriesFilled: 2, linesWithoutEntry: 1 });
        expect(outcome.memberships).toEqual({ cleared: 3, ended: 2, soleOwnerKept: 1 });

        // One audit row per farm the erasure changed, ids and counts only.
        expect(outcome.farmsAudited).toBe(3);
        const audits = await db.auditLog.findMany({
            where: { tenantId: { in: [FARM, SOLE, NULLS] }, action: 'MEMBER_ACCOUNT_ERASED' },
            select: { tenantId: true, actorType: true, userId: true, details: true, detailsJson: true },
        });
        const byFarm = Object.fromEntries(audits.map((a) => [a.tenantId, a]));
        expect(Object.keys(byFarm).sort()).toEqual([FARM, NULLS, SOLE].sort());
        const after = (t: string) => (byFarm[t]!.detailsJson as { after: unknown }).after;
        expect(after(FARM)).toEqual({ membershipEnded: true, apiKeysRevoked: 0, diaryEntriesFilled: 1, publicPageUnpublished: false });
        expect(after(SOLE)).toEqual({ membershipEnded: false, apiKeysRevoked: 0, diaryEntriesFilled: 1, publicPageUnpublished: false });
        expect(after(NULLS)).toEqual({ membershipEnded: true, apiKeysRevoked: 0, diaryEntriesFilled: 0, publicPageUnpublished: false });
        for (const a of audits) {
            expect(a).toMatchObject({ actorType: 'SYSTEM', userId: null });
            expect(JSON.stringify(a)).not.toContain('@example.test');
            expect(JSON.stringify(a)).not.toContain('APP-P');
        }

        // An explicit-null snapshot is never filled: the day's fact stays.
        for (const note of ['p-explicit-null', 'nulls-only']) {
            const e = await db.logEntry.findUnique({ where: { id: entryOf[note]! }, select: { conditionsJson: true } });
            expect([note, e!.conditionsJson]).toEqual([note, NULL_SNAPSHOT]);
        }
        expect(await certColumns(NULLS)).toEqual(before.nulls);

        // The one line with NO journal entry has nowhere to hold a copy: it
        // prints blank afterwards, and the erasure counts it rather than
        // hiding it. Every other line is identical.
        //
        // `p-explicit-null` is left out of the comparison on purpose: before
        // the erasure the diary's per-ASSIGNEE fallback printed P's CURRENT
        // certificate over that day's null (P had a snapshot-less line in the
        // same document); afterwards it prints the null the snapshot holds.
        const {
            ['p-no-entry']: lost, ['p-explicit-null']: nullAfter, ...farmAfter
        } = await certColumns(FARM);
        const { ['p-no-entry']: _was, ['p-explicit-null']: _n, ...farmBefore } = before.farm;
        expect(farmAfter).toEqual(farmBefore);
        expect(lost).toEqual([null, null, null]);
        expect(nullAfter).toEqual([null, null, null]);
        expect(await certColumns(SOLE)).toEqual(before.sole);

        // The membership is cleared and ended; the sole owner's row stays ACTIVE.
        const rows = await db.tenantMembership.findMany({
            where: { userId: { in: [p, q] } },
            select: { tenantId: true, userId: true, status: true, role: true,
                applicatorCertNo: true, agronomistName: true, agronomistCertNo: true },
            orderBy: [{ tenantId: 'asc' }, { userId: 'asc' }],
        });
        const byKey = Object.fromEntries(rows.map((r) => [`${r.tenantId}/${r.userId === p ? 'p' : 'q'}`, r]));
        expect(byKey[`${FARM}/p`]).toMatchObject({
            status: 'REMOVED', applicatorCertNo: null, agronomistName: null, agronomistCertNo: null,
        });
        expect(byKey[`${SOLE}/p`]).toMatchObject({
            status: 'ACTIVE', role: 'OWNER', applicatorCertNo: null, agronomistName: null, agronomistCertNo: null,
        });
        expect(byKey[`${FARM}/q`]).toMatchObject({ status: 'ACTIVE', applicatorCertNo: 'APP-Q' });

        // The register's completeness check reads ACTIVE members with a
        // certificate: after the only certified person left, it says so.
        const regAfter = await listFarmRecords(viewer(SOLE), loc[SOLE]!);
        expect(regAfter.completeness.missingLabels).toContain('сертификат на оператора');
        const regFarm = await listFarmRecords(viewer(FARM), loc[FARM]!);
        expect(regFarm.completeness.missingLabels).not.toContain('сертификат на оператора');
    });
});
