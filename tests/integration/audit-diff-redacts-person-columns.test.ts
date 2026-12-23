/**
 * A change diff does not copy a person's contact, name or address into the
 * hash chain (2026-12-22).
 *
 * A listing edit sends every field (`ExchangeRepository.updateListingFields`),
 * so a PRICE-ONLY edit used to put the seller's phone and display name into
 * the audit row's `after` snapshot, where erasure cannot reach it. The
 * columns come from the privacy registry, through `protectedFieldsOf`;
 * `changedFields` still names them, so the trail says what the write touched.
 */
import type { PrismaClient } from '@prisma/client';
import { randomUUID } from 'crypto';

import { DB_AVAILABLE } from './db-helper';
import { prismaTestClient } from '../helpers/db';
import { withTenantDb } from '@/lib/db-context';
import { ExchangeRepository } from '@/app-layer/repositories/exchange';
import { hashForLookup } from '@/lib/security/encryption';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const SFX = randomUUID().slice(0, 8);
const PHONE = `+359 88 ${SFX.slice(0, 3)} 4567`;
const NAME = `Иван Продавач ${SFX}`;

describeFn('a price-only listing edit puts no contact into the audit row', () => {
    let prisma: PrismaClient;
    let tenantId = '';
    let userId = '';

    beforeAll(async () => {
        prisma = prismaTestClient();
        await prisma.$connect();
        tenantId = (await prisma.tenant.create({ data: { name: `ADR ${SFX}`, slug: `adr-${SFX}` } })).id;
        const email = `adr-${SFX}@example.test`;
        userId = (await prisma.user.create({ data: { email, emailHash: hashForLookup(email) } })).id;
    });

    afterAll(async () => {
        try {
            await prisma.auditLog.deleteMany({ where: { tenantId } });
            await prisma.task.deleteMany({ where: { tenantId } });
            await prisma.exchangeListing.deleteMany({ where: { sellerTenantId: tenantId } });
            await prisma.tenant.deleteMany({ where: { id: tenantId } });
            await prisma.user.deleteMany({ where: { id: userId } });
        } catch { /* best effort */ }
        await prisma.$disconnect();
    });

    it('redacts the contact and display name, and still lists them as changed', async () => {
        const listing = await prisma.exchangeListing.create({
            data: {
                sellerTenantId: tenantId, sellerUserId: userId, side: 'SELL', commodity: 'wheat',
                quantityTonnes: '25', pricePerTonne: '300', regionCode: 'BG-21', regionName: 'Велико Търново',
                lat: 43.08, lon: 25.63, sellerContact: PHONE, sellerDisplayName: NAME,
            },
            select: { id: true },
        });

        // The edit as the editor sends it: every field, only the price new.
        await withTenantDb(tenantId, (tx) => ExchangeRepository.updateListingFields(tx, listing.id, {
            side: 'SELL', kind: 'CULTURE', commodity: 'wheat', quantityTonnes: 25, pricePerTonne: 320,
            priceCurrency: 'BGN', regionCode: 'BG-21', regionName: 'Велико Търново', lat: 43.08, lon: 25.63,
            description: null, sellerDisplayName: NAME, publishAsFarm: false, sellerContact: PHONE,
            expiresAt: null, status: 'ACTIVE',
        }));

        const rows = await prisma.auditLog.findMany({
            where: { tenantId, entity: 'ExchangeListing', entityId: listing.id },
            select: { detailsJson: true, diffJson: true },
        });
        expect(rows.length).toBeGreaterThan(0);
        const text = JSON.stringify(rows);
        expect(text).not.toContain(PHONE);
        expect(text).not.toContain(NAME);
        const d = rows.find((r) => (r.detailsJson as { changedFields?: string[] } | null)?.changedFields)!.detailsJson as {
            changedFields: string[]; after: Record<string, unknown>;
        };
        // The trail still says what the write touched, and shows the price.
        expect(d.changedFields).toEqual(expect.arrayContaining(['sellerContact', 'sellerDisplayName', 'pricePerTonne']));
        expect(d.after.sellerContact).toBe('[REDACTED]');
        expect(d.after.sellerDisplayName).toBe('[REDACTED]');
        expect(d.after.pricePerTonne).toBeDefined();
        expect(d.after.pricePerTonne).not.toBe('[REDACTED]');
    });
});
