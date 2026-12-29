/** Which register is read, and how a product is found in it (#4037). Every row is made up. */
import { MembershipStatus, PrismaClient, Role } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';

import { DB_AVAILABLE, DB_URL } from './db-helper';
import { catalogUnitId } from '../helpers/catalog-units';
import { makeRequestContext } from '../helpers/make-context';
import { checkSprayInRegister } from '@/app-layer/usecases/register-check';
import { listProductsAgainst, listRegisterProducts } from '@/app-layer/usecases/register-products';
import { hashForLookup } from '@/lib/security/encryption';

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = `reg-${randomUUID().slice(0, 8)}`;
const NUMBER = String(90000 + Math.floor(Math.random() * 9000));
const farm = { tenantId: '', userId: '', unit: '' };
const ctx = () => makeRequestContext('OWNER', { userId: farm.userId, tenantId: farm.tenantId, tenantSlug: TAG });
const imports: string[] = [];

/** Far ahead, so that it is the newest whatever another suite left. */
async function register(at: string, doseMax: number, over: { completed?: boolean } = {}) {
    const { id } = await prisma.pppRegisterImport.create({ data: {
        importedById: farm.userId, sourceName: TAG, entryCount: 1, importedAt: new Date(at), cropsKnown: true,
        completedAt: over.completed === false ? null : new Date(at),
        entries: { create: [{
            crop: 'Пшеница\nСрещу ръжди', crops: ['пшеница'], productName: 'ПРОБНИК 100 ЕК', pppRegistrationNo: `0${NUMBER}-ПРЗ-1/01.02.2020 г.`,
            doseMin: 10, doseMax, doseUnit: 'мл продукт/ дка', quarantinePeriodDays: 28,
        }] },
    } });
    imports.push(id);
}
const item = async (category: 'PESTICIDE' | 'FERTILIZER', pppRegistrationNo: string | null) =>
    (await prisma.item.create({ data: { tenantId: farm.tenantId, name: `Наш ${randomUUID().slice(0, 5)}`, category, defaultUnitId: farm.unit, pppRegistrationNo } })).id;

beforeAll(async () => {
    if (!DB_AVAILABLE) return;
    const email = `${TAG}@example.test`;
    farm.userId = (await prisma.user.create({ data: { email, emailHash: hashForLookup(email) } })).id;
    farm.tenantId = (await prisma.tenant.create({ data: { name: TAG, slug: TAG } })).id;
    await prisma.tenantMembership.create({ data: { tenantId: farm.tenantId, userId: farm.userId, role: Role.OWNER, status: MembershipStatus.ACTIVE } });
    farm.unit = await catalogUnitId(prisma, 'l');
    await register('2099-01-01T10:00:00Z', 50);
    await register('2099-02-01T10:00:00Z', 100);
    await register('2099-03-01T10:00:00Z', 5, { completed: false });
});
afterAll(async () => {
    if (DB_AVAILABLE) await prisma.pppRegisterImport.deleteMany({ where: { id: { in: imports } } });
    await prisma.$disconnect();
});

describeFn('a spraying beside the register', () => {
    it('is compared with the newest finished import, never with an older or a half-written one', async () => {
        const at = (dose: number) => checkSprayInRegister(ctx(), { product: 'Пробник 100 ек', crop: 'Wheat', dose, unit: 'ml-per-dca', periodDays: 28 });
        expect(await at(80)).toEqual({ registerOf: '2099-02-01', findings: [], unclear: [] });
        expect((await at(200)).findings).toEqual([{ code: 'DOSE_ABOVE', limit: 100, unit: 'ml-per-dca' }]);
    });

    it('a product of the farm is found by its registration number, whatever it is called there', async () => {
        const itemId = await item('PESTICIDE', `${NUMBER}-ПРЗ`);
        expect((await checkSprayInRegister(ctx(), { itemId, crop: 'Sunflower' })).findings).toEqual([{ code: 'OTHER_CROPS', crop: 'слънчоглед', crops: ['пшеница'] }]);
        const unknown = await item('PESTICIDE', null);
        expect(await checkSprayInRegister(ctx(), { itemId: unknown, crop: 'Wheat' })).toMatchObject({ findings: [], unclear: ['PRODUCT'] });
    });

    it('the names to type from are of the newest finished import, active, each under its own name', async () => {
        const { registerOf, products } = await listRegisterProducts(ctx());
        expect(registerOf).toBe('2099-02-01');
        expect(products).toEqual([{ name: 'ПРОБНИК 100 ЕК', number: `0${NUMBER}-ПРЗ-1` }]);
        await prisma.pppRegisterEntry.createMany({ data: [
            { importId: imports[1]!, crop: 'Лозя', productName: 'ДВЕ ИМЕНА/ВТОРОТО', pppRegistrationNo: '77-ПРЗ-1/01.01.2020' },
            { importId: imports[1]!, crop: 'Лозя', productName: 'ОТТЕГЛЕН', pppRegistrationNo: '78-ПРЗ-1/01.01.2020', withdrawn: true },
        ] });
        expect((await listRegisterProducts(ctx())).products.map((p) => p.name).sort()).toEqual(['ВТОРОТО', 'ДВЕ ИМЕНА', 'ПРОБНИК 100 ЕК']);
    });

    it('a fertiliser is not looked for, and another farm\'s product is not found', async () => {
        expect(await checkSprayInRegister(ctx(), { itemId: await item('FERTILIZER', null), crop: 'Wheat' })).toEqual({ registerOf: null, findings: [], unclear: [] });
        const other = makeRequestContext('OWNER', { userId: farm.userId, tenantId: 'another-farm', tenantSlug: 'another' });
        await expect(checkSprayInRegister(other, { itemId: await item('PESTICIDE', null), crop: 'Wheat' })).rejects.toThrow();
    });

    it('the products for a crop against a target are of the newest finished import, active, by name alone (#4092)', async () => {
        const importId = imports[1]!;
        await prisma.pppRegisterEntry.createMany({ data: [
            { importId, crop: 'Царевица\nСрещу широколистни плевели', crops: ['царевица'], productName: 'ПРОБА АЛФА', doseMin: 10, doseMax: 20, doseUnit: 'мл/дка' },
            { importId, crop: 'Царевица\nСрещу широколистни плевели', crops: ['царевица'], productName: 'ПРОБА ОТТЕГЛЕНА', withdrawn: true },
            { importId: imports[0]!, crop: 'Царевица\nСрещу широколистни плевели', crops: ['царевица'], productName: 'ПРОБА СТАРА' },
        ] });
        const found = await listProductsAgainst(ctx(), { crop: 'царевицата', against: 'широколистни плевели' });
        expect(found).toEqual({
            answer: 'FOUND', registerOf: '2099-02-01', only: ['ПРОБА АЛФА'], withOtherWeeds: [], allWeeds: [], forItsKind: [], notClear: [], forGroupsOfCrops: [], sweetMaizeOnly: [],
        });
        expect(await listProductsAgainst(ctx(), { crop: 'царевица', against: 'мана' })).toMatchObject({ answer: 'NONE_FOUND', registerOf: '2099-02-01' });
        expect(await listProductsAgainst(ctx(), { crop: 'ананас', against: 'мана' })).toEqual({ answer: 'UNKNOWN_CROP' });
        expect(await listProductsAgainst(ctx(), { crop: 'царевица', against: 'препарати' })).toEqual({ answer: 'WHICH_TARGET' });
    });
});
