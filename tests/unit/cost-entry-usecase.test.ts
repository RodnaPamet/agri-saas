/* eslint-disable @typescript-eslint/no-explicit-any -- standard
 * test-mock pattern; per-line typing has poor cost/benefit ratio. */

/**
 * Unit tests for `src/app-layer/usecases/cost-entry.ts` (and, by
 * extension, `CostEntryRepository` — mocked only at the
 * `runInTenantContext`/`db` boundary, so the repository's real
 * `where`-building logic runs).
 *
 * The two invariants Prisma cannot express are the point of this file:
 *
 *   1. AT MOST ONE domain link. A row claiming two homes is rendered on
 *      two domain pages and summed twice by anything grouping per domain.
 *   2. AN INVOICE MUST HAVE LANDED. `FileRecord` is created PENDING
 *      before its bytes are confirmed, and the obvious precedent to copy
 *      (`attachLogEntryFile`) checks tenant ownership ONLY — so a cost
 *      entry could point at an upload that never completed, or at a file
 *      the maintenance sweep has since soft-deleted.
 *
 * Both are enforced in the usecase and asserted here rather than trusted
 * to a comment.
 */

const mockDb = {
    costEntry: {
        findFirst: jest.fn(),
        findMany: jest.fn(),
        count: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
    },
    fileRecord: { findFirst: jest.fn() },
    planting: { findFirst: jest.fn() },
    season: { findFirst: jest.fn() },
    location: { findFirst: jest.fn() },
    parcel: { findFirst: jest.fn(), findMany: jest.fn() },
    parcelLease: { findFirst: jest.fn() },
    item: { findFirst: jest.fn() },
    costEntryAllocationParcel: { deleteMany: jest.fn(), createMany: jest.fn() },
} as any;

jest.mock('@/lib/db-context', () => ({
    runInTenantContext: jest.fn(async (_ctx: any, fn: (db: any) => any) => fn(mockDb)),
}));

// The ceiling and the clean-up are executed against Postgres in
// `tests/integration/tenant-storage-quota.test.ts`; this suite's database is a
// double that cannot answer either.
jest.mock('@/lib/upload/storage-quota', () => ({
    assertTenantStorageRoom: jest.fn(),
    recordingStoredObjects: (_t: string, _k: string[], run: () => unknown) => run(),
}));

jest.mock('@/app-layer/events/audit', () => ({ logEvent: jest.fn() }));

// The storage pipeline, stubbed at its seams. The point of these tests is
// the ORDER and the GATES around the write — not the provider itself.
const mockWrite = jest.fn(async () => ({ sha256: 'abc123', sizeBytes: 42 }));
jest.mock('@/lib/storage', () => ({
    getStorageProvider: () => ({ name: 'local', write: mockWrite, delete: jest.fn() }),
    buildTenantObjectKey: (t: string, domain: string, name: string) => `tenants/${t}/${domain}/${name}`,
    isAllowedMime: (m: string) => m === 'application/pdf',
    isAllowedSize: (n: number) => n < 10_000_000,
    FILE_MAX_SIZE_BYTES: 10_000_000,
}));
jest.mock('@/lib/storage/av-scan', () => ({
    scanUploadedBuffer: async () => 'CLEAN',
    // Both seams: this factory does NOT spread `requireActual`, so an
    // unmocked `scanUploadedBufferDetailed` would be undefined and throw if
    // anything on this path ever read it. See
    // `av-scan-mocks-cover-both-seams`.
    scanUploadedBufferDetailed: async () => ({ status: 'CLEAN' }),
}));
jest.mock('@/lib/storage/mime-sniff', () => ({
    reconcileMimeType: (declared: string) => ({ resolved: declared, detected: declared, corrected: false }),
}));
jest.mock('@/app-layer/repositories/FileRepository', () => ({
    FileRepository: {
        createPending: jest.fn(async () => ({ id: 'file-new' })),
        markStored: jest.fn(),
    },
}));

import { Prisma } from '@prisma/client';
import {
    listCostEntries,
    createCostEntry,
    updateCostEntry,
    deleteCostEntry,
    assertSingleDomainLink,
    assertAllocationBasis,
    listCostEntriesForDomain,
    uploadCostInvoice,
    detachCostInvoice,
} from '@/app-layer/usecases/cost-entry';
import { logEvent } from '@/app-layer/events/audit';
import { makeRequestContext } from '../helpers/make-context';

import { minimalPdf } from '../helpers/minimal-pdf';

const ctx = makeRequestContext('ADMIN', { tenantSlug: 'acme', tenantId: 'tenant-1' });
const readerCtx = makeRequestContext('READER', { tenantSlug: 'acme', tenantId: 'tenant-1' });

/** A persisted row as the repository's include-shape returns it. */
function row(over: Record<string, unknown> = {}) {
    return {
        id: 'ce-1',
        category: 'FUEL',
        amount: 340,
        currency: 'BGN',
        incurredOn: new Date('2026-08-01T00:00:00Z'),
        supplier: 'Petrol AD',
        invoiceFileId: null,
        plantingId: null,
        seasonId: null,
        locationId: null,
        parcelId: null,
        leaseId: null,
        itemId: null,
        // Both always present on a repository read — `COST_INCLUDE` and
        // `COST_LIST_SELECT` carry them, and the update path reads the
        // stored subset to work out what the resulting row would be.
        allocationBasis: 'TARGET',
        allocationParcels: [] as { parcelId: string }[],
        createdByUserId: 'u-1',
        createdAt: new Date('2026-08-01T00:00:00Z'),
        updatedAt: new Date('2026-08-01T00:00:00Z'),
        planting: null,
        season: null,
        location: null,
        parcel: null,
        item: null,
        invoiceFile: null,
        ...over,
    };
}

