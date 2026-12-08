/**
 * `resetDatabase` clears the exchange tables, and still spares the
 * scaffolding — #2930.
 *
 * ## The defect
 *
 * `tests/helpers/db.ts` holds a hand-maintained list of per-test content
 * tables. The exchange shipped after that list was written and nobody added
 * its three tables, so a reused base database accumulated them — measured
 * 2026-11-09: 31 `ExchangeListing`, 17 `ExchangeThread`, 14
 * `ExchangeMessage`.
 *
 * Harmless for a suite asserting on its OWN rows; not harmless for one
 * asserting on an AGGREGATE over a shared population. `market-prices-pull`
 * seeds three listings at 200/220/240, asserts a published median of 220, and
 * got 215.38, because `runMarketPricesPull` reads EVERY ACTIVE listing for the
 * commodity. 6 of 8 failed with nothing wrong in the code; 8 of 8 after
 * deleting the rows.
 *
 * ## Why this test exists at all
 *
 * `resetDatabase` had never been EXECUTED with an assertion about what it
 * clears. Its only protection was the `throw` inside its own loop, which fires
 * when a listed table no longer exists — the removal direction — and says
 * nothing about a table that was never added. The list has now been wrong both
 * ways, and only one way was detectable.
 *
 * Both halves are asserted, because the helper's value is the DISTINCTION: its
 * docblock is explicit that `Tenant`, `User` and the fixture scaffolding
 * survive a reset and that several suites depend on that, so "it clears the
 * exchange" and "it is not a blanket truncation" are two different claims and
 * a test for one is not a test for the other.
 *
 * Every presence assertion is paired with its own control: a count of zero
 * after a reset is also what an empty seed produces, and "the row survived" is
 * also what a reset that never ran produces.
 */
import * as dotenv from 'dotenv';
import path from 'node:path';

dotenv.config({ path: path.resolve(__dirname, '../../.env.test') });

import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';
import { DB_URL, DB_AVAILABLE } from './db-helper';
import { resetDatabase } from '../helpers/db';
import { hashForLookup } from '@/lib/security/encryption';

jest.setTimeout(60_000);

const describeFn = DB_AVAILABLE ? describe : describe.skip;

const TAG = randomUUID().slice(0, 8);
const TENANT = `reset-${TAG}`;
const USER = `reset-u-${TAG}`;

/**
 * ALWAYS-RUNNING execution status. A skipped suite is indistinguishable from a
 * passing one, and a run gets greener by running less.
 */
describe('resetDatabase coverage — execution status', () => {
    it('reports whether the DB-backed assertions actually ran', () => {
        if (!DB_AVAILABLE) {
            console.warn(
                '\n[reset-database-coverage] SKIPPED — no database reachable.\n'
                    + '  NOT verified: that resetDatabase clears ExchangeListing,\n'
                    + '  ExchangeThread and ExchangeMessage (#2930), nor that it still\n'
                    + '  spares the Tenant/User scaffolding its docblock promises.\n',
            );
        }
        expect(true).toBe(true);
    });
});

