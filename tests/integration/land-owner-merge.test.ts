/**
 * «Обедини с…» for a person entered twice (#3765), against a real database:
 * shares, heirs, inheritances and payouts move in one transaction, a share both
 * entries have in one имот becomes the sum, what was paid adds up to the cent,
 * a receipt already issued never changes, and two entries that cannot be one
 * person are refused. Synthetic names and numbers only.
 */
import * as dotenv from 'dotenv';
import path from 'node:path';
dotenv.config({ path: path.resolve(__dirname, '../../.env.test') });

import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';
import { DB_URL, DB_AVAILABLE } from './db-helper';
import { makeRequestContext } from '../helpers/make-context';
import { hashForLookup } from '@/lib/security/encryption';
import { createLandOwner, listLandOwners, setLandOwnerHeirs, setLandOwnerShares } from '@/app-layer/usecases/land-owners';
import { mergeLandOwners as mergeAsShown, previewLandOwnerMerge } from '@/app-layer/usecases/land-owner-merge';
import { createLandProperty, deleteLandProperty, setLeaseProperties } from '@/app-layer/usecases/land-properties';
import { getOwnerRentRoll } from '@/app-layer/usecases/land-rent';
import { deleteRentPayout, getRentPayoutReceipt, listRentPayouts, recordRentPayout } from '@/app-layer/usecases/rent-payouts';
import type { RentPayoutInput } from '@/app-layer/schemas/land-rent.schemas';

const globalPrisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;
jest.setTimeout(120_000);

const TAG = randomUUID().slice(0, 8);
const TENANT_A = `lm-a-${TAG}`;
const TENANT_B = `lm-b-${TAG}`;
const YEAR = 2026;
// Valid checksums, made-up numbers.
const EIK_1 = '111111113';
const EIK_2 = '222222226';

describe('land owner merge — execution status', () => {
    it('reports whether the DB-backed assertions actually ran', () => {
        if (!DB_AVAILABLE) console.warn('\n[land-owner-merge] SKIPPED — no database reachable.\n');
        if (process.env.RLS_GUARDRAIL_REQUIRE_DB === '1') expect(DB_AVAILABLE).toBe(true);
        expect(TENANT_A).not.toBe(TENANT_B);
    });
});