function baseInput(over: Record<string, unknown> = {}) {
    return {
        category: 'FUEL' as const,
        amount: 340,
        // LOWERCASE deliberately, so the uppercasing assertion below still has
        // something to prove. It was 'bgn' until #2398 made costs euro-only;
        // `row()` KEEPS its BGN, which is what makes every update test below an
        // exercise of "a legacy row edited without touching its currency".
        currency: 'eur',
        incurredOn: '2026-08-01',
        supplier: 'Petrol AD',
        description: null,
        ...over,
    };
}

beforeEach(() => {
    jest.clearAllMocks();
    mockDb.costEntry.create.mockResolvedValue(row());
    mockDb.costEntry.update.mockResolvedValue(row());
    mockDb.costEntry.findFirst.mockResolvedValue(row());
    mockDb.costEntry.findMany.mockResolvedValue([row()]);
    mockDb.costEntry.count.mockResolvedValue(1);
    mockDb.planting.findFirst.mockResolvedValue({ id: 'p-1' });
    mockDb.season.findFirst.mockResolvedValue({ id: 's-1' });
    mockDb.location.findFirst.mockResolvedValue({ id: 'loc-1' });
    mockDb.parcel.findFirst.mockResolvedValue({ id: 'par-1' });
    mockDb.parcel.findMany.mockResolvedValue([]);
    mockDb.parcelLease.findFirst.mockResolvedValue({ id: 'lease-1' });
    mockDb.item.findFirst.mockResolvedValue({ id: 'item-1' });
    mockDb.fileRecord.findFirst.mockResolvedValue({
        id: 'file-1',
        status: 'STORED',
        deletedAt: null,
    });
});

describe('createCostEntry — the happy paths', () => {
    it('creates without an invoice, uppercases currency, and audits', async () => {
        await createCostEntry(ctx, baseInput());

        const data = mockDb.costEntry.create.mock.calls[0][0].data;
        expect(data.currency).toBe('EUR');
        expect(data.tenantId).toBe('tenant-1');
        expect(data.invoiceFileId).toBeNull();
        // No invoice ⇒ the file gate is never consulted.
        expect(mockDb.fileRecord.findFirst).not.toHaveBeenCalled();
        expect(logEvent).toHaveBeenCalledTimes(1);
    });

    it('creates WITH an invoice once the file is STORED', async () => {
        await createCostEntry(ctx, baseInput({ invoiceFileId: 'file-1' }));

        expect(mockDb.fileRecord.findFirst).toHaveBeenCalledTimes(1);
        // The gate is tenant-scoped: a file id from another tenant must not
        // resolve, so the tenant filter belongs in the WHERE, not a
        // post-hoc comparison.
        expect(mockDb.fileRecord.findFirst.mock.calls[0][0].where).toMatchObject({
            id: 'file-1',
            tenantId: 'tenant-1',
        });
        expect(mockDb.costEntry.create.mock.calls[0][0].data.invoiceFileId).toBe('file-1');
    });

    it('sanitises supplier AND description before persisting', async () => {
        await createCostEntry(
            ctx,
            baseInput({
                // MIXED CASE deliberately. An earlier version of this test
                // asserted `not.toMatch(/<script>/)`, which CodeQL flagged
                // as js/bad-tag-filter: that pattern does not match
                // `<SCRIPT>`, so the assertion would have passed vacuously
                // against the very payload most likely to slip a filter.
                supplier: '<ScRiPt>alert(1)</ScRiPt>Petrol AD',
                description: '<IMG SRC=x ONERROR=alert(1)>diesel',
            }),
        );

        const data = mockDb.costEntry.create.mock.calls[0][0].data;
        // Assert what sanitizePlainText actually guarantees — NO markup
        // survives — rather than hunting for one tag name. A tag-specific
        // assertion is only ever as good as the list of tags someone
        // thought to write down.
        expect(data.supplier).not.toMatch(/[<>]/);
        expect(data.description).not.toMatch(/[<>]/);
        expect(data.description).not.toMatch(/onerror/i);
        // `supplier` is NOT encrypted (it must stay filterable), which is
        // exactly why it still needs sanitising — encryption and
        // sanitisation answer different questions.
        expect(data.supplier).toContain('Petrol AD');
    });
});

describe('createCostEntry — the invoice gate', () => {
    it('REJECTS a FileRecord still PENDING', async () => {
        // The upload may never have completed. A cost entry pointing at it
        // would claim an invoice that does not exist.
        mockDb.fileRecord.findFirst.mockResolvedValue({
            id: 'file-1',
            status: 'PENDING',
            deletedAt: null,
        });

        await expect(
            createCostEntry(ctx, baseInput({ invoiceFileId: 'file-1' })),
        ).rejects.toThrow(/has not completed/);
        expect(mockDb.costEntry.create).not.toHaveBeenCalled();
    });

    it('REJECTS a soft-deleted FileRecord', async () => {
        mockDb.fileRecord.findFirst.mockResolvedValue({
            id: 'file-1',
            status: 'STORED',
            deletedAt: new Date(),
        });

        await expect(
            createCostEntry(ctx, baseInput({ invoiceFileId: 'file-1' })),
        ).rejects.toThrow(/has been deleted/);
        expect(mockDb.costEntry.create).not.toHaveBeenCalled();
    });

    it('REJECTS a file from another tenant', async () => {
        mockDb.fileRecord.findFirst.mockResolvedValue(null);

        await expect(
            createCostEntry(ctx, baseInput({ invoiceFileId: 'file-1' })),
        ).rejects.toThrow(/different tenant/);
    });
});

