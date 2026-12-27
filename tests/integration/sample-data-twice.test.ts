/** The sample farm can be loaded, cleared and loaded again in one year (#3924). */
import { MembershipStatus, PrismaClient, Role } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';

import { DB_AVAILABLE, DB_URL } from './db-helper';
import { catalogUnitId } from '../helpers/catalog-units';
import { makeRequestContext } from '../helpers/make-context';
import { clearSampleData, loadSampleData } from '@/app-layer/usecases/sample-data';
import { hashForLookup } from '@/lib/security/encryption';

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = `sd2-${randomUUID().slice(0, 8)}`;

afterAll(() => prisma.$disconnect());

describeFn('sample data', () => {
    it('loads again after it was cleared, and leaves one live season', async () => {
        const email = `${TAG}@example.test`;
        const { id: userId } = await prisma.user.create({ data: { email, emailHash: hashForLookup(email) } });
        const { id: tenantId } = await prisma.tenant.create({ data: { name: TAG, slug: TAG } });
        await prisma.tenantMembership.create({ data: { tenantId, userId, role: Role.OWNER, status: MembershipStatus.ACTIVE } });
        const ctx = makeRequestContext('OWNER', { userId, tenantId, tenantSlug: TAG });

        // Without a weight unit the sample has no batch, and this would miss it.
        await catalogUnitId(prisma, 'kg');

        for (let round = 0; round < 3; round += 1) {
            await loadSampleData(ctx);
            const live = await prisma.season.findMany({ where: { tenantId, deletedAt: null }, select: { key: true } });
            expect(live).toEqual([{ key: `sample-${new Date().getUTCFullYear()}` }]);
            expect(await prisma.inventoryLot.findMany({ where: { tenantId, deletedAt: null }, select: { lotCode: true } }))
                .toEqual([{ lotCode: `ПРИМЕР-00${round + 1}` }]);
            await clearSampleData(ctx);
            expect(await prisma.season.count({ where: { tenantId, deletedAt: null } })).toBe(0);
        }
    });
});