describeFn('land owner merge — real database', () => {
    const USER_ID = `lm-user-${TAG}`;
    const A = makeRequestContext('ADMIN', { tenantId: TENANT_A, userId: USER_ID });
    const B = makeRequestContext('ADMIN', { tenantId: TENANT_B, userId: USER_ID });
    let parcelId = '';
    let land = 0;

    /** As the page does it: look, then confirm what was shown. */
    const mergeLandOwners = async (ctx: typeof A, from: string, into: string) =>
        mergeAsShown(ctx, from, { intoId: into, planId: (await previewLandOwnerMerge(ctx, from, into)).planId });
    const refusal = (code: string) => expect.objectContaining({ code });
    const person = async (fullName: string, more: Partial<Parameters<typeof createLandOwner>[1]> = {}) =>
        (await createLandOwner(A, { fullName, ...more })).id;
    /** A new имот of 10 дка on its own contract, at this rate. */
    const property = async (rate = 10, unit = '€/дка') => {
        land += 1;
        const p = await createLandProperty(A, { cadastralId: `99871-2-${land}`, areaDca: 10 });
        const lease = await globalPrisma.parcelLease.create({
            data: { tenantId: TENANT_A, parcelId, lessorName: `Синт Договор ${land}`, rentAmount: rate, rentUnit: unit },
        });
        await setLeaseProperties(A, lease.id, { propertyIds: [p.id] });
        return p.id;
    };
    const share = (ownerId: string, ...rows: Array<[string, number, number]>) =>
        setLandOwnerShares(A, ownerId, { shares: rows.map(([propertyId, numerator, denominator]) => ({ propertyId, numerator, denominator })) });
    const pay = (ownerId: string, over: Partial<RentPayoutInput>) =>
        recordRentPayout(A, {
            ownerId, seasonYear: YEAR, amountEur: 0, amountKg: 0, convertedKg: 0, pricePerTonneEur: null,
            method: 'CASH', paidAt: '2026-10-01', receivedBy: null, note: null, ...over,
        } as RentPayoutInput);
    const inRegister = async (id: string) => (await listLandOwners(A)).find((o) => o.id === id);
    const rentOf = async (id: string, seasonYear = YEAR) => (await getOwnerRentRoll(A, { seasonYear })).owners.find((o) => o.ownerId === id);

    beforeAll(async () => {
        for (const id of [TENANT_A, TENANT_B]) await globalPrisma.tenant.create({ data: { id, name: id, slug: id } });
        const email = `${USER_ID}@example.test`;
        await globalPrisma.user.create({ data: { id: USER_ID, email, emailHash: hashForLookup(email) } });
        const loc = await globalPrisma.location.create({ data: { tenantId: TENANT_A, name: 'Loc' } });
        parcelId = (await globalPrisma.parcel.create({ data: { tenantId: TENANT_A, locationId: loc.id, name: 'SYNTH-M', areaHa: 5 } })).id;
    });

    afterAll(async () => {
        const where = { tenantId: { in: [TENANT_A, TENANT_B] } };
        await globalPrisma.ownerRentPayout.deleteMany({ where });
        await globalPrisma.landOwnerHeir.deleteMany({ where });
        await globalPrisma.landOwnerShare.deleteMany({ where });
        await globalPrisma.landOwner.deleteMany({ where });
        await globalPrisma.leaseProperty.deleteMany({ where });
        await globalPrisma.landProperty.deleteMany({ where });
        await globalPrisma.parcelLease.deleteMany({ where });
        await globalPrisma.parcel.deleteMany({ where });
        await globalPrisma.location.deleteMany({ where });
        await globalPrisma.auditLog.deleteMany({ where }).catch(() => undefined);
        await globalPrisma.tenant.deleteMany({ where: { id: { in: [TENANT_A, TENANT_B] } } }).catch(() => undefined);
        await globalPrisma.user.deleteMany({ where: { id: USER_ID } }).catch(() => undefined);
        await globalPrisma.$disconnect();
    });

    it('moves the shares, fills in only what is missing, and takes the other entry off the register', async () => {
        const [p1, p2] = [await property(), await property()];
        const from = await person('Синт  Двоен', { address: 'с. Синтово', phone: '000 111', notes: 'стара бележка' });
        const into = await person('синт двоен', { phone: '000 222' });
        await share(from, [p1, 1, 2]);
        await share(into, [p2, 1, 3]);

        const plan = await previewLandOwnerMerge(A, from, into);
        expect(plan).toMatchObject({
            shares: [{ propertyId: p1, moving: { numerator: 1, denominator: 2 }, existing: null, total: { numerator: 1, denominator: 2 } }],
            heirs: 0, inherits: [], payouts: { count: 0, eur: 0, kg: 0 },
            namesDiffer: false, becomesDeceased: false, filledDetails: ['address', 'notes'], droppedDetails: ['phone'],
        });
        // Looking changes nothing.
        expect((await inRegister(from))?.shares).toHaveLength(1);

        expect(await mergeLandOwners(A, from, into)).toEqual({ id: into, shares: 1, heirs: 0, inherits: 0, payouts: 0 });
        expect(await inRegister(from)).toBeUndefined();
        const kept = await inRegister(into);
        expect(kept).toMatchObject({ address: 'с. Синтово', phone: '000 222', notes: 'стара бележка', possibleDuplicateOf: [] });
        expect(kept?.shares.map((s) => [s.propertyId, s.numerator, s.denominator]).sort()).toEqual([[p1, 1, 2], [p2, 1, 3]].sort());
    });

    it('adds up two shares of the same имот, and nobody else\'s rent changes', async () => {
        const p = await property(12);
        const from = await person('Синт Дял');
        const into = await person('Синт Дял');
        const other = await person('Синт Трети');
        await share(from, [p, 1, 4]);
        await share(into, [p, 1, 3]);
        await share(other, [p, 5, 12]);
        const before = { from: await rentOf(from), into: await rentOf(into), other: await rentOf(other) };

        const plan = await previewLandOwnerMerge(A, from, into);
        expect(plan.shares).toEqual([expect.objectContaining({
            moving: { numerator: 1, denominator: 4 }, existing: { numerator: 1, denominator: 3 }, total: { numerator: 7, denominator: 12 },
        })]);
        await mergeLandOwners(A, from, into);

        expect((await inRegister(into))?.shares).toEqual([expect.objectContaining({ numerator: 7, denominator: 12 })]);
        const after = await rentOf(into);
        expect(after?.rentEur).toBe(70);
        expect(after?.rentEur).toBe(before.from!.rentEur + before.into!.rentEur);
        expect(await rentOf(other)).toEqual(before.other);
        // One row, not two with half each.
        expect(await globalPrisma.landOwnerShare.count({ where: { propertyId: p } })).toBe(2);
    });

    it('keeps what was paid to the cent, in money and in kind', async () => {
        const [money, grain] = [await property(10), await property(37, 'кг/дка')];
        const from = await person('Синт Стотинка');
        const into = await person('Синт Стотинка');
        await share(from, [money, 1, 3], [grain, 1, 3]);
        await share(into, [money, 1, 3], [grain, 1, 6]);
        for (const amountEur of [10.1, 0.2, 22.93]) await pay(from, { amountEur });
        await pay(into, { amountEur: 20.07 });
        await pay(from, { amountKg: 100.3, method: null });
        await pay(into, { amountKg: 0.7, method: null });
        const [a, b] = [await rentOf(from), await rentOf(into)];
        expect([a!.paidEur, b!.paidEur, a!.paidKg, b!.paidKg]).toEqual([33.23, 20.07, 100.3, 0.7]);

        const plan = await previewLandOwnerMerge(A, from, into);
        expect(plan.payouts).toEqual({ count: 4, eur: 33.23, kg: 100.3 });
        await mergeLandOwners(A, from, into);

        const one = await rentOf(into);
        expect(one).toMatchObject({ rentEur: 66.67, paidEur: 53.3, dueEur: 13.37, rentKg: 185, paidKg: 101, dueKg: 84 });
        const rows = await listRentPayouts(A, { seasonYear: YEAR, ownerId: into });
        expect(rows).toHaveLength(6);
        expect(Math.round(rows.reduce((s, r) => s + r.amountEur, 0) * 100)).toBe(5330);
        expect(await listRentPayouts(A, { seasonYear: YEAR, ownerId: from })).toEqual([]);
    });

    it('says a cent is due when two rounded payments meet an unrounded rent', async () => {
        // Each third of 100 EUR was paid as 33,33. Together two thirds are 66,67:
        // what was handed over stays 66,66, and is not rounded up on paper.
        const p = await property(10);
        const [from, into] = [await person('Синт Закръглен'), await person('Синт Закръглен')];
        for (const id of [from, into]) {
            await share(id, [p, 1, 3]);
            await pay(id, { amountEur: 33.33 });
            expect(await rentOf(id)).toMatchObject({ rentEur: 33.33, paidEur: 33.33, dueEur: 0 });
        }
        await mergeLandOwners(A, from, into);
        expect(await rentOf(into)).toMatchObject({ rentEur: 66.67, paidEur: 66.66, dueEur: 0.01 });
    });

    it('never changes a receipt already issued: its number, its sums or the name on it', async () => {
        const p = await property(30);
        const first = await person('Синт Старо Име');
        const second = await person('Синт Средно Име');
        const kept = await person('Синт Ново Име');
        for (const [i, id] of [first, second, kept].entries()) await share(id, [p, 1, 3 + i]);
        const paid = [await pay(first, { amountEur: 11.11, note: 'синт' }), await pay(second, { amountEur: 5 }), await pay(kept, { amountEur: 7 })];
        const removed = await pay(first, { amountEur: 1 });
        await deleteRentPayout(A, removed.id);
        const receipts = () => Promise.all(paid.map((r) => getRentPayoutReceipt(A, r.id)));
        const before = await receipts();
        expect(before.map((r) => r.ownerName)).toEqual(['Синт Старо Име', 'Синт Средно Име', 'Синт Ново Име']);

        expect((await previewLandOwnerMerge(A, first, second)).namesDiffer).toBe(true);
        await mergeLandOwners(A, first, second);
        await mergeLandOwners(A, second, kept);

        const after = await receipts();
        expect(after.map((r) => r.ownerName)).toEqual(before.map((r) => r.ownerName));
        expect(after.map((r) => ({ ...r.payout, ownerId: '' }))).toEqual(before.map((r) => ({ ...r.payout, ownerId: '' })));
        expect(after.map((r) => r.payout.ownerId)).toEqual([kept, kept, kept]);
        // The next receipt takes the next number, and the kept entry's name.
        const next = await pay(kept, { amountEur: 2 });
        expect(next.number).toBe(removed.number + 1);
        expect((await getRentPayoutReceipt(A, next.id)).ownerName).toBe('Синт Ново Име');
    });

    it('moves the heirs, and an inheritance both entries take part in', async () => {
        const p = await property();
        const parent = await person('Синт Родител', { deceasedAt: '2010-01-01' });
        const child = await person('Синт Дете');
        const from = await person('Синт Наследник', { deceasedAt: '2020-01-01' });
        const into = await person('Синт Наследник');
        await share(parent, [p, 1, 1]);
        await setLandOwnerHeirs(A, parent, { heirs: [
            { heirId: from, numerator: 1, denominator: 4 }, { heirId: into, numerator: 1, denominator: 2 },
        ] });
        await setLandOwnerHeirs(A, from, { heirs: [{ heirId: child, numerator: 1, denominator: 1 }] });

        expect(await previewLandOwnerMerge(A, from, into)).toMatchObject({
            heirs: 1, becomesDeceased: true,
            inherits: [{
                deceasedId: parent, fullName: 'Синт Родител',
                moving: { numerator: 1, denominator: 4 }, existing: { numerator: 1, denominator: 2 }, total: { numerator: 3, denominator: 4 },
            }],
        });
        await mergeLandOwners(A, from, into);

        const kept = await inRegister(into);
        expect(kept?.deceasedAt).toContain('2020-01-01');
        expect(kept?.heirs).toEqual([{ heirId: child, numerator: 1, denominator: 1 }]);
        expect(kept?.heirOf).toEqual([{ deceasedId: parent, numerator: 3, denominator: 4 }]);
        expect((await rentOf(child))?.rentEur).toBe(75);
    });

    it('takes one list of heirs when both have the same, and refuses when they differ', async () => {
        const [x, y] = [await person('Синт Х'), await person('Синт У')];
        const dead = { deceasedAt: '2021-02-03' };
        const [a, b, c] = [await person('Синт Покоен', dead), await person('Синт Покоен', dead), await person('Синт Покоен', dead)];
        const half = (heirId: string) => ({ heirId, numerator: 1, denominator: 2 });
        await setLandOwnerHeirs(A, a, { heirs: [half(x), half(y)] });
        await setLandOwnerHeirs(A, b, { heirs: [half(y), half(x)] });
        await setLandOwnerHeirs(A, c, { heirs: [half(x)] });
        await expect(mergeLandOwners(A, a, c)).rejects.toEqual(refusal('LAND_OWNER_MERGE_HEIRS_DIFFER'));
        // Nothing to move: the kept entry has them already.
        expect((await previewLandOwnerMerge(A, a, b)).heirs).toBe(0);
        await mergeLandOwners(A, a, b);
        expect((await inRegister(b))?.heirs).toHaveLength(2);
        expect(await globalPrisma.landOwnerHeir.count({ where: { deceasedId: { in: [a, b] } } })).toBe(2);
    });

    it('does what was confirmed or nothing, when the records change meanwhile', async () => {
        const p = await property();
        const [from, into] = [await person('Синт Междувременно'), await person('Синт Междувременно')];
        await share(from, [p, 1, 4]);
        const shown = await previewLandOwnerMerge(A, from, into);
        await share(into, [p, 1, 4]);
        await expect(mergeAsShown(A, from, { intoId: into, planId: shown.planId })).rejects.toEqual(refusal('LAND_OWNER_MERGE_CHANGED'));
        expect((await inRegister(from))?.shares).toHaveLength(1);
        const again = await previewLandOwnerMerge(A, from, into);
        await pay(from, { amountEur: 5 });
        await expect(mergeAsShown(A, from, { intoId: into, planId: again.planId })).rejects.toEqual(refusal('LAND_OWNER_MERGE_CHANGED'));
        await mergeLandOwners(A, from, into);
        expect((await rentOf(into))).toMatchObject({ rentEur: 50, paidEur: 5 });
    });

    it('is refused when who inherits, or how much, changed after the look', async () => {
        const dead = { deceasedAt: '2021-02-03' };
        const [from, into, parent] = [await person('Синт Списък', dead), await person('Синт Списък'), await person('Синт Баща', dead)];
        const [x, y] = [await person('Синт Първи'), await person('Синт Втори')];
        const heir = (heirId: string, denominator = 2) => ({ heirId, numerator: 1, denominator });
        const changes: Array<() => Promise<unknown>> = [
            // Still one heir, and still one inheritance: another person, another part.
            () => setLandOwnerHeirs(A, from, { heirs: [heir(y)] }),
            () => setLandOwnerHeirs(A, from, { heirs: [heir(y, 3)] }),
            () => setLandOwnerHeirs(A, parent, { heirs: [heir(from, 4)] }),
        ];
        await setLandOwnerHeirs(A, from, { heirs: [heir(x)] });
        await setLandOwnerHeirs(A, parent, { heirs: [heir(from)] });
        for (const change of changes) {
            const { planId } = await previewLandOwnerMerge(A, from, into);
            await change();
            await expect(mergeAsShown(A, from, { intoId: into, planId })).rejects.toEqual(refusal('LAND_OWNER_MERGE_CHANGED'));
        }
        // Control: the same list saved again is the same plan.
        const { planId } = await previewLandOwnerMerge(A, from, into);
        await setLandOwnerHeirs(A, parent, { heirs: [heir(from, 4)] });
        await expect(mergeAsShown(A, from, { intoId: into, planId })).resolves.toBeDefined();
    });

    it('two people merging the pair both ways at once: exactly one of them does', async () => {
        const [p1, p2] = [await property(), await property()];
        const [a, b] = [await person('Синт Огледален'), await person('Синт Огледален')];
        await share(a, [p1, 1, 2]);
        await share(b, [p2, 1, 3]);
        const [ab, ba] = [await previewLandOwnerMerge(A, a, b), await previewLandOwnerMerge(A, b, a)];
        const results = await Promise.allSettled([
            mergeAsShown(A, a, { intoId: b, planId: ab.planId }), mergeAsShown(A, b, { intoId: a, planId: ba.planId }),
        ]);
        expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
        const lost = results.find((r): r is PromiseRejectedResult => r.status === 'rejected')!;
        expect(lost.reason).toEqual(refusal('LAND_OWNER_NOT_FOUND'));
        const left = [await inRegister(a), await inRegister(b)].filter((o) => o !== undefined);
        expect(left).toHaveLength(1);
        expect(left[0]!.shares).toHaveLength(2);
    });

    it('refuses two entries that cannot be one person, and changes nothing', async () => {
        const firmA = await person('Синт ЕООД', { notes: `ЕИК ${EIK_1}` });
        const firmB = await person(`Синт ЕООД, ЕИК ${EIK_2}`);
        const sameFirm = await person('Синт ЕООД', { address: `BG${EIK_1}` });
        await expect(previewLandOwnerMerge(A, firmA, firmB)).rejects.toEqual(refusal('LAND_OWNER_MERGE_ID_DIFFERS'));
        await expect(mergeLandOwners(A, firmA, firmB)).rejects.toEqual(refusal('LAND_OWNER_MERGE_ID_DIFFERS'));
        expect(await inRegister(firmA)).toBeDefined();
        const trader = await person('Синт ЕООД', { phone: '7501010010' });
        expect((await previewLandOwnerMerge(A, firmA, trader)).idsUnlike).toBe(true);
        // Control: the same number is no obstacle.
        await expect(previewLandOwnerMerge(A, firmA, sameFirm)).resolves.toBeDefined();

        const [d1, d2] = [await person('Синт Дата', { deceasedAt: '2020-01-01' }), await person('Синт Дата', { deceasedAt: '2020-01-02' })];
        await expect(mergeLandOwners(A, d1, d2)).rejects.toEqual(refusal('LAND_OWNER_MERGE_DEATH_DIFFERS'));

        // d1 → middle → last: the ends are not one person either way round.
        const [middle, last] = [await person('Синт Среден', { deceasedAt: '2021-01-01' }), await person('Синт Последен')];
        await setLandOwnerHeirs(A, d1, { heirs: [{ heirId: middle, numerator: 1, denominator: 1 }] });
        await setLandOwnerHeirs(A, middle, { heirs: [{ heirId: last, numerator: 1, denominator: 1 }] });
        for (const [f, i] of [[d1, last], [last, d1], [middle, last]]) {
            await expect(mergeLandOwners(A, f, i)).rejects.toEqual(refusal('LAND_OWNER_MERGE_INHERITS'));
        }
        await expect(mergeLandOwners(A, last, last)).rejects.toEqual(refusal('LAND_OWNER_MERGE_SELF'));
    });

    it('refuses a sum no share could be typed as', async () => {
        const p = await property();
        const [from, into] = [await person('Синт Дроб'), await person('Синт Дроб')];
        await share(from, [p, 1, 99_991]);
        await share(into, [p, 1, 99_989]);
        await expect(mergeLandOwners(A, from, into)).rejects.toEqual(refusal('LAND_OWNER_MERGE_SHARE_TOO_FINE'));
        expect((await inRegister(from))?.shares).toHaveLength(1);
    });

    it('is not held up by an имот no longer on the register', async () => {
        const p = await property();
        const [from, into] = [await person('Синт Изтрит'), await person('Синт Изтрит')];
        await share(from, [p, 1, 99_991]);
        await share(into, [p, 1, 99_989]);
        await deleteLandProperty(A, p);
        expect((await previewLandOwnerMerge(A, from, into)).shares).toEqual([]);
        await mergeLandOwners(A, from, into);
        expect(await inRegister(from)).toBeUndefined();
    });

    it('leaves no payout behind when one is recorded at the same moment', async () => {
        const p = await property();
        const [from, into] = [await person('Синт Заедно'), await person('Синт Заедно')];
        await share(from, [p, 1, 2]);
        const { planId } = await previewLandOwnerMerge(A, from, into);
        const results = await Promise.allSettled([
            pay(from, { amountEur: 1 }), mergeAsShown(A, from, { intoId: into, planId }), pay(from, { amountEur: 2 }), pay(from, { amountEur: 3 }),
        ]);
        // Whichever went first, every payout is on the entry in the register:
        // the merge took none by surprise, or it was refused and all are here.
        const merged = results[1].status === 'fulfilled';
        const [here, there] = merged ? [into, from] : [from, into];
        const recorded = results.filter((r, i) => i !== 1 && r.status === 'fulfilled').length;
        expect(await globalPrisma.ownerRentPayout.count({ where: { ownerId: here } })).toBe(recorded);
        expect(await globalPrisma.ownerRentPayout.count({ where: { ownerId: there } })).toBe(0);
        expect(await inRegister(here)).toBeDefined();
        for (const [i, r] of results.entries()) {
            if (r.status === 'rejected') expect(r.reason).toEqual(refusal(i === 1 ? 'LAND_OWNER_MERGE_CHANGED' : 'LAND_OWNER_NOT_FOUND'));
        }
    });

    it('records the merge by id, with no name in it', async () => {
        const [from, into] = [await person('Синт Одитиран', { address: 'ул. Синтетична' }), await person('Синт Одитиран')];
        const [p, parent] = [await property(), await person('Синт Одитиран Старши', { deceasedAt: '2001-01-01' })];
        await share(from, [p, 1, 4]);
        await share(into, [p, 1, 2]);
        await setLandOwnerHeirs(A, parent, { heirs: [{ heirId: from, numerator: 1, denominator: 3 }] });
        await mergeLandOwners(A, from, into);
        const row = await globalPrisma.auditLog.findFirstOrThrow({ where: { tenantId: TENANT_A, action: 'LAND_OWNERS_MERGED', entityId: into } });
        expect(row.detailsJson).toMatchObject({ changedFields: ['address'], after: {
            mergedFromId: from, shares: 1, payouts: 0,
            shareParts: [{ propertyId: p, moving: '1/4', existing: '1/2', total: '3/4' }],
            inheritedParts: [{ deceasedId: parent, moving: '1/3', existing: null, total: '1/3' }],
        } });
        const all = await globalPrisma.auditLog.findMany({ where: { tenantId: TENANT_A, entityId: { in: [from, into] } } });
        expect(all.length).toBeGreaterThan(1);
        expect(JSON.stringify(all)).not.toMatch(/Одитиран|Синтетична/);
    });

    it('is for who may write, on their own farm', async () => {
        const [from, into] = [await person('Синт Чужд'), await person('Синт Чужд')];
        const reader = makeRequestContext('READER', { tenantId: TENANT_A, userId: USER_ID });
        await expect(mergeAsShown(reader, from, { intoId: into, planId: 'x' })).rejects.toMatchObject({ status: 403 });
        await expect(mergeAsShown(B, from, { intoId: into, planId: 'x' })).rejects.toEqual(refusal('LAND_OWNER_NOT_FOUND'));
        await expect(previewLandOwnerMerge(B, from, into)).rejects.toEqual(refusal('LAND_OWNER_NOT_FOUND'));
        const abroad = (await createLandOwner(B, { fullName: 'Синт Чужд' })).id;
        await expect(mergeLandOwners(A, from, abroad)).rejects.toEqual(refusal('LAND_OWNER_NOT_FOUND'));
        expect(await inRegister(from)).toBeDefined();
    });
});