describe('createCostEntry — one domain link only', () => {
    it('accepts exactly one link', async () => {
        await createCostEntry(ctx, baseInput({ plantingId: 'p-1' }));
        expect(mockDb.costEntry.create.mock.calls[0][0].data.plantingId).toBe('p-1');
    });

    it('accepts an ITEM link — the product a cost bought', async () => {
        // The sixth link, added because the inventory surface had no
        // honest one: a cost's nearest column was `locationId`, which is
        // where a lot SITS rather than what was purchased.
        await createCostEntry(ctx, baseInput({ category: 'FERTILIZER', itemId: 'item-1' }));
        expect(mockDb.costEntry.create.mock.calls[0][0].data.itemId).toBe('item-1');
        expect(mockDb.item.findFirst).toHaveBeenCalledTimes(1);
    });

    it('REJECTS an item link ALONGSIDE another link', async () => {
        // itemId joins the same one-link-only rule as the other five.
        await expect(
            createCostEntry(ctx, baseInput({ itemId: 'item-1', plantingId: 'p-1' })),
        ).rejects.toThrow(/at most one/);
    });

    it('REJECTS an item from another tenant', async () => {
        mockDb.item.findFirst.mockResolvedValue(null);
        await expect(
            createCostEntry(ctx, baseInput({ itemId: 'item-1' })),
        ).rejects.toThrow(/different tenant/);
    });

    it('REJECTS two links, naming both', async () => {
        await expect(
            createCostEntry(ctx, baseInput({ plantingId: 'p-1', seasonId: 's-1' })),
        ).rejects.toThrow(/plantingId, seasonId/);
        expect(mockDb.costEntry.create).not.toHaveBeenCalled();
    });

    it('REJECTS a lease link on a non-RENT entry', async () => {
        // A diesel invoice filed against a lease would appear on the rent
        // surface, where it reads as rent.
        await expect(
            createCostEntry(ctx, baseInput({ category: 'FUEL', leaseId: 'lease-1' })),
        ).rejects.toThrow(/only be set on a RENT/);
    });

    it('amountPerDca ROUND-TRIPS — stored and returned', async () => {
        // #1511 added the column and the migration and stopped there, so
        // `amountPerDca` existed in the database with no way to write or read
        // it — which made that PR's claim to deliver "the per-decare rate as
        // entered" false. Caught by checking the SERVED spec after it deployed:
        // CREDIT and DEPRECIATION were there, `amountPerDca` was not.
        //
        // Asserted as TWO halves, because they are two separate failures and
        // the shared `create` mock resolves to a FIXED row — so a single
        // end-to-end assertion would fail for the fixture rather than the code,
        // which is how it failed on the first attempt.
        //
        // Half one: the value reaches the write.
        await createCostEntry(ctx, baseInput({ amountPerDca: 1.6683 }));
        expect(mockDb.costEntry.create.mock.calls.at(-1)?.[0]?.data).toMatchObject({
            amountPerDca: 1.6683,
        });

        // Half two: `toDto` carries it back out when the row has it. The DTO
        // schema naming a field `toDto` never populates is a silent failure —
        // the declaration and the mapping are edited in different files.
        mockDb.costEntry.create.mockResolvedValueOnce({ ...row(), amountPerDca: 1.6683 });
        const dto = await createCostEntry(ctx, baseInput({ amountPerDca: 1.6683 }));
        expect(dto).toMatchObject({ amountPerDca: 1.6683 });
    });

    it('a TOTAL-only entry returns null, not zero', async () => {
        // The distinction the column exists for. Zero is a rate the farmer
        // typed; null says they typed a total instead, and a defaults read has
        // to tell them apart. `?? 0` here would make every historical row look
        // like a rate entry of zero.
        const dto = await createCostEntry(ctx, baseInput());

        expect(dto).toMatchObject({
            amountPerDca: null,
            payrollHeadcount: null,
            payrollAnnualPerPerson: null,
        });
    });

    it('REJECTS half a payroll breakdown', async () => {
        // A form showing "3 people × ?" is worse than showing the total alone,
        // so a half-filled pair is a client bug rather than a partial answer to
        // keep. `params.missing` names the absent field so the client can focus
        // the right input rather than clearing both.
        await expect(
            createCostEntry(ctx, baseInput({ category: 'PAYROLL', payrollHeadcount: 3 })),
        ).rejects.toMatchObject({ code: 'PAYROLL_BREAKDOWN_INCOMPLETE' });
        await expect(
            createCostEntry(
                ctx,
                baseInput({ category: 'PAYROLL', payrollAnnualPerPerson: 12000 }),
            ),
        ).rejects.toMatchObject({ code: 'PAYROLL_BREAKDOWN_INCOMPLETE' });
        expect(mockDb.costEntry.create).not.toHaveBeenCalled();
    });

    it('REJECTS a payroll breakdown on a non-PAYROLL entry', async () => {
        // Same reasoning as the lease link above: a headcount on a fuel invoice
        // would render a salary breakdown on a cost that has none.
        await expect(
            createCostEntry(
                ctx,
                baseInput({ category: 'FUEL', payrollHeadcount: 3, payrollAnnualPerPerson: 1 }),
            ),
        ).rejects.toMatchObject({ code: 'PAYROLL_BREAKDOWN_NOT_APPLICABLE' });
    });

    it('ACCEPTS a payroll total that does not equal headcount × per-person', async () => {
        // The deliberate absence, asserted so it cannot be "fixed" silently.
        // 3 × 12 000 = 36 000; this entry says 35 500, which is what a farm
        // whose third hire started in May will actually enter. Refusing it
        // would block a true figure to protect an arithmetic identity the owner
        // never asked for.
        await createCostEntry(
            ctx,
            baseInput({
                category: 'PAYROLL',
                amount: 35500,
                payrollHeadcount: 3,
                payrollAnnualPerPerson: 12000,
            }),
        );

        expect(mockDb.costEntry.create).toHaveBeenCalled();
    });

    it('persists the breakdown as given, and null when absent', async () => {
        // The point of the columns: `amount` alone carries no trace of the
        // headcount behind it, so a "last values" default could never recall
        // the breakdown. Asserting the WRITE rather than the parse, because a
        // field validated and then dropped on the way to Prisma is the failure
        // this would otherwise miss.
        await createCostEntry(
            ctx,
            baseInput({ category: 'PAYROLL', payrollHeadcount: 4, payrollAnnualPerPerson: 9000 }),
        );
        const withPair = mockDb.costEntry.create.mock.calls.at(-1)?.[0]?.data;
        expect(withPair).toMatchObject({ payrollHeadcount: 4, payrollAnnualPerPerson: 9000 });

        await createCostEntry(ctx, baseInput({ category: 'PAYROLL' }));
        const without = mockDb.costEntry.create.mock.calls.at(-1)?.[0]?.data;
        expect(without).toMatchObject({ payrollHeadcount: null, payrollAnnualPerPerson: null });
    });

    it('accepts a lease link on a RENT entry', async () => {
        await createCostEntry(ctx, baseInput({ category: 'RENT', leaseId: 'lease-1' }));
        expect(mockDb.costEntry.create.mock.calls[0][0].data.leaseId).toBe('lease-1');
    });

    it('is exported as a pure function, so the rule is testable without a DB', () => {
        expect(() => assertSingleDomainLink({ plantingId: 'p-1' })).not.toThrow();
        expect(() => assertSingleDomainLink({ plantingId: 'p-1', parcelId: 'x' })).toThrow();
        // A season and a product name no place, and that lets them stand beside a
        // BASIS that chose the land. It does not make them a second link.
        expect(() => assertSingleDomainLink({ plantingId: 'p-1', seasonId: 's-1' })).toThrow();
        expect(() => assertSingleDomainLink({ parcelId: 'x', itemId: 'i-1' })).toThrow();
        expect(() => assertSingleDomainLink({})).not.toThrow();
    });
});

