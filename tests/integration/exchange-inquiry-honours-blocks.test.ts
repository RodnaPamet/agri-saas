/**
 * An inquiry is contact, so both blocks refuse it.
 *
 * `openExchangeThread` and `sendExchangeMessage` have always asked the exchange
 * block and the person block. `createInquiry` reaches the same seller (a bell
 * row and an email to every admin) and asked neither, so a blocked buyer still
 * had one message per listing.
 *
 * Runs against the real database because the person block is only visible
 * through an RLS arm (#1664): a mocked client would return the row whatever the
 * policy said. The email is the one thing mocked, and its silence is asserted.
 */
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';

const sendInquiryEmail = jest.fn().mockResolvedValue({ sent: true });
jest.mock('@/lib/email/inquiry-email', () => ({
    sendInquiryEmail: (...a: unknown[]) => sendInquiryEmail(...a),
}));

import { createInquiry } from '@/app-layer/usecases/exchange';
import { makeRequestContext } from '../helpers/make-context';
import { DB_URL, DB_AVAILABLE } from './db-helper';

/** Bare client: fixtures write no audit rows. */
const raw = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

const s = randomUUID().slice(0, 8);
const SELLER_TENANT = `t-inqblk-seller-${s}`;
const BUYER_TENANT = `t-inqblk-buyer-${s}`;
const SELLER = `u-inqblk-seller-${s}`;
const BUYER = `u-inqblk-buyer-${s}`;

async function makeListing(): Promise<string> {
    const id = `lst-inqblk-${randomUUID()}`;
    await raw.exchangeListing.create({
        data: {
            id, sellerTenantId: SELLER_TENANT, sellerUserId: SELLER,
            side: 'SELL', kind: 'CULTURE', commodity: 'wheat', quantityTonnes: 10,
            regionCode: 'BG-16', regionName: 'Plovdiv', lat: 42.1, lon: 24.7,
            status: 'ACTIVE',
        },
    });
    return id;
}

const inquire = (listingId: string) =>
    createInquiry(
        makeRequestContext('OWNER', { tenantId: BUYER_TENANT, userId: BUYER, requestId: `r-${randomUUID()}` }),
        { listingId, message: 'Интересувам се' },
    );

const refusal = async (p: Promise<unknown>) => {
    try {
        await p;
    } catch (e) {
        const err = e as { code?: string; status?: number; message?: string };
        return { code: err.code, status: err.status, message: err.message };
    }
    throw new Error('expected a refusal');
};

const sellerNotices = () => raw.notification.count({ where: { tenantId: SELLER_TENANT } });

describeFn('createInquiry honours both block tables', () => {
    beforeAll(async () => {
        for (const id of [SELLER_TENANT, BUYER_TENANT]) {
            await raw.tenant.create({ data: { id, name: id, slug: id } });
        }
        for (const id of [SELLER, BUYER]) {
            await raw.user.create({
                data: { id, email: `${id}@example.test`, emailHash: `h-${id}`, name: id },
            });
        }
        await raw.tenantMembership.create({
            data: { tenantId: SELLER_TENANT, userId: SELLER, role: 'ADMIN', status: 'ACTIVE' },
        });
    });

    afterEach(async () => {
        sendInquiryEmail.mockClear();
        await raw.exchangeBlock.deleteMany({ where: { sellerTenantId: SELLER_TENANT } });
        await raw.userBlock.deleteMany({
            where: { OR: [{ blockerUserId: SELLER }, { blockerUserId: BUYER }] },
        });
    });

    afterAll(async () => {
        // Listings go (with their inquiries); users and tenants stay, because
        // the successful inquiry audited them and that log is append-only.
        await raw.exchangeInquiry.deleteMany({ where: { inquirerTenantId: BUYER_TENANT } });
        await raw.exchangeListing.deleteMany({ where: { sellerTenantId: SELLER_TENANT } });
        await raw.$disconnect();
    });

    it('CONTROL: an unblocked buyer reaches the seller, with a notice and an email', async () => {
        const before = await sellerNotices();
        await expect(inquire(await makeListing())).resolves.toMatchObject({ status: 'PENDING' });
        expect(await sellerNotices()).toBe(before + 1);
        expect(sendInquiryEmail).toHaveBeenCalledTimes(1);
    });

    it('an exchange block refuses, says so, and nothing reaches the seller', async () => {
        await raw.exchangeBlock.create({
            data: { sellerTenantId: SELLER_TENANT, blockedUserId: BUYER, createdByUserId: SELLER },
        });
        const listingId = await makeListing();
        const before = await sellerNotices();

        expect(await refusal(inquire(listingId))).toMatchObject({ code: 'THREAD_BLOCKED', status: 403 });

        expect(await raw.exchangeInquiry.count({ where: { listingId } })).toBe(0);
        expect(await sellerNotices()).toBe(before);
        expect(sendInquiryEmail).not.toHaveBeenCalled();
    });

    it.each([
        ['the seller blocked the buyer', SELLER, BUYER],
        ['the buyer blocked the seller', BUYER, SELLER],
    ])('a person block (%s) answers exactly as a listing that does not exist', async (_l, blocker, blocked) => {
        await raw.userBlock.create({ data: { blockerUserId: blocker, blockedUserId: blocked } });
        const listingId = await makeListing();
        const before = await sellerNotices();

        const refused = await refusal(inquire(listingId));
        expect(refused).toEqual(await refusal(inquire(`lst-absent-${randomUUID()}`)));
        expect(refused.code).toBe('LISTING_NOT_FOUND');

        expect(await raw.exchangeInquiry.count({ where: { listingId } })).toBe(0);
        expect(await sellerNotices()).toBe(before);
        expect(sendInquiryEmail).not.toHaveBeenCalled();
    });
});
