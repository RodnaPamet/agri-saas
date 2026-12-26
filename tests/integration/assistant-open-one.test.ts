/**
 * One expense and one product by the person's words (#3927), on real rows: a
 * mocked list would carry a description that the real one leaves out.
 */
import { PrismaClient, Role, MembershipStatus } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';
import { DB_URL, DB_AVAILABLE } from './db-helper';
import { hashForLookup } from '@/lib/security/encryption';
import { makeRequestContext } from '../helpers/make-context';
import { openScreen, OpenScreenArgs } from '@/app-layer/ai/assistant/open-screen';
import { createCostEntry } from '@/app-layer/usecases/cost-entry';

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = `one-${randomUUID().slice(0, 8)}`;
const TENANT_ID = `t-${TAG}`;
let userId = '';
let itemId = '';
let costId = '';

describeFn('opening one record', () => {
    const ctx = () => makeRequestContext(Role.OWNER, { userId, tenantId: TENANT_ID, tenantSlug: TAG });
    const go = (args: Record<string, unknown>) => openScreen(ctx(), OpenScreenArgs.parse(args), { farmData: true });

    beforeAll(async () => {
        await prisma.$connect();
        await prisma.tenant.create({ data: { id: TENANT_ID, name: TENANT_ID, slug: TAG } });
        const email = `${TAG}@example.test`;
        userId = (await prisma.user.create({ data: { email, emailHash: hashForLookup(email) } })).id;
        await prisma.tenantMembership.create({ data: { tenantId: TENANT_ID, userId, role: Role.OWNER, status: MembershipStatus.ACTIVE } });
        const unit = await prisma.unit.upsert({ where: { key: 'l' }, update: {}, create: { key: 'l', symbol: 'l', name: 'Litre', measure: 'VOLUME' } });
        itemId = (await prisma.item.create({ data: { tenantId: TENANT_ID, name: 'Нафта пробна', category: 'FUEL', defaultUnitId: unit.id } })).id;
        const entry = { currency: 'EUR', allocationBasis: 'TARGET' as const };
        costId = (await createCostEntry(ctx(), {
            ...entry, category: 'FUEL', amount: 1234.5, incurredOn: '2026-05-04', supplier: 'Пробен ЕООД', itemId, description: 'тайна бележка',
        })).id;
        await createCostEntry(ctx(), { ...entry, category: 'SEED', amount: 80, incurredOn: '2026-06-01', supplier: 'Друг ЕООД' });
    });
    afterAll(async () => {
        await prisma.$disconnect();
    });

    it('finds the expense by its product, its supplier, and its kind and month', async () => {
        const wanted = `/grain/costs?costId=${costId}`;
        for (const args of [
            { name: 'нафта' }, { name: 'пробен' }, { filters: { costCategory: 'FUEL', from: '2026-05-01', to: '2026-05-31' } },
            { filters: { from: '2026-05-04', to: '2026-05-04' } },
        ]) {
            expect([args, (await go({ screen: 'grain.cost-open', ...args })).open?.web]).toEqual([args, wanted]);
        }
    });

    it('neither searches a private description nor shows it', async () => {
        const byNote = await go({ screen: 'grain.cost-open', name: 'тайна' });
        expect(byNote.open?.web).toBe('/grain/costs');
        const found = await go({ screen: 'grain.cost-open', name: 'пробен' });
        expect(JSON.stringify(found)).not.toContain('тайна');
        expect(found.open?.label).toContain('Пробен ЕООД');
    });

    it('finds the product', async () => {
        expect((await go({ screen: 'stock.open-one', name: 'нафта' })).open?.web).toBe(`/inventory?itemId=${itemId}`);
    });
});