describe('the currency a cost may be saved in — #2398', () => {
    // `row()` is stored as BGN, which is the production shape: 14 rows on the
    // owner's farm, 10 'EUR', 3 'EURO', 1 'BGN'. So the legacy cases below
    // range over a real state rather than an invented one.

    it('CREATE refuses lev, rather than relabelling it as euro', async () => {
        // The trap this closes: lev is CONVERTIBLE at the peg, so the rollup
        // totals it happily. Accepting it on the write path and then pinning
        // the form to EUR is what turns 1.00 BGN into 1.00 EUR — a 1.95583x
        // overstatement of a farmer's cost.
        await expect(createCostEntry(ctx, baseInput({ currency: 'BGN' }))).rejects.toThrow(
            /recorded in euro/,
        );
        expect(mockDb.costEntry.create).not.toHaveBeenCalled();
    });

    it('CREATE refuses a genuinely foreign currency too', async () => {
        for (const code of ['USD', 'GBP', 'RON', 'PLN']) {
            await expect(createCostEntry(ctx, baseInput({ currency: code }))).rejects.toThrow(
                /recorded in euro/,
            );
        }
        expect(mockDb.costEntry.create).not.toHaveBeenCalled();
    });

    it('CREATE accepts every euro spelling the free-text field produced', async () => {
        // Not just the literal 'EUR'. Three production rows are stored as
        // 'EURO', and a client echoing one back must not be refused.
        for (const code of ['EUR', 'eur', ' EUR ', 'EURO', 'EUROS', '€', 'E']) {
            mockDb.costEntry.create.mockClear();
            await createCostEntry(ctx, baseInput({ currency: code }));
            expect({ code, stored: mockDb.costEntry.create.mock.calls[0][0].data.currency })
                .toEqual({ code, stored: code.trim().toUpperCase() });
        }
    });

    it('UPDATE of a legacy row that OMITS currency succeeds, and writes none', async () => {
        // This is how the owner's ruling is actually honoured: the form renders
        // the field read-only and sends nothing, so editing a BGN row's
        // description leaves its currency alone. Asserting the absence of the
        // key matters — a default creeping into the patch builder would relabel
        // the row with nothing in the diff to show it.
        await updateCostEntry(ctx, 'ce-1', { description: 'fixed a typo' });
        const data = mockDb.costEntry.update.mock.calls[0][0].data;
        expect(Object.prototype.hasOwnProperty.call(data, 'currency')).toBe(false);
    });

    it('UPDATE refuses to change a legacy row\'s currency — INCLUDING to euro', async () => {
        // Refusing the change TO euro is the point, not an oversight. Rewriting
        // 'BGN' to 'EUR' without touching the amount IS the silent
        // overstatement the owner declined when choosing lock over convert.
        await expect(
            updateCostEntry(ctx, 'ce-1', { currency: 'EUR' }),
        ).rejects.toThrow(/cannot be changed/);
        expect(mockDb.costEntry.update).not.toHaveBeenCalled();
    });

    it('UPDATE allows a legacy row to restate its OWN currency unchanged', async () => {
        // A client that echoes the field back verbatim is not making a change,
        // and refusing it would make the row unsavable rather than its currency
        // unchangeable.
        await updateCostEntry(ctx, 'ce-1', { currency: 'bgn' });
        expect(mockDb.costEntry.update).toHaveBeenCalledTimes(1);
    });

    it('UPDATE of a EURO-spelled row still accepts euro', async () => {
        // The three 'EURO' rows are euro, not legacy. Treating them as locked
        // would disable a correct, editable field for no reason — which is what
        // a literal `currency !== 'EUR'` check would have done to three of the
        // four rows it caught.
        mockDb.costEntry.findFirst.mockResolvedValue(row({ currency: 'EURO' }));
        await updateCostEntry(ctx, 'ce-1', { currency: 'EUR' });
        expect(mockDb.costEntry.update).toHaveBeenCalledTimes(1);
    });

});

