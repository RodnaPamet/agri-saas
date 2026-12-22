/**
 * Erasure freezes into the ДНЕВНИК what it prints from a person's membership,
 * then removes the membership (owner ruling 2026-12-22, "copy to the diary,
 * then remove"; print rule #3801 / #3803).
 *
 * The register prints a spray line's certificates with `lineCertificates`:
 * a value saved with the treatment never changes, and anything not saved —
 * an absent key or an explicit null ("not in the app that day") — is filled
 * from the applicator's CURRENT membership, the agronomist's name and number
 * as one pair. The applicator is the task assignee, else whoever marked the
 * line. Erasure clears that membership, so without the copy a filed register
 * would lose those columns on its next print.
 *
 * The property is a COMPARISON: every line's certificate columns are built
 * before and after erasure and must be identical. The fixture covers:
 *   - a fully saved snapshot (an overwrite would change it);
 *   - an entry with no snapshot, and one with explicit NULLs (no copy would
 *     blank them);
 *   - a partial save (the saved operator number must survive the fill);
 *   - a DIFFERENT agronomist saved by name only (the person's own agronomist
 *     number must not be borrowed for them);
 *   - an UNASSIGNED line the person marked (the applicator is the marker);
 *   - a second person's line on the same farm;
 *   - the erased person as a farm's ONLY active owner.
 * One line has no journal entry at all; it has nowhere to hold the copy, is
 * the single exception to the comparison, and is counted.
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

/** One DONE spray line, assigned to `assignee` (or nobody), optionally with a journal entry. */
async function mkLine(opts: {
    tenantId: string; assignee: string | null; note: string;
    /** Who completed the line last (`completedByUserId`), and the entry's author by default. */
    completedBy?: string;
    /** The entry's author when it is not the completer (a reopened line keeps its entry). */
    authoredBy?: string;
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
            completedByUserId: opts.completedBy ?? opts.assignee ?? null,
        },
    });
    if (opts.entry === 'none') return null;
    {
        const e = await db.logEntry.create({
            data: {
                tenantId: opts.tenantId, type: 'INPUT_APPLICATION', occurredAt: DAY,
                title: opts.note, createdByUserId: opts.authoredBy ?? opts.completedBy ?? opts.assignee ?? q, operationParcelId: line.id,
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
        entryOf['p-own-copy'] = (await db.logEntry.findFirst({
            where: { tenantId: FARM, title: 'p-own-copy' }, select: { id: true },
        }))!.id;
        await mkLine({ tenantId: FARM, assignee: p, note: 'p-no-copy' });
        entryOf['p-explicit-null'] = await mkLine({ tenantId: FARM, assignee: p, note: 'p-explicit-null', entry: NULL_SNAPSHOT });
        entryOf['p-partial'] = await mkLine({
            tenantId: FARM, assignee: p, note: 'p-partial',
            entry: { operatorCertNo: 'OWN-OP', agronomistName: null, agronomistCertNo: null },
        });
        entryOf['p-other-agronomist'] = await mkLine({
            tenantId: FARM, assignee: p, note: 'p-other-agronomist',
            entry: { operatorCertNo: null, agronomistName: 'Друг агроном', agronomistCertNo: null },
        });
        await mkLine({ tenantId: FARM, assignee: null, completedBy: p, note: 'p-unassigned' });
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
        // Controls: the fixture exercises every branch of the print rule.
        const P = ['APP-P', 'Агроном P', 'AGR-P'];
        expect(before.farm['p-own-copy']).toEqual(['OWN-1', 'Свой агроном', 'OWN-2']);
        expect(before.farm['p-no-copy']).toEqual(P);
        expect(before.farm['p-explicit-null']).toEqual(P);
        expect(before.farm['p-partial']).toEqual(['OWN-OP', 'Агроном P', 'AGR-P']);
        expect(before.farm['p-other-agronomist']).toEqual(['APP-P', 'Друг агроном', null]);
        expect(before.farm['p-unassigned']).toEqual(P);
        expect(before.farm['p-no-entry']).toEqual(P);
        expect(before.farm['q-line']).toEqual(['APP-Q', 'Агроном Q', 'AGR-Q']);
        expect(before.sole['sole-no-copy']).toEqual(['APP-PS', 'Агроном PS', 'AGR-PS']);
        expect(before.nulls['nulls-only']).toEqual(['APP-PN', 'Агроном PN', 'AGR-PN']);

        const regBefore = await listFarmRecords(viewer(SOLE), loc[SOLE]!);
        expect(regBefore.completeness.missingLabels).not.toContain('сертификат на оператора');

        const outcome = await eraseDue(p);
        expect(outcome.applied).toBe(true);
        expect(outcome.diary).toEqual({ entriesFilled: 7, linesWithoutEntry: 1 });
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
        expect(after(FARM)).toEqual({ membershipEnded: true, certificatesCleared: true, apiKeysRevoked: 0, diaryEntriesFilled: 5, connectionsDisabled: 0, publicPageUnpublished: false });
        expect(after(SOLE)).toEqual({ membershipEnded: false, certificatesCleared: true, apiKeysRevoked: 0, diaryEntriesFilled: 1, connectionsDisabled: 0, publicPageUnpublished: false });
        expect(after(NULLS)).toEqual({ membershipEnded: true, certificatesCleared: true, apiKeysRevoked: 0, diaryEntriesFilled: 1, connectionsDisabled: 0, publicPageUnpublished: false });
        for (const a of audits) {
            expect(a).toMatchObject({ actorType: 'SYSTEM', userId: null });
            expect(JSON.stringify(a)).not.toContain('@example.test');
            expect(JSON.stringify(a)).not.toContain('APP-P');
        }

        // A saved value is never changed.
        const stored = async (note: string) =>
            (await db.logEntry.findUnique({ where: { id: entryOf[note]! }, select: { conditionsJson: true } }))!.conditionsJson;
        expect(await stored('p-own-copy')).toEqual({ operatorCertNo: 'OWN-1', agronomistName: 'Свой агроном', agronomistCertNo: 'OWN-2' });
        expect(await stored('p-partial')).toMatchObject({ operatorCertNo: 'OWN-OP' });
        expect(await stored('p-other-agronomist')).toMatchObject({ agronomistName: 'Друг агроном', agronomistCertNo: null });

        // Every line prints what it printed before — except the one line with
        // NO journal entry, which has nowhere to hold the copy: it prints
        // blank afterwards, and the erasure counts it rather than hiding it.
        const { ['p-no-entry']: lost, ...farmAfter } = await certColumns(FARM);
        const { ['p-no-entry']: _was, ...farmBefore } = before.farm;
        expect(farmAfter).toEqual(farmBefore);
        expect(lost).toEqual([null, null, null]);
        expect(await certColumns(SOLE)).toEqual(before.sole);
        expect(await certColumns(NULLS)).toEqual(before.nulls);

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
