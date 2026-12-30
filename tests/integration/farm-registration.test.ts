/** What a farm's registration data is read from (#4110), against a real database. */
import * as dotenv from 'dotenv';
import path from 'node:path';
dotenv.config({ path: path.resolve(__dirname, '../../.env.test') });

jest.mock('@/app-layer/usecases/cadastre-settlement-index', () => ({
    ...jest.requireActual('@/app-layer/usecases/cadastre-settlement-index'),
    resolveSettlementIndexes: async () => ({ pending: new Set(), unavailable: new Set(), absent: new Set() }),
}));

import { randomUUID } from 'crypto';
import { prisma as globalPrisma } from '@/lib/prisma';
import { getFarmRegistration } from '@/app-layer/usecases/farm-registration';
import { createLandProperty, setLeaseProperties } from '@/app-layer/usecases/land-properties';
import { hashForLookup } from '@/lib/security/encryption';
import { makeRequestContext } from '../helpers/make-context';
import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
jest.setTimeout(60_000);
const TAG = randomUUID().slice(0, 8);
const FARM = `reg-${TAG}`;
const OTHER = `reg-other-${TAG}`;
const USER = `reg-user-${TAG}`;

it('reports whether the DB-backed assertions actually ran', () => {
    if (!DB_AVAILABLE) console.warn('\n[farm-registration] SKIPPED — no database reachable.\n');
    if (process.env.RLS_GUARDRAIL_REQUIRE_DB === '1') expect(DB_AVAILABLE).toBe(true);
    expect(FARM).not.toBe(OTHER);
});

describeFn('farm registration — real database', () => {
    const ctx = (tenantId: string) => makeRequestContext('ADMIN', { tenantId, tenantSlug: tenantId, userId: USER });
    const where = { tenantId: { in: [FARM, OTHER] } };

    beforeAll(async () => {
        for (const id of [FARM, OTHER]) await globalPrisma.tenant.create({ data: { id, name: id, slug: id } });
        const email = `${USER}@example.test`;
        await globalPrisma.user.create({ data: { id: USER, email, emailHash: hashForLookup(email) } });
        const at = async (tenantId: string, deletedAt: Date | null = null) => (await globalPrisma.location.create({ data: { tenantId, name: `Loc ${deletedAt}`, deletedAt } })).id;
        const live = await at(FARM);
        const gone = await at(FARM, new Date());
        const parcel = (name: string, cropType: string | null, areaHa: number | null, over: Record<string, unknown> = {}) =>
            globalPrisma.parcel.create({ data: { tenantId: FARM, locationId: live, name, cropType, areaHa, ...over } as never });
        const first = await parcel('99881.1', 'Пшеница', 10.5);
        await parcel('99881-2', 'Wheat', 2.25);
        await parcel('Поле', 'Слънчоглед', 4, { ekatte: '99881' });
        await parcel('99881.4', null, 1);
        await parcel('99881.5', 'Синтетична трева', null);
        await parcel('Без землище', 'Рапица', 3);
        await parcel('99881.6', 'Пшеница', 100, { locationId: gone });
        await parcel('99881.7', 'Пшеница', 100, { deletedAt: new Date() });
        await globalPrisma.parcel.create({ data: { tenantId: OTHER, locationId: await at(OTHER), name: '99881.9', cropType: 'Пшеница', areaHa: 100 } });

        const leased = await createLandProperty(ctx(FARM), { cadastralId: '99881-3-10', areaDca: 12.5 });
        await createLandProperty(ctx(FARM), { cadastralId: '99881-3-2', areaDca: null });
        const lease = await globalPrisma.parcelLease.create({
            data: { tenantId: FARM, parcelId: first.id, lessorName: 'Синт Наемодател', kind: 'NAEM', startDate: new Date('2026-10-01'), endDate: new Date('2027-09-30') },
        });
        await setLeaseProperties(ctx(FARM), lease.id, { propertyIds: [leased.id] });
    });

    afterAll(async () => {
        await globalPrisma.leaseProperty.deleteMany({ where });
        await globalPrisma.landProperty.deleteMany({ where });
        await globalPrisma.parcelLease.deleteMany({ where });
        await globalPrisma.parcel.deleteMany({ where });
        await globalPrisma.location.deleteMany({ where });
        await globalPrisma.auditLog.deleteMany({ where }).catch(() => undefined);
        await globalPrisma.tenant.deleteMany({ where: { id: { in: [FARM, OTHER] } } }).catch(() => undefined);
        await globalPrisma.user.deleteMany({ where: { id: USER } }).catch(() => undefined);
        await globalPrisma.$disconnect();
    });

    it('adds up this farm\'s fields by crop, a form per землище', async () => {
        const data = await getFarmRegistration(ctx(FARM), '2026-12-30');
        expect(data).toMatchObject({ farmingYear: 2026, truncated: false });
        expect(data.forms.map((f) => f.ekatte)).toEqual(['99881', null]);
        const [first, unplaced] = data.forms;
        expect(first.crops).toEqual([
            { codes: ['3001'], name: 'Обикновена (мека) пшеница', areaHa: 12.75, intended: false },
            { codes: ['3018'], name: 'Слънчоглед', areaHa: 4, intended: true },
            { codes: [], name: 'Синтетична трева', areaHa: 0, intended: false },
        ]);
        expect(first).toMatchObject({ parcelsWithoutCrop: 1, parcelsWithoutArea: 1 });
        expect(unplaced.crops).toEqual([{ codes: ['3019'], name: 'Рапица', areaHa: 3, intended: false }]);
    });

    it('lists an имот under its contract, and one without a contract with none', async () => {
        const [form] = (await getFarmRegistration(ctx(FARM), '2026-12-30')).forms;
        expect(form.properties).toEqual([
            { cadastralId: '99881.3.2', landUse: null, kinds: [], areaHa: null },
            { cadastralId: '99881.3.10', landUse: null, kinds: ['NAEM'], areaHa: 1.25 },
        ]);
        // The year after it, the same contract is over.
        const [later] = (await getFarmRegistration(ctx(FARM), '2027-10-01')).forms;
        expect(later.properties.map((p) => p.kinds)).toEqual([[], []]);
    });

    it('counts spring crops as sown from 1 April', async () => {
        const intended = async (day: string) => (await getFarmRegistration(ctx(FARM), day)).forms[0].crops[1].intended;
        expect([await intended('2027-03-31'), await intended('2027-04-01'), await intended('2027-10-01')]).toEqual([true, false, true]);
    });

    it('shows another farm nothing of this one', async () => {
        const data = await getFarmRegistration(ctx(OTHER), '2026-12-30');
        expect(data.forms.flatMap((f) => f.crops.map((c) => c.areaHa))).toEqual([100]);
        expect(data.forms.flatMap((f) => f.properties)).toEqual([]);
    });
});