describe('updateCostEntry — the rate follows a corrected total (agrent-ios #921)', () => {
    const written = () => mockDb.costEntry.update.mock.calls[0][0].data;
    const correct = async (stored: { amount: string; amountPerDca: string | null }, patch: object) => {
        mockDb.costEntry.update.mockClear();
        mockDb.costEntry.findFirst.mockResolvedValue(
            row({
                currency: 'EUR',
                amount: new Prisma.Decimal(stored.amount),
                amountPerDca: stored.amountPerDca === null ? null : new Prisma.Decimal(stored.amountPerDca),
            }),
        );
        await updateCostEntry(ctx, 'ce-1', patch);
    };

    it('moves in proportion, for the land did not change', async () => {
        // 740 dca at 1.6683 is 1234.54.
        await correct({ amount: '1234.54', amountPerDca: '1.6683' }, { amount: 2469.08 });
        expect(String(written().amountPerDca)).toBe('3.3366');
    });

    it.each([
        ['the total is the same', { amount: '100', amountPerDca: '2' }, { amount: 100 }],
        ['the total is not mentioned', { amount: '100', amountPerDca: '2' }, { description: 'бележка' }],
        ['the farmer typed a total and no rate', { amount: '100', amountPerDca: null }, { amount: 150 }],
        ['the old total was nothing', { amount: '0', amountPerDca: '2' }, { amount: 150 }],
    ])('is left alone when %s', async (_name, stored, patch) => {
        await correct(stored, patch);
        expect(written()).not.toHaveProperty('amountPerDca');
    });
});

describe('updateCostEntry — validates the RESULTING row', () => {
    // The payroll rows of August 2026 could carry a planting AND a season, and
    // were copied here as they were. Leaving the links out of a patch makes such
    // a row impossible to save, so the cost form always sends all of them.
    it('REJECTS a patch that leaves two old links standing, and takes one that names a single link', async () => {
        mockDb.costEntry.findFirst.mockResolvedValue(row({ plantingId: 'p-1', seasonId: 's-1' }));
        await expect(updateCostEntry(ctx, 'ce-1', { amount: 5 })).rejects.toThrow(/at most one/);
        await expect(
            updateCostEntry(ctx, 'ce-1', { amount: 5, plantingId: 'p-1', seasonId: null }),
        ).resolves.toBeDefined();
    });

    it('REJECTS a patch that adds a second link to an existing one', async () => {
        // Checking the patch alone would miss this: the patch sets ONE
        // link, but the row already had another.
        mockDb.costEntry.findFirst.mockResolvedValue(row({ plantingId: 'p-1' }));

        await expect(updateCostEntry(ctx, 'ce-1', { seasonId: 's-1' })).rejects.toThrow(
            /at most one/,
        );
        expect(mockDb.costEntry.update).not.toHaveBeenCalled();
    });

    it('ACCEPTS swapping one link for another in a single patch', async () => {
        mockDb.costEntry.findFirst.mockResolvedValue(row({ plantingId: 'p-1' }));

        await updateCostEntry(ctx, 'ce-1', { plantingId: null, seasonId: 's-1' });

        expect(mockDb.costEntry.update).toHaveBeenCalledTimes(1);
        const data = mockDb.costEntry.update.mock.calls[0][0].data;
        expect(data.plantingId).toBeNull();
        expect(data.seasonId).toBe('s-1');
    });

    it('404s on a missing row and audits nothing', async () => {
        mockDb.costEntry.findFirst.mockResolvedValue(null);
        await expect(updateCostEntry(ctx, 'nope', { amount: 5 })).rejects.toThrow(/not found/);
        expect(logEvent).not.toHaveBeenCalled();
    });
});

describe('listCostEntries', () => {
    it('filters by tenant and excludes soft-deleted rows', async () => {
        await listCostEntries(ctx);
        const where = mockDb.costEntry.findMany.mock.calls[0][0].where;
        expect(where.tenantId).toBe('tenant-1');
        expect(where.deletedAt).toBeNull();
    });

    it('applies the category facet as an IN, not an equality', async () => {
        // The facet is multi-select; an equality against a comma-joined
        // string is the failure mode this shape avoids.
        await listCostEntries(ctx, { categories: ['PAYROLL', 'RENT'] as any });
        expect(mockDb.costEntry.findMany.mock.calls[0][0].where.category).toEqual({
            in: ['PAYROLL', 'RENT'],
        });
    });

    it('never broadcasts the encrypted description on the list', async () => {
        await listCostEntries(ctx);
        const select = mockDb.costEntry.findMany.mock.calls[0][0].select;
        expect(select.description).toBeUndefined();
        expect(select.supplier).toBe(true);
    });

    it('is bounded and orders deterministically', async () => {
        await listCostEntries(ctx);
        const args = mockDb.costEntry.findMany.mock.calls[0][0];
        expect(typeof args.take).toBe('number');
        // `incurredOn` is a DATE — without the id tiebreak a day with
        // several entries has no total order, and a capped read returns a
        // different subset each refresh.
        expect(args.orderBy).toEqual([{ incurredOn: 'desc' }, { id: 'desc' }]);
    });

    it('skips the count query unless the page came back FULL', async () => {
        await listCostEntries(ctx);
        expect(mockDb.costEntry.count).not.toHaveBeenCalled();
    });

    it('a READER can list', async () => {
        await expect(listCostEntries(readerCtx)).resolves.toBeDefined();
    });
});

