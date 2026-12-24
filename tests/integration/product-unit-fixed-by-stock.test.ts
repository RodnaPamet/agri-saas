/**
 * A product's unit does not change under its lots.
 *
 * A lot is opened in its product's unit and every ledger row carries that unit.
 * `updateItem` let `defaultUnitId` move with nothing checked, so changing a
 * product from litres to kilograms left 100 litres in the store under a product
 * that now says kilograms, and the next spray was taken off in the new unit.
 * Nothing recomputed, nothing warned.
 */
import { MembershipStatus, PrismaClient, Role } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';
import { DB_AVAILABLE, DB_URL } from './db-helper';
import { hashForLookup } from '@/lib/security/encryption';
import { updateItem } from '@/app-layer/usecases/catalog';
import { catalogUnitId } from '../helpers/catalog-units';
import { makeRequestContext } from '../helpers/make-context';

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

const TAG = `unitfix-${randomUUID().slice(0, 8)}`;
let tenantId = '';
let userId = '';
let litreId = '';
let kgId = '';

const ctx = () => makeRequestContext('OWNER', { userId, tenantId, tenantSlug: TAG });
const unitOf = async (itemId: string) =>
    (await prisma.item.findUniqueOrThrow({ where: { id: itemId }, select: { defaultUnitId: true } })).defaultUnitId;

async function product(name: string, lot?: { deletedAt?: Date }) {
    const item = await prisma.item.create({
        data: { tenantId, name: `${name} ${TAG}`, category: 'FERTILIZER', defaultUnitId: litreId },
    });
    if (lot) {
        await prisma.inventoryLot.create({
            data: { tenantId, itemId: item.id, lotCode: `${name}-${TAG}`, unitId: litreId, quantityOnHand: 0, ...lot },
        });
    }
    return item.id;
}

beforeAll(async () => {
    if (!DB_AVAILABLE) return;
    await prisma.$connect();
    const email = `${TAG}@example.test`;
    userId = (await prisma.user.create({ data: { email, emailHash: hashForLookup(email) } })).id;
    tenantId = (await prisma.tenant.create({ data: { name: TAG, slug: TAG } })).id;
    await prisma.tenantMembership.create({
        data: { tenantId, userId, role: Role.OWNER, status: MembershipStatus.ACTIVE },
    });
    litreId = await catalogUnitId(prisma, 'l');
    kgId = await catalogUnitId(prisma, 'kg');
});

afterAll(async () => {
    await prisma.$disconnect();
});

describeFn('a product\'s unit and its lots (DB)', () => {
    it('refuses a new unit once the product has a lot', async () => {
        const id = await product('Stocked', {});
        await expect(updateItem(ctx(), id, { defaultUnitId: kgId })).rejects.toMatchObject({
            status: 409,
            code: 'PRODUCT_UNIT_FIXED_BY_STOCK',
        });
        expect(await unitOf(id)).toBe(litreId);
    });

    it('refuses it for a lot that was since removed: its movements still carry the unit', async () => {
        const id = await product('Removed', { deletedAt: new Date() });
        await expect(updateItem(ctx(), id, { defaultUnitId: kgId })).rejects.toMatchObject({
            code: 'PRODUCT_UNIT_FIXED_BY_STOCK',
        });
    });

    it('lets the rest of a stocked product be edited, with the unit sent unchanged', async () => {
        // The web form sends EVERY field on edit, so a check on "was a unit
        // sent" would refuse every rename of every product in the store.
        const id = await product('Renamed', {});
        await expect(
            updateItem(ctx(), id, { name: `New name ${TAG}`, defaultUnitId: litreId }),
        ).resolves.toMatchObject({ name: `New name ${TAG}` });
    });

    it('lets a product with no lots take another unit', async () => {
        const id = await product('Unstocked');
        await updateItem(ctx(), id, { defaultUnitId: kgId });
        expect(await unitOf(id)).toBe(kgId);
    });
});
