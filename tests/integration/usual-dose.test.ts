/**
 * A dose far from what the farm uses is asked about (#3901), over records made as
 * the form makes them. Every product and dose is invented.
 */
import { MembershipStatus, PrismaClient, Role } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';

import { DB_AVAILABLE, DB_URL } from './db-helper';
import { catalogUnitId } from '../helpers/catalog-units';
import { makeRequestContext } from '../helpers/make-context';
import { deleteDiaryTreatment, recordDiaryTreatment } from '@/app-layer/usecases/diary-treatment';
import { unusualDose } from '@/app-layer/usecases/usual-dose';
import { hashForLookup } from '@/lib/security/encryption';

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = `dose-${randomUUID().slice(0, 8)}`;
const farm = { tenantId: '', userId: '', parcels: [] as string[] };
const units: Record<string, string> = {};
const ctx = () => makeRequestContext('OWNER', { userId: farm.userId, tenantId: farm.tenantId, tenantSlug: TAG });

const newProduct = async () => {
    const name = `Препарат ${randomUUID().slice(0, 6)}`;
    const { id } = await prisma.item.create({ data: { tenantId: farm.tenantId, name, category: 'PESTICIDE', defaultUnitId: units.l! } });
    return { id, name };
};
async function used(itemId: string, dose: number, unit: string, day: string): Promise<string> {
    const handle = randomUUID();
    await recordDiaryTreatment(ctx(), {
        kind: 'SPRAY', occurredOn: day, parcelIds: farm.parcels, productItemId: itemId, doseValue: dose, doseUnitId: units[unit]!, title: 'Пръскане',
    }, handle);
    return handle;
}
const ask = (product: string, value: number, unit = 'мл/дка') => unusualDose(ctx(), { product, value, unit });

beforeAll(async () => {
    if (!DB_AVAILABLE) return;
    const email = `${TAG}@example.test`;
    farm.userId = (await prisma.user.create({ data: { email, emailHash: hashForLookup(email) } })).id;
    farm.tenantId = (await prisma.tenant.create({ data: { name: TAG, slug: TAG } })).id;
    await prisma.tenantMembership.create({ data: { tenantId: farm.tenantId, userId: farm.userId, role: Role.OWNER, status: MembershipStatus.ACTIVE } });
    for (const key of ['l', 'ml-per-dca', 'l-per-ha', 'g-per-dca']) units[key] = await catalogUnitId(prisma, key);
    const { id: locationId } = await prisma.location.create({ data: { tenantId: farm.tenantId, name: 'Block' } });
    for (const name of ['A', 'B']) {
        farm.parcels.push((await prisma.parcel.create({ data: { tenantId: farm.tenantId, locationId, name, areaHa: 4 } })).id);
    }
});
afterAll(() => prisma.$disconnect());

describeFn('a dose beside the farm\'s own', () => {
    it('«двеста» for «двайсет» is asked about, in whatever unit either is, and a close one is not', async () => {
        const item = await newProduct();
        await used(item.id, 20, 'ml-per-dca', '2026-04-01');
        // 0.25 L/ha is 25 ml/dca.
        await used(item.id, 0.25, 'l-per-ha', '2026-05-03');
        const strange = await ask(item.name.toUpperCase(), 200);
        expect(strange).toMatchObject({ on: '2026-05-03' });
        expect(strange!.usual).toMatch(/^0[.,]25 /);
        expect(await ask(item.name, 2, 'л/ха')).not.toBeNull();
        expect(await ask(item.name, 40)).toBeNull();
        expect(await ask(item.name, 0.3, 'л/ха')).toBeNull();
    });

    it('a dose this farm has used before is not strange, however rare', async () => {
        const item = await newProduct();
        for (const [dose, day] of [[20, '2026-04-01'], [20, '2026-04-10'], [200, '2026-05-01']] as const) {
            await used(item.id, dose, 'ml-per-dca', day);
        }
        expect(await ask(item.name, 200)).toBeNull();
        expect(await ask(item.name, 2000)).not.toBeNull();
    });

    it('nothing is asked without something to compare with', async () => {
        const item = await newProduct();
        expect(await ask(item.name, 200)).toBeNull();
        await used(item.id, 20, 'g-per-dca', '2026-04-01');
        expect(await ask(item.name, 200)).toBeNull();
        expect(await ask('Няма такъв', 200)).toBeNull();
        expect(await ask(item.name, 200, 'по малко')).toBeNull();
    });

    it('a deleted treatment says nothing of what is usual', async () => {
        const item = await newProduct();
        const handle = await used(item.id, 20, 'ml-per-dca', '2026-04-01');
        expect(await ask(item.name, 200)).not.toBeNull();
        await deleteDiaryTreatment(ctx(), handle);
        expect(await ask(item.name, 200)).toBeNull();
    });
});