describe('deleteCostEntry', () => {
    it('soft-deletes and audits, never a hard delete', async () => {
        await deleteCostEntry(ctx, 'ce-1');
        expect(mockDb.costEntry.update).toHaveBeenCalledTimes(1);
        expect(mockDb.costEntry.update.mock.calls[0][0].data.deletedAt).toBeInstanceOf(Date);
        expect(logEvent).toHaveBeenCalledTimes(1);
    });
});

describe('listCostEntriesForDomain — the fan-out seam', () => {
    it('asks ONE query for a whole set of ids, not one per id', async () => {
        // D1 bans a read inside a loop. A lease list of 200 asking per row
        // would issue 200 queries; this is the same answer at one round
        // trip, grouped in memory.
        mockDb.costEntry.findMany.mockResolvedValue([
            row({ id: 'a', leaseId: 'lease-1', category: 'RENT' }),
            row({ id: 'b', leaseId: 'lease-1', category: 'RENT' }),
            row({ id: 'c', leaseId: 'lease-2', category: 'RENT' }),
        ]);

        const map = await listCostEntriesForDomain(ctx, 'leaseId', ['lease-1', 'lease-2', 'lease-3']);

        expect(mockDb.costEntry.findMany).toHaveBeenCalledTimes(1);
        expect(mockDb.costEntry.findMany.mock.calls[0][0].where.leaseId).toEqual({
            in: ['lease-1', 'lease-2', 'lease-3'],
        });
        expect(map.get('lease-1')).toHaveLength(2);
        expect(map.get('lease-2')).toHaveLength(1);
        // An id with no entries is ABSENT, not an empty array — a caller
        // writing `map.get(id) ?? []` is correct either way.
        expect(map.has('lease-3')).toBe(false);
    });

    it('is bounded and tenant-scoped', async () => {
        await listCostEntriesForDomain(ctx, 'plantingId', ['p-1']);
        const args = mockDb.costEntry.findMany.mock.calls[0][0];
        expect(typeof args.take).toBe('number');
        expect(args.where.tenantId).toBe('tenant-1');
        expect(args.where.deletedAt).toBeNull();
    });

    it('issues NO query for an empty id set', async () => {
        const map = await listCostEntriesForDomain(ctx, 'parcelId', []);
        expect(map.size).toBe(0);
        expect(mockDb.costEntry.findMany).not.toHaveBeenCalled();
    });

    it('never broadcasts the encrypted description to a domain page', async () => {
        mockDb.costEntry.findMany.mockResolvedValue([row({ id: 'a', leaseId: 'lease-1' })]);
        const map = await listCostEntriesForDomain(ctx, 'leaseId', ['lease-1']);
        // The projection carries a boolean, not the file or the narrative.
        expect(map.get('lease-1')![0]).not.toHaveProperty('description');
        expect(map.get('lease-1')![0]).toHaveProperty('hasInvoice');
    });

    it('a READER can read the fan-out', async () => {
        await expect(listCostEntriesForDomain(readerCtx, 'seasonId', ['s-1'])).resolves.toBeDefined();
    });
});

describe('uploadCostInvoice', () => {
    const { FileRepository } = jest.requireMock('@/app-layer/repositories/FileRepository');
    // A REAL minimal PDF, as of #2035. This was `new Uint8Array([1, 2, 3])`
    // with `type: 'application/pdf'` — the type asserted and the bytes
    // arbitrary, which the image strip ignored (non-images pass through
    // undecoded) and the PDF strip refuses, because it will not store a file
    // whose metadata it could not remove.
    const pdf = () =>
        new File([new Uint8Array(minimalPdf())], 'invoice.pdf', { type: 'application/pdf' });

    it('writes bytes, then marks the record STORED, then points the entry at it', async () => {
        await uploadCostInvoice(ctx, 'ce-1', pdf());

        // ORDER is the property: a record left PENDING is a trap, because
        // nothing else in the codebase advances that state.
        expect(mockWrite).toHaveBeenCalledTimes(1);
        expect(FileRepository.createPending).toHaveBeenCalledTimes(1);
        expect(FileRepository.markStored).toHaveBeenCalledTimes(1);
        expect(mockDb.costEntry.update.mock.calls[0][0].data.invoiceFileId).toBe('file-new');
        expect(logEvent).toHaveBeenCalledTimes(1);
    });

    it('files the object under its OWN storage domain', async () => {
        await uploadCostInvoice(ctx, 'ce-1', pdf());
        // Not `general`: an operator should be able to find every invoice
        // by key prefix, and a future retention rule should be able to
        // treat commercial paperwork differently from a field photo.
        expect(FileRepository.createPending.mock.calls[0][2].domain).toBe('cost-invoice');
        expect(FileRepository.createPending.mock.calls[0][2].pathKey).toContain('cost-invoice');
    });

    it('REJECTS a disallowed MIME type before writing anything', async () => {
        const exe = new File([new Uint8Array([1])], 'x.exe', { type: 'application/x-msdownload' });
        // The code is on `.code` now (it used to be put on `.message`,
        // which is the inversion this suite documented and worked around).
        await expect(uploadCostInvoice(ctx, 'ce-1', exe)).rejects.toMatchObject({ code: 'FILE_TYPE_NOT_ALLOWED' });
        expect(mockWrite).not.toHaveBeenCalled();
    });

    it('404s on a missing entry BEFORE any bytes are written', async () => {
        mockDb.costEntry.findFirst.mockResolvedValue(null);
        await expect(uploadCostInvoice(ctx, 'nope', pdf())).rejects.toThrow(/not found/);
        expect(mockWrite).not.toHaveBeenCalled();
        expect(mockDb.costEntry.update).not.toHaveBeenCalled();
        expect(logEvent).not.toHaveBeenCalled();
    });
});

