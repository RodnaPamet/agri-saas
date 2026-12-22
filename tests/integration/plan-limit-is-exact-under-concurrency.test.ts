/**
 * The listing cap holds when creates arrive together.
 *
 * Two facts, against the real database because both are about it:
 *
 *   1. In self-hosted mode (no Stripe key, which is production) a farm has a
 *      finite number of ACTIVE listings, and withdrawing one frees its place.
 *   2. The count and the insert are serialised per farm. Sharing one
 *      transaction is not enough: under READ COMMITTED, open transactions do
 *      not see each other's rows, so a burst at limit-1 all counted limit-1.
 *
 * The cap is set low through its env var rather than by making 100 rows.
 */
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';

import { createListing, withdrawListing } from '@/app-layer/usecases/exchange';
import { getBillingMode } from '@/lib/billing/entitlements';
import { makeRequestContext } from '../helpers/make-context';
import { DB_URL, DB_AVAILABLE } from './db-helper';

/** Bare client: fixtures write no audit rows. */
const raw = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

const s = randomUUID().slice(0, 8);
const USER = `u-cap-${s}`;
const CAP = 3;
const original = process.env.EXCHANGE_MAX_ACTIVE_LISTINGS;

async function makeFarm(): Promise<string> {
    const id = `t-cap-${randomUUID()}`;
    await raw.tenant.create({ data: { id, name: id, slug: id } });
    return id;
}

const publish = (tenantId: string) =>
    createListing(makeRequestContext('OWNER', { tenantId, userId: USER, requestId: `r-${randomUUID()}` }), {
        side: 'SELL', kind: 'CULTURE', commodity: 'wheat', quantityTonnes: 10, regionCode: 'BG-16',
    });

const active = (tenantId: string) =>
    raw.exchangeListing.count({ where: { sellerTenantId: tenantId, status: 'ACTIVE' } });

describeFn('the ACTIVE-listing cap', () => {
    beforeAll(async () => {
        process.env.EXCHANGE_MAX_ACTIVE_LISTINGS = String(CAP);
        await raw.user.create({
            data: { id: USER, email: `${USER}@example.test`, emailHash: `h-${USER}`, name: USER },
        });
    });

    afterAll(async () => {
        if (original === undefined) delete process.env.EXCHANGE_MAX_ACTIVE_LISTINGS;
        else process.env.EXCHANGE_MAX_ACTIVE_LISTINGS = original;
        await raw.exchangeListing.deleteMany({ where: { sellerUserId: USER } });
        await raw.$disconnect();
    });

    it('runs in the mode production runs in', () => {
        expect(getBillingMode()).toBe('SELFHOSTED');
    });

    it('refuses the listing past the cap, and a withdrawal frees a place', async () => {
        const farm = await makeFarm();
        // Control: every listing up to the cap is accepted.
        const made = [];
        for (let i = 0; i < CAP; i++) made.push(await publish(farm));

        await expect(publish(farm)).rejects.toMatchObject({
            status: 403,
            code: 'PLAN_LIMIT_EXCEEDED',
            params: { resource: 'exchange_listing', limit: String(CAP) },
        });

        await withdrawListing(
            makeRequestContext('OWNER', { tenantId: farm, userId: USER, requestId: `r-${randomUUID()}` }),
            made[0].id,
        );
        await expect(publish(farm)).resolves.toBeDefined();
    });

    it('ten creates at once with one place left fill exactly that place', async () => {
        const farm = await makeFarm();
        for (let i = 0; i < CAP - 1; i++) await publish(farm);

        const results = await Promise.allSettled(Array.from({ length: 10 }, () => publish(farm)));

        const refused = results.filter((r) => r.status === 'rejected');
        // Refused by the CAP, not by a timeout that would also leave few rows.
        expect(refused.map((r) => (r as PromiseRejectedResult).reason.code)).toEqual(
            Array(9).fill('PLAN_LIMIT_EXCEEDED'),
        );
        expect(await active(farm)).toBe(CAP);
    });
});