describeFn('resetDatabase clears the exchange tables (#2930)', () => {
    // A BARE client: no encryption or PII extension, because this suite is
    // about row COUNTS and an extension would only add failure modes between
    // the seed and the assertion.
    const bare = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });

    const seed = async () => {
        const listingId = `exl-${randomUUID()}`;
        const threadId = `ext-${randomUUID()}`;
        await bare.exchangeListing.create({
            data: {
                id: listingId,
                sellerTenantId: TENANT,
                sellerUserId: USER,
                side: 'SELL',
                commodity: 'wheat',
                quantityTonnes: 10,
                regionCode: 'BG-16',
                regionName: 'Plovdiv',
                lat: 42.1,
                lon: 24.7,
                pricePerTonne: 220,
            },
        });
        await bare.exchangeThread.create({
            data: {
                id: threadId,
                listingId,
                inquirerTenantId: TENANT,
                inquirerUserId: USER,
            },
        });
        await bare.exchangeMessage.create({
            data: {
                id: `exm-${randomUUID()}`,
                threadId,
                senderTenantId: TENANT,
                senderUserId: USER,
                body: 'seeded by reset-database-clears-the-exchange',
            },
        });
        // Two more rows, to tell the three states apart: `Location` is NOT
        // listed and IS cleared (it references `FileRecord`, which is), while
        // `TenantModuleSettings` is outside the FK closure entirely.
        await bare.location.create({
            data: { id: `loc-${randomUUID()}`, tenantId: TENANT, name: `cascaded ${TAG}` },
        });
        await bare.tenantModuleSettings.upsert({
            where: { tenantId: TENANT },
            create: { tenantId: TENANT },
            update: {},
        });
    };

    const counts = async () => ({
        listings: await bare.exchangeListing.count({ where: { sellerTenantId: TENANT } }),
        threads: await bare.exchangeThread.count({ where: { inquirerTenantId: TENANT } }),
        messages: await bare.exchangeMessage.count({ where: { senderTenantId: TENANT } }),
    });

    beforeAll(async () => {
        const email = `${USER}@example.test`;
        await bare.tenant.create({ data: { id: TENANT, name: 'reset', slug: TENANT } });
        await bare.user.create({
            data: { id: USER, email, emailHash: hashForLookup(email, 'email'), name: 'reset actor' },
        });
    });

    afterAll(async () => {
        await bare.tenantModuleSettings.deleteMany({ where: { tenantId: TENANT } });
        await bare.location.deleteMany({ where: { tenantId: TENANT } });
        await bare.exchangeListing.deleteMany({ where: { sellerTenantId: TENANT } });
        await bare.tenant.deleteMany({ where: { id: TENANT } });
        await bare.user.deleteMany({ where: { id: USER } });
        await bare.$disconnect();
    });

    it('clears all three, and the seed is asserted FIRST', async () => {
        await seed();
        // The control that makes the zeros below mean something: a reset over
        // an empty set produces the same numbers.
        expect(await counts()).toEqual({ listings: 1, threads: 1, messages: 1 });

        await resetDatabase(bare as never);

        expect(await counts()).toEqual({ listings: 0, threads: 0, messages: 0 });
    });

    it('is NOT a blanket truncation — and the list is NOT the set it clears', async () => {
        // Two facts, and the second one surprised me while writing this.
        //
        // `resetDatabase`'s own comment promises that "`Tenant`, `User` and
        // the rest of the fixture scaffolding survive a reset, and several
        // integration suites depend on that". That is one claim.
        //
        // The other is that `TRUNCATE … CASCADE` propagates TRANSITIVELY to
        // every referencing table, so the twelve listed names clear **54**.
        // Measured on the base DB: 293 FK constraints, and `Location`
        // references `FileRecord` — which is listed — so the whole land,
        // machine and log surface goes with it (Parcel, ParcelLease,
        // CostEntry, InventoryLot, YieldRecord, MachinePosition, LogEntry, …
        // 42 tables nobody listed).
        //
        // My first draft asserted that `Location` SURVIVES, on the reasoning
        // that it is not on the list. It is cleared, and the test failed for
        // the right reason. Pinned in both directions now, because a reader
        // reasoning from the list alone gets this backwards — and the
        // direction they get wrong is "leftovers persist in a table nobody
        // listed", which is the whole subject of #2930.
        await seed();
        await resetDatabase(bare as never);

        // Scaffolding: survives, as documented.
        expect(await bare.tenant.count({ where: { id: TENANT } })).toBe(1);
        expect(await bare.user.count({ where: { id: USER } })).toBe(1);

        // In the FK closure although it is not listed: cleared.
        expect(await bare.location.count({ where: { tenantId: TENANT } })).toBe(0);

        // Outside the closure: survives. 60 of the 110 tenant-scoped models
        // are in this position, which is the real population a completeness
        // check would have to range over (#2930).
        expect(
            await bare.tenantModuleSettings.count({ where: { tenantId: TENANT } }),
        ).toBe(1);
    });
});