describe('detachCostInvoice', () => {
    it('clears the pointer and KEEPS the FileRecord', async () => {
        await detachCostInvoice(ctx, 'ce-1');
        expect(mockDb.costEntry.update.mock.calls[0][0].data.invoiceFileId).toBeNull();
        // A cost entry's document may be referenced by an export or an
        // audit pack. Deleting the bytes to fix an attachment typo would
        // destroy evidence.
        expect(logEvent).toHaveBeenCalledTimes(1);
    });
});

// ═══════════════════════════════════════════════════════════════════════
//  Allocation basis — WHICH land a cost spreads across
// ═══════════════════════════════════════════════════════════════════════

describe('assertAllocationBasis — the rules Prisma cannot express', () => {
    it('accepts the default, with nothing else set', () => {
        expect(() => assertAllocationBasis({})).not.toThrow();
        expect(() => assertAllocationBasis({ allocationBasis: 'TARGET' })).not.toThrow();
    });

    it('refuses a spatial link alongside a basis that already chose the land', () => {
        // Stored, this row would say "charge it to that parcel" on the
        // costs page and spread it farm-wide on the calculator, with
        // nothing on either screen saying which one won.
        for (const link of ['plantingId', 'parcelId', 'locationId'] as const) {
            expect(() =>
                assertAllocationBasis({ allocationBasis: 'HOLDING', [link]: 'x-1' }),
            ).toThrow(/cannot also link to/);
        }
    });

    it('leaves a season, an item or a lease link alone — none names a place', () => {
        // A season is a TIME scope, and the calculator's season filter
        // reads it: forbidding it would make every spread cost invisible
        // to a season-scoped run. An item is what was bought, not where
        // it went.
        for (const link of ['seasonId', 'itemId', 'leaseId'] as const) {
            expect(() =>
                assertAllocationBasis({ allocationBasis: 'HOLDING', [link]: 'x-1' }),
            ).not.toThrow();
        }
    });

    it('refuses a PARCEL_SUBSET of fewer than two distinct parcels', () => {
        expect(() => assertAllocationBasis({ allocationBasis: 'PARCEL_SUBSET' })).toThrow(
            /at least two distinct parcels/,
        );
        expect(() =>
            assertAllocationBasis({ allocationBasis: 'PARCEL_SUBSET', allocationParcelIds: ['a'] }),
        ).toThrow(/at least two distinct parcels/);
        // A duplicate is not a second parcel — it would also double that
        // parcel's weight if it reached the allocator.
        expect(() =>
            assertAllocationBasis({
                allocationBasis: 'PARCEL_SUBSET',
                allocationParcelIds: ['a', 'a'],
            }),
        ).toThrow(/at least two distinct parcels/);
        expect(() =>
            assertAllocationBasis({
                allocationBasis: 'PARCEL_SUBSET',
                allocationParcelIds: ['a', 'b'],
            }),
        ).not.toThrow();
    });

    it('refuses chosen parcels on any other basis', () => {
        // Rows left behind by a basis change are invisible on every
        // screen and instantly load-bearing again on the way back.
        for (const basis of ['TARGET', 'HOLDING'] as const) {
            expect(() =>
                assertAllocationBasis({ allocationBasis: basis, allocationParcelIds: ['a', 'b'] }),
            ).toThrow(/only be set on a PARCEL_SUBSET/);
        }
    });
});

describe('createCostEntry — allocation basis', () => {
    it('defaults to TARGET so an unchanged form writes what it always did', async () => {
        await createCostEntry(ctx, baseInput() as any);
        expect(mockDb.costEntry.create.mock.calls[0][0].data.allocationBasis).toBe('TARGET');
        expect(mockDb.costEntryAllocationParcel.createMany).not.toHaveBeenCalled();
    });

    it('writes the chosen parcels in ONE insert, inside the entry\'s own transaction', async () => {
        mockDb.parcel.findMany.mockResolvedValue([{ id: 'par-1' }, { id: 'par-2' }]);
        await createCostEntry(
            ctx,
            baseInput({
                category: 'PAYROLL',
                allocationBasis: 'PARCEL_SUBSET',
                allocationParcelIds: ['par-1', 'par-2'],
            }) as any,
        );

        expect(mockDb.costEntry.create.mock.calls[0][0].data.allocationBasis).toBe('PARCEL_SUBSET');
        // A `create` per parcel is what D1 bans — 200 chosen parcels would
        // be 200 round trips before the entry is usable.
        expect(mockDb.costEntryAllocationParcel.createMany).toHaveBeenCalledTimes(1);
        expect(mockDb.costEntryAllocationParcel.createMany.mock.calls[0][0].data).toEqual([
            { tenantId: 'tenant-1', costEntryId: 'ce-1', parcelId: 'par-1' },
            { tenantId: 'tenant-1', costEntryId: 'ce-1', parcelId: 'par-2' },
        ]);
    });

    it('validates every chosen parcel in ONE batched read, and refuses a foreign one', async () => {
        // Only one of the two comes back — the other is another tenant's,
        // or deleted. Either way the subset is not the denominator the
        // farmer chose, so nothing is written.
        mockDb.parcel.findMany.mockResolvedValue([{ id: 'par-1' }]);
        await expect(
            createCostEntry(
                ctx,
                baseInput({
                    allocationBasis: 'PARCEL_SUBSET',
                    allocationParcelIds: ['par-1', 'par-foreign'],
                }) as any,
            ),
        ).rejects.toThrow(/not found or belong to a different tenant/);

        expect(mockDb.parcel.findMany).toHaveBeenCalledTimes(1);
        expect(mockDb.costEntry.create).not.toHaveBeenCalled();
    });

    it('records the basis in the audit trail beside the amount', async () => {
        // Where a cost spreads decides which crop carries it, so a change
        // of basis is a change of money.
        mockDb.parcel.findMany.mockResolvedValue([{ id: 'par-1' }, { id: 'par-2' }]);
        await createCostEntry(
            ctx,
            baseInput({
                allocationBasis: 'PARCEL_SUBSET',
                allocationParcelIds: ['par-1', 'par-2'],
            }) as any,
        );
        const entry = (logEvent as jest.Mock).mock.calls[0][2];
        expect(entry.detailsJson.after).toMatchObject({
            allocationBasis: 'PARCEL_SUBSET',
            allocationParcelCount: 2,
        });
    });
});

describe('updateCostEntry — a cost of one crop', () => {
    const wheat = () => row({ allocationBasis: 'CROP', commodityCanonical: 'wheat' });
    const written = () => mockDb.costEntry.update.mock.calls[0][0].data;

    it('takes a new amount and leaves the crop alone', async () => {
        mockDb.costEntry.findFirst.mockResolvedValue(wheat());
        await updateCostEntry(ctx, 'ce-1', { amount: 512 });
        expect(written()).toEqual({ amount: 512 });
    });

    it('moves to another crop', async () => {
        mockDb.costEntry.findFirst.mockResolvedValue(wheat());
        await updateCostEntry(ctx, 'ce-1', { commodityCanonical: 'barley' });
        expect(written()).toEqual({ commodityCanonical: 'barley' });
    });

    it('becomes one with its crop, and loses the crop with the basis', async () => {
        mockDb.costEntry.findFirst.mockResolvedValue(row());
        await updateCostEntry(ctx, 'ce-1', { allocationBasis: 'CROP', commodityCanonical: 'wheat' });
        expect(written()).toEqual({ allocationBasis: 'CROP', commodityCanonical: 'wheat' });

        mockDb.costEntry.update.mockClear();
        mockDb.costEntry.findFirst.mockResolvedValue(wheat());
        await updateCostEntry(ctx, 'ce-1', { allocationBasis: 'HOLDING' });
        expect(written()).toEqual({ allocationBasis: 'HOLDING', commodityCanonical: null });
    });

    it('still needs a crop, and still refuses one on any other basis', async () => {
        mockDb.costEntry.findFirst.mockResolvedValue(wheat());
        await expect(updateCostEntry(ctx, 'ce-1', { commodityCanonical: null }))
            .rejects.toMatchObject({ code: 'CROP_COST_NEEDS_COMMODITY' });
        mockDb.costEntry.findFirst.mockResolvedValue(row());
        await expect(updateCostEntry(ctx, 'ce-1', { commodityCanonical: 'wheat' }))
            .rejects.toMatchObject({ code: 'COMMODITY_NOT_APPLICABLE' });
        expect(mockDb.costEntry.update).not.toHaveBeenCalled();
    });
});

describe('updateCostEntry — allocation basis', () => {
    it('clears the old denominator when the basis moves away from PARCEL_SUBSET', async () => {
        // The rows would otherwise sit invisible in the database and come
        // back to life the moment someone switched back.
        mockDb.costEntry.findFirst.mockResolvedValue(
            row({
                allocationBasis: 'PARCEL_SUBSET',
                allocationParcels: [{ parcelId: 'par-1' }, { parcelId: 'par-2' }],
            }),
        );

        await updateCostEntry(ctx, 'ce-1', { allocationBasis: 'HOLDING', allocationParcelIds: [] } as any);

        expect(mockDb.costEntryAllocationParcel.deleteMany).toHaveBeenCalledTimes(1);
        expect(mockDb.costEntryAllocationParcel.createMany).not.toHaveBeenCalled();
    });

    it('leaves the subset untouched when the patch does not mention it', async () => {
        mockDb.costEntry.findFirst.mockResolvedValue(
            row({
                allocationBasis: 'PARCEL_SUBSET',
                allocationParcels: [{ parcelId: 'par-1' }, { parcelId: 'par-2' }],
            }),
        );

        await updateCostEntry(ctx, 'ce-1', { supplier: 'Someone else' } as any);

        expect(mockDb.costEntryAllocationParcel.deleteMany).not.toHaveBeenCalled();
    });

    it('validates the RESULTING row, not the patch', async () => {
        // Switching an entry that still carries a parcelId to HOLDING is
        // a contradiction the patch alone cannot see.
        mockDb.costEntry.findFirst.mockResolvedValue(row({ parcelId: 'par-1' }));

        await expect(
            updateCostEntry(ctx, 'ce-1', { allocationBasis: 'HOLDING' } as any),
        ).rejects.toThrow(/cannot also link to/);
        expect(mockDb.costEntry.update).not.toHaveBeenCalled();
    });

    it('accepts clearing the link and switching the basis in ONE patch', async () => {
        mockDb.costEntry.findFirst.mockResolvedValue(row({ parcelId: 'par-1' }));

        await updateCostEntry(
            ctx,
            'ce-1',
            { allocationBasis: 'HOLDING', parcelId: null } as any,
        );

        expect(mockDb.costEntry.update.mock.calls[0][0].data).toMatchObject({
            allocationBasis: 'HOLDING',
            parcelId: null,
        });
    });
});
