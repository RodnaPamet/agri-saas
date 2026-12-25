import { Prisma, type CostAllocationBasis, type CostCategory } from '@prisma/client';
import { recordingStoredObjects } from '@/lib/upload/storage-quota';
import { withDeleted } from '@/lib/soft-delete';
import { RequestContext } from '../types';
import { isUniqueViolation } from '@/lib/errors/prisma';
import { runInTenantContext, type PrismaTx } from '@/lib/db-context';
import { assertCanAdmin, assertCanRead, assertCanWrite } from '../policies/common';
import { logEvent } from '../events/audit';
import { codedBadRequest, codedNotFound } from '@/lib/errors/types';
import { sanitizePlainText } from '@/lib/security/sanitize';
import { isStoredAsEuro } from '@/lib/grain/currencies';
import { CostEntryRepository, type CostEntryFilters } from '../repositories/CostEntryRepository';
import { FileRepository } from '../repositories/FileRepository';
import { ingestUploadedFile } from '@/lib/upload/ingest';
import { assertStoredFileMayOpen } from '@/lib/upload/scan-verdict';
import { COST_DOMAIN_LINKS, COST_SPATIAL_LINKS } from '../schemas/grain.schemas';
import type {
    CreateCostEntryBatchInput,
    CreateCostEntryInput,
    UpdateCostEntryInput,
} from '../schemas/grain.schemas';

/**
 * Cost entries — the register behind `/grain/costs` (enterprise-grain,
 * GRAIN module).
 *
 * `/grain/costs` used to be a read-only rollup of
 * `COST_METRICS.ATTRIBUTED_CROP_COST`. The grain net-worth calculator now
 * reports that figure as part of a larger answer, so this became the place
 * a cost is ENTERED — one form for every kind of spend rather than a
 * farmer hunting for which of five surfaces owns it.
 *
 * ── What this module does NOT do ────────────────────────────────────
 *
 * It never mints a `StockTransaction`. That ledger is hash-chained and
 * append-only (an `IMMUTABLE_STOCK_LEDGER` trigger blocks UPDATE and
 * DELETE), it requires `lotId`/`unitId`/`quantityDelta` — a product and a
 * quantity this form does not collect — and its `costAmount` is a MOVEMENT
 * TOTAL rather than a rate. A mistyped cost minted into it could never be
 * corrected, only reversed, and would relink every subsequent hash in the
 * tenant. Domain pages READ the entries that link to them instead.
 *
 * It also never decides what a cost MEANS to a total. Which categories
 * reach crop cost and which reach cash-out is `cost-metrics.ts`'s
 * business, applied by the calculator — see `CostCategory`'s enum
 * docblock. This module stores what the farmer typed.
 *
 * Shape mirrors `payroll-expense.ts`: authorize before data access,
 * sanitize free text before persisting, `amount` stays a PLAINTEXT Decimal
 * so it can be SUMmed in-DB, a hash-chained audit event on EVERY mutation,
 * and all DB access through `runInTenantContext` with bounded `take:`.
 */

const LIST_TAKE = 500;

/** Prisma Decimal | null → plain number | null. */
function dec(v: Prisma.Decimal | number | null | undefined): number | null {
    if (v == null) return null;
    return typeof v === 'number' ? v : Number(v.toString());
}

function parseRequiredDate(value: string, label: string): Date {
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) throw codedBadRequest('COST_ENTRY_INVALID_DATE', `${label} must be a valid date`, { field: label });
    return d;
}

/**
 * At most ONE domain link, and `leaseId` only on a RENT entry.
 *
 * Both halves matter for the same reason: a cost that claims two homes is
 * shown on two pages and summed twice by anything that groups per domain.
 * The lease rule is narrower — a lease link on a FUEL entry would put a
 * diesel invoice on the rent surface, where it would read as rent.
 *
 * Prisma cannot express either constraint, so this is the only thing
 * standing between a caller and a row that breaks both pages. It is
 * asserted by an executing test, not merely by this comment.
 */
/**
 * The PAYROLL breakdown is both-or-neither, and PAYROLL only.
 *
 * Owner decision 2026-10-09: salaries are entered per year, "either a total or
 * an optional number of people × yearly salary". The pair is an INPUT AID,
 * recorded for the breakdown and the "last values" default — `amount` stays
 * authoritative.
 *
 * ## What is NOT checked, deliberately
 *
 * `headcount × annualPerPerson` is not compared against `amount`. Three people
 * at 12 000 is 36 000, but a farm whose third hire started in May will enter
 * 35 500 beside the same headcount. Refusing that would block a true figure to
 * protect an arithmetic identity nobody asked for, and the owner's phrasing —
 * "either a total OR a number of people × salary" — reads as a way to arrive
 * at the figure rather than a constraint on it.
 *
 * ## What is
 *
 * One without the other cannot be rendered: a form showing "3 people × ?" is
 * worse than showing the total alone, so a half-filled pair is a client bug
 * rather than a partial answer worth keeping. And the pair is meaningless on a
 * FUEL or SEED cost — the same reasoning that makes `leaseId` RENT-only.
 *
 * This was the first coded refusal in the file, written when its neighbours
 * were all uncoded. They are coded now too (#1712 batch 7), so the note it
 * used to carry — "adding more uncoded ones would widen the #1391 gap" — no
 * longer describes anything here.
 */
function assertPayrollBreakdown(input: {
    category?: string | null;
    payrollHeadcount?: number | null;
    payrollAnnualPerPerson?: number | null;
}): void {
    const hasCount = input.payrollHeadcount != null;
    const hasRate = input.payrollAnnualPerPerson != null;
    if (!hasCount && !hasRate) return;

    if (hasCount !== hasRate) {
        throw codedBadRequest(
            'PAYROLL_BREAKDOWN_INCOMPLETE',
            'A salary breakdown needs both the number of people and the yearly salary per person, or neither.',
            { missing: hasCount ? 'payrollAnnualPerPerson' : 'payrollHeadcount' },
        );
    }
    if (input.category !== 'PAYROLL') {
        throw codedBadRequest(
            'PAYROLL_BREAKDOWN_NOT_APPLICABLE',
            'A salary breakdown may only be set on a PAYROLL cost entry.',
            { category: String(input.category ?? '') },
        );
    }
}

/**
 * Costs are euro-only — #2398.
 *
 * ## Why this is a CODED refusal here and not a narrower zod schema
 *
 * `CreateCostEntrySchema.currency` stays `ShortText(8)` and
 * `UpdateCostEntrySchema.currency` stays `z.string().min(1).max(8)`, on
 * purpose. Narrowing either to a euro enum would make zod reject first, and
 * every refusal below would become UNREACHABLE — a dead branch that reads as
 * protection. The client would also get a generic validation 400 instead of a
 * code it can render. If a later change tightens the schema, delete these
 * refusals in the same breath rather than leaving both.
 *
 * ## The predicate is `isStoredAsEuro`, NOT `allResolveToEur`
 *
 * The two predicates give the SAME answer since #2793 removed the peg, so the
 * distinction no longer bites — and it is recorded rather than deleted,
 * because it is why this line is not `allResolveToEur`. While the peg existed
 * `allResolveToEur(['BGN'])` was `true` (`normaliseCostToEur` converted lev),
 * so using it here would have let the one production BGN row through, the form
 * would have pinned it to EUR, and the next save would have relabelled 1.00
 * BGN as 1.00 EUR: a 1.95583× overstatement. The questions are still
 * different — "can the rollup total this row" versus "is this row already
 * euro" — and this is the second one.
 */
function assertEuroOnlyCurrency(submitted: string): void {
    if (isStoredAsEuro(submitted)) return;
    throw codedBadRequest(
        'COST_ENTRY_CURRENCY_NOT_EUR',
        'Costs are recorded in euro. This currency cannot be saved on a cost entry.',
        { currency: submitted.trim().toUpperCase() },
    );
}

/**
 * A legacy row's currency cannot be changed IN PLACE — the owner's ruling for
 * #2398 (option 2: lock, do not convert).
 *
 * Refusing a change TO euro is the point, not an oversight: rewriting `BGN` to
 * `EUR` without touching the amount is exactly the silent 1.95583×
 * overstatement the ruling declined. The row keeps its own currency until
 * somebody deletes and re-enters it. Since #2793 the rollup no longer converts
 * it in the meantime either — it REFUSES it, like any other foreign
 * currency — which makes the lock the only thing standing between a legacy row
 * and a relabelling, rather than a belt beside the rollup's braces.
 *
 * The form renders this field read-only for such a row, so a well-behaved
 * client never reaches here. That is why it is still checked: the read-only
 * attribute is a UI affordance, not a constraint.
 */
function assertCurrencyPatch(stored: string | null | undefined, submitted: string): void {
    const was = (stored ?? '').trim().toUpperCase();
    const now = submitted.trim().toUpperCase();

    // An UNCHANGED value is not a change, whatever it is. This branch has to
    // come first, and a test is what proved it: a read-only `<input>` still
    // submits its value — only a disabled one does not — so a client echoing
    // 'BGN' back verbatim is making no change at all. Refusing it would make
    // the legacy row UNSAVABLE rather than its currency unchangeable, and the
    // farmer could no longer fix a typo in its description.
    if (now === was) return;

    // Changing a legacy row's currency is refused, INCLUDING to euro. Rewriting
    // 'BGN' to 'EUR' without touching the amount is exactly the silent
    // 1.95583x overstatement the owner declined in choosing lock over convert.
    if (!isStoredAsEuro(stored)) {
        throw codedBadRequest(
            'COST_ENTRY_LEGACY_CURRENCY_LOCKED',
            'This entry was recorded in another currency. Its currency cannot be changed — delete it and enter it again in euro.',
            { stored: was },
        );
    }

    // A euro row moving between euro spellings is fine; anything else is not.
    assertEuroOnlyCurrency(submitted);
}

export function assertSingleDomainLink(input: {
    category?: CostCategory | string;
    plantingId?: string | null;
    seasonId?: string | null;
    locationId?: string | null;
    parcelId?: string | null;
    leaseId?: string | null;
    itemId?: string | null;
}): void {
    const set = COST_DOMAIN_LINKS.filter((k) => input[k] != null);
    if (set.length > 1) {
        throw codedBadRequest(
            'COST_ENTRY_MULTIPLE_DOMAIN_LINKS',
            `A cost entry may link to at most one of ${COST_DOMAIN_LINKS.join(', ')} — got ${set.join(', ')}`,
            { chosen: set.length },
        );
    }
    if (input.leaseId != null && input.category !== 'RENT') {
        throw codedBadRequest('COST_ENTRY_LEASE_REQUIRES_RENT', 'leaseId may only be set on a RENT cost entry');
    }
    assertPayrollBreakdown(input);
}

/**
 * The allocation basis and its chosen parcels have to agree with each
 * other, and with the entry's spatial links.
 *
 * Three rules, each closing a way for the stored row to say one thing and
 * the calculator to do another:
 *
 *   • A non-TARGET basis cannot also carry a spatial link. The basis has
 *     already answered "where does this sit"; the allocator reads it and
 *     ignores the link, so accepting both stores an instruction that never
 *     runs. The farmer would see a parcel on the costs page and a
 *     holding-wide spread on the calculator with nothing saying which won.
 *   • PARCEL_SUBSET needs at least TWO distinct parcels. A subset of one
 *     is a `parcelId` link with extra steps, and a subset of none is not a
 *     denominator at all — the calculator would have nothing to spread
 *     over and would report the cost unattributed.
 *   • Any other basis must carry NO chosen parcels. Rows left behind by a
 *     basis change are the classic stale-denominator bug: invisible on
 *     every screen, and instantly load-bearing again the moment someone
 *     switches back to PARCEL_SUBSET.
 *
 * Prisma can express none of them, so — like `assertSingleDomainLink` —
 * this is the only thing standing between a caller and a contradictory
 * row, and it is asserted by an executing test rather than by this
 * comment.
 */
export function assertAllocationBasis(input: {
    allocationBasis?: CostAllocationBasis | string | null;
    allocationParcelIds?: readonly string[] | null;
    plantingId?: string | null;
    parcelId?: string | null;
    locationId?: string | null;
    /** Accepted and IGNORED — see `COST_SPATIAL_LINKS`. Neither names a place. */
    seasonId?: string | null;
    itemId?: string | null;
    leaseId?: string | null;
    /** Required for `CROP`, refused for every other basis. */
    commodityCanonical?: string | null;
}): void {
    const basis = input.allocationBasis ?? 'TARGET';
    const chosen = input.allocationParcelIds ?? [];

    if (basis !== 'TARGET') {
        const spatial = COST_SPATIAL_LINKS.filter((k) => input[k] != null);
        if (spatial.length > 0) {
            // CROP gets its own sentence, and a CODE. It does not spread
            // across land at all — it is summed straight onto a commodity —
            // so telling a farmer it "spreads across land of its own" would
            // explain the refusal with something untrue, and the next reader
            // would go looking for the spread.
            //
            // The non-CROP branch below is now coded too (#1712 batch 7) as
            // `COST_ENTRY_BASIS_CONFLICTS_WITH_SPATIAL_LINK`. The note here
            // used to say it was deliberately left alone because converting
            // it would change an error shape clients already handle; that
            // reasoning held while the code was the only change available,
            // and no longer applies now that the English sentence is kept
            // verbatim as the fallback alongside the code.
            if (basis === 'CROP') {
                throw codedBadRequest(
                    'CROP_COST_HAS_SPATIAL_LINK',
                    'A cost entry scoped to one crop belongs to that crop rather than to a place, so it cannot also link to a planting, parcel or location.',
                    { links: spatial.join(',') },
                );
            }
            throw codedBadRequest(
                'COST_ENTRY_BASIS_CONFLICTS_WITH_SPATIAL_LINK',
                `A ${basis} cost entry spreads across land of its own, so it cannot also link to ${spatial.join(', ')}`,
                { basis },
            );
        }
    }

    // The crop a CROP-basis cost is FOR. Both directions are load-bearing and
    // they fail in opposite ways.
    //
    //   · CROP with no commodity has nothing to sum onto. It would be
    //     accepted, listed, and absent from every figure — the #1530 defect
    //     verbatim, one layer up from where it was found.
    //   · Another basis WITH a commodity stores an instruction nothing reads.
    //     That is the `allocationParcelIds` hazard below: harmless today and
    //     instantly load-bearing the moment somebody switches the basis back
    //     to CROP, at which point a crop nobody chose starts carrying the
    //     cost.
    if (basis === 'CROP') {
        if (input.commodityCanonical == null) {
            throw codedBadRequest(
                'CROP_COST_NEEDS_COMMODITY',
                'A cost entry scoped to one crop must name the crop it belongs to.',
            );
        }
    } else if (input.commodityCanonical != null) {
        throw codedBadRequest(
            'COMMODITY_NOT_APPLICABLE',
            'A crop may only be named on a cost entry whose allocation basis is CROP.',
            { basis: String(basis) },
        );
    }

    if (basis === 'PARCEL_SUBSET') {
        const distinct = new Set(chosen);
        if (distinct.size < 2) {
            throw codedBadRequest(
                'COST_ENTRY_PARCEL_SUBSET_NEEDS_TWO',
                'A PARCEL_SUBSET cost entry must choose at least two distinct parcels — one parcel is a parcelId link',
            );
        }
    } else if (chosen.length > 0) {
        throw codedBadRequest('COST_ENTRY_PARCELS_REQUIRE_SUBSET_BASIS', `allocationParcelIds may only be set on a PARCEL_SUBSET cost entry`);
    }
}

/**
 * An invoice must be a file that actually finished uploading and still
 * exists, in THIS tenant.
 *
 * All three checks are load-bearing, and the obvious precedent to copy —
 * `attachLogEntryFile` in journal.ts — has only the first. A `FileRecord`
 * is created `PENDING` before the bytes are confirmed, so a row pointing
 * at a PENDING record claims an invoice that may never have landed;
 * `deletedAt` is set by the evidence-maintenance sweep, so a cost entry
 * can outlive its own document. The complete gate is the one
 * `audit-pack-sharepoint-export.ts` uses.
 */
export async function assertUsableInvoice(
    db: PrismaTx,
    ctx: RequestContext,
    invoiceFileId: string,
): Promise<void> {
    // `withDeleted` for the same reason as the evidence download gate:
    // FileRecord is soft-deletable, so without it the extension injects
    // `deletedAt: null`, the row returns NULL, and the caller gets the
    // generic "not found" instead of the specific "has been deleted" —
    // making the `file.deletedAt != null` branch below unreachable.
    const file = await db.fileRecord.findFirst(withDeleted({
        where: { id: invoiceFileId, tenantId: ctx.tenantId },
        select: { id: true, status: true, deletedAt: true, scanStatus: true },
    }));
    if (!file) throw codedBadRequest('COST_ENTRY_INVOICE_FILE_NOT_FOUND', 'Invoice file not found or belongs to a different tenant');
    if (file.status !== 'STORED') {
        // The scan webhook moves an infected file to FAILED, so FAILED is not
        // always an upload that stopped. Saying it was would send the farmer to
        // upload the same file again.
        if (file.scanStatus === 'INFECTED') {
            assertStoredFileMayOpen(file.scanStatus, { component: 'cost-entry-invoice', subjectId: file.id });
        }
        throw codedBadRequest('COST_ENTRY_INVOICE_UPLOAD_INCOMPLETE', 'Invoice file upload has not completed');
    }
    if (file.deletedAt != null) throw codedBadRequest('COST_ENTRY_INVOICE_FILE_DELETED', 'Invoice file has been deleted');
}

/**
 * Exported ONLY so the response-shape contract test can run the real mapper
 * and parse its output with the published schema in strict mode. A schema
 * checked against a hand-written fixture is checked against its own author;
 * checked against this, a field added or dropped here reddens the contract.
 */
export function toDto(row: {
    id: string;
    category: CostCategory;
    amount: Prisma.Decimal | number;
    amountPerDca?: Prisma.Decimal | number | null;
    payrollHeadcount?: number | null;
    payrollAnnualPerPerson?: Prisma.Decimal | number | null;
    currency: string;
    incurredOn: Date;
    supplier: string | null;
    invoiceFileId: string | null;
    plantingId: string | null;
    seasonId: string | null;
    locationId: string | null;
    parcelId: string | null;
    leaseId: string | null;
    itemId: string | null;
    allocationBasis?: CostAllocationBasis;
    allocationParcels?: { parcelId: string }[];
    commodityCanonical?: string | null;
    createdByUserId: string | null;
    description?: string | null;
    createdAt: Date;
    updatedAt: Date;
    planting?: { id: string; successionNumber: number; cropPlan?: { name: string | null } | null } | null;
    season?: { id: string; name: string } | null;
    location?: { id: string; name: string } | null;
    parcel?: { id: string; name: string } | null;
    item?: { id: string; name: string; category: string } | null;
    invoiceFile?: {
        id: string;
        originalName: string;
        mimeType: string;
        sizeBytes: number;
    } | null;
}) {
    return {
        id: row.id,
        category: row.category,
        amount: dec(row.amount) ?? 0,
        // `?? null`, NOT `?? 0`. Zero is a rate the farmer typed; null is
        // "they typed a total instead", and a defaults read has to tell them
        // apart. `amount` defaults to 0 above because a cost always has one —
        // these do not, and collapsing the distinction would make every
        // historical row look like a rate entry of zero.
        amountPerDca: dec(row.amountPerDca) ?? null,
        payrollHeadcount: row.payrollHeadcount ?? null,
        payrollAnnualPerPerson: dec(row.payrollAnnualPerPerson) ?? null,
        currency: row.currency,
        incurredOn: row.incurredOn,
        supplier: row.supplier,
        invoiceFileId: row.invoiceFileId,
        plantingId: row.plantingId,
        seasonId: row.seasonId,
        locationId: row.locationId,
        parcelId: row.parcelId,
        leaseId: row.leaseId,
        itemId: row.itemId,
        // `?? null` for the same reason `amountPerDca` above takes it: the
        // null is meaningful. It says "this cost is not scoped to one crop",
        // which is every row written before #1530 and every row on the other
        // three bases.
        commodityCanonical: row.commodityCanonical ?? null,
        allocationBasis: row.allocationBasis ?? 'TARGET',
        // Flattened to ids: the join row's own id is bookkeeping, and the
        // form that prefills from this only ever means "which parcels".
        // Sorted so a payload cannot change because a query planner did.
        allocationParcelIds: (row.allocationParcels ?? []).map((p) => p.parcelId).sort(),
        createdByUserId: row.createdByUserId,
        // Present only on a single-record read — the list projection omits
        // it entirely, so `undefined` means "not sent here" rather than
        // `null`'s "this row has no description".
        ...(row.description !== undefined ? { description: row.description } : {}),
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        planting: row.planting ?? null,
        season: row.season ?? null,
        location: row.location ?? null,
        parcel: row.parcel ?? null,
        item: row.item ?? null,
        invoiceFile: row.invoiceFile ?? null,
    };
}

export async function listCostEntries(
    ctx: RequestContext,
    filters: CostEntryFilters = {},
    opts: { take?: number } = {},
) {
    assertCanRead(ctx);
    const take = opts.take ?? LIST_TAKE;

    return runInTenantContext(ctx, async (db) => {
        const rows = await CostEntryRepository.list(db, ctx, filters, take);

        // Only count when the page came back FULL — in the ordinary case
        // the page length IS the total and the count query is skipped. A
        // silent cap is how a truncated page comes to read as a total.
        const truncated = rows.length === take;
        const totalCount = truncated
            ? await CostEntryRepository.count(db, ctx, filters)
            : rows.length;

        return { rows: rows.map(toDto), totalCount, truncated };
    });
}

export async function getCostEntry(ctx: RequestContext, id: string) {
    assertCanRead(ctx);
    const row = await runInTenantContext(ctx, async (db) => {
        const record = await CostEntryRepository.getById(db, ctx, id);
        if (!record) throw codedNotFound('COST_ENTRY_NOT_FOUND', 'That cost entry was not found.');
        return record;
    });
    return toDto(row);
}

/** Validate the optional domain FKs belong to THIS tenant before writing. */
async function assertFksBelongToTenant(
    db: PrismaTx,
    ctx: RequestContext,
    input: {
        plantingId?: string | null;
        seasonId?: string | null;
        locationId?: string | null;
        parcelId?: string | null;
        leaseId?: string | null;
        itemId?: string | null;
        allocationParcelIds?: readonly string[] | null;
    },
): Promise<void> {
    if (input.allocationParcelIds?.length) {
        // ONE batched read for the whole subset. A `findFirst` per chosen
        // parcel is what D1 bans, and 200 of them would be 200 round trips
        // before a single row is written. Counting DISTINCT ids rather
        // than the array length so a duplicated id cannot mask a missing
        // one by making the counts agree.
        const wanted = [...new Set(input.allocationParcelIds)];
        const found = await db.parcel.findMany({
            where: { id: { in: wanted }, tenantId: ctx.tenantId, deletedAt: null },
            select: { id: true },
            take: wanted.length,
        });
        if (found.length !== wanted.length) {
            throw codedBadRequest(
                'REFERENCE_NOT_IN_TENANT',
                'One or more chosen parcels were not found or belong to a different tenant',
                { reference: 'parcels' },
            );
        }
    }
    if (input.plantingId) {
        const row = await db.planting.findFirst({
            where: { id: input.plantingId, tenantId: ctx.tenantId, deletedAt: null },
            select: { id: true },
        });
        if (!row)
            throw codedBadRequest(
                'REFERENCE_NOT_IN_TENANT',
                'Planting not found or belongs to a different tenant',
                { reference: 'planting' },
            );
    }
    if (input.seasonId) {
        const row = await db.season.findFirst({
            where: { id: input.seasonId, tenantId: ctx.tenantId, deletedAt: null },
            select: { id: true },
        });
        if (!row)
            throw codedBadRequest(
                'REFERENCE_NOT_IN_TENANT',
                'Season not found or belongs to a different tenant',
                { reference: 'season' },
            );
    }
    if (input.locationId) {
        const row = await db.location.findFirst({
            where: { id: input.locationId, tenantId: ctx.tenantId, deletedAt: null },
            select: { id: true },
        });
        if (!row)
            throw codedBadRequest(
                'REFERENCE_NOT_IN_TENANT',
                'Location not found or belongs to a different tenant',
                { reference: 'location' },
            );
    }
    if (input.parcelId) {
        const row = await db.parcel.findFirst({
            where: { id: input.parcelId, tenantId: ctx.tenantId, deletedAt: null },
            select: { id: true },
        });
        if (!row)
            throw codedBadRequest(
                'REFERENCE_NOT_IN_TENANT',
                'Parcel not found or belongs to a different tenant',
                { reference: 'parcel' },
            );
    }
    if (input.leaseId) {
        const row = await db.parcelLease.findFirst({
            where: { id: input.leaseId, tenantId: ctx.tenantId, deletedAt: null },
            select: { id: true },
        });
        if (!row)
            throw codedBadRequest(
                'REFERENCE_NOT_IN_TENANT',
                'Lease not found or belongs to a different tenant',
                { reference: 'lease' },
            );
    }
    if (input.itemId) {
        const row = await db.item.findFirst({
            where: { id: input.itemId, tenantId: ctx.tenantId, deletedAt: null },
            select: { id: true },
        });
        if (!row)
            throw codedBadRequest(
                'REFERENCE_NOT_IN_TENANT',
                'Item not found or belongs to a different tenant',
                { reference: 'item' },
            );
    }
}

/**
 * Create a cost entry, at most once per `idempotencyKey`.
 *
 * A CostEntry is a financial record, and the offline outbox replays a queued
 * write whenever a response is lost. Without a dedupe that retry books the
 * same cost a second time — silently, because both writes succeed and only
 * the net-worth figure moves. Mirrors `createLogEntry`.
 */
export async function createCostEntry(
    ctx: RequestContext,
    input: CreateCostEntryInput,
    idempotencyKey?: string | null,
) {
    try {
        return await createCostEntryImpl(ctx, input, idempotencyKey);
    } catch (err) {
        // Race backstop: two replays of the same queued item arrive together,
        // both miss the pre-check, and the loser hits the unique index. Its
        // answer is the winner's row, not a 500.
        if (idempotencyKey && isUniqueViolation(err)) {
            const existing = await runInTenantContext(ctx, (db) =>
                CostEntryRepository.findByClientMutationId(db, ctx, idempotencyKey),
            );
            if (existing) return toDto(existing);
        }
        throw err;
    }
}

async function createCostEntryImpl(
    ctx: RequestContext,
    input: CreateCostEntryInput,
    idempotencyKey?: string | null,
) {
    assertCanWrite(ctx);

    if (idempotencyKey) {
        const existing = await runInTenantContext(ctx, (db) =>
            CostEntryRepository.findByClientMutationId(db, ctx, idempotencyKey),
        );
        // `toDto`, not the bare row: it is what converts `amount` from a
        // Prisma Decimal to a number, so returning the row raw would answer a
        // retry with a STRING where the first attempt sent a number.
        if (existing) return toDto(existing);
    }

    const prepared = prepareCostEntry(input);

    const row = await runInTenantContext(ctx, (db) =>
        writeCostEntryOn(db, ctx, input, prepared, idempotencyKey ?? null),
    );

    return toDto(row);
}

/**
 * Everything a create validates and normalises BEFORE any transaction opens.
 *
 * Split out for #1524: a batch holds one transaction open for up to
 * `MAX_COST_BATCH_LINES` rows, and doing this work inside it would spend that
 * budget on string handling and date parsing. It also means a malformed line
 * is refused before a single row is written, so the batch cannot half-commit
 * and then discover line 7 is invalid.
 *
 * Pure: no I/O, so a caller can run it over every line up front.
 */
export function prepareCostEntry(input: CreateCostEntryInput) {
    assertSingleDomainLink(input);
    assertAllocationBasis(input);
    // Both create paths come through here, so the euro-only rule is enforced
    // once for the single create AND every line of a batch.
    assertEuroOnlyCurrency(input.currency);
    return {
        supplier: input.supplier != null ? sanitizePlainText(input.supplier) : null,
        description: input.description != null ? sanitizePlainText(input.description) : null,
        incurredOn: parseRequiredDate(input.incurredOn, 'Incurred-on date'),
        currency: input.currency.trim().toUpperCase(),
    };
}

type PreparedCostEntry = ReturnType<typeof prepareCostEntry>;

/**
 * The write itself, on a transaction the CALLER owns.
 *
 * Extracted so the single create and the batch cannot drift. The field list
 * below, the subset write, the audit `detailsJson` and the subset re-read are
 * each easy to add to one path and forget on the other — and nothing would
 * fail: the batch would simply stop recording a field, or stop auditing
 * `allocationBasis`, while both paths stayed green. That is the whole reason
 * this is one function rather than two similar ones.
 *
 * Takes `db` rather than opening its own context, which is what lets a batch
 * put every line in ONE transaction. `createCostEntryImpl` used to open the
 * context here, so a batch could not have nested it. `receiveDelivery` is the
 * third caller: the purchase commits with the stock it paid for.
 */
export async function writeCostEntryOn(
    db: PrismaTx,
    ctx: RequestContext,
    input: CreateCostEntryInput,
    prepared: PreparedCostEntry,
    clientMutationId: string | null,
) {
    const { supplier, description, incurredOn, currency } = prepared;

    await assertFksBelongToTenant(db, ctx, input);
    if (input.invoiceFileId) await assertUsableInvoice(db, ctx, input.invoiceFileId);

    const record = await CostEntryRepository.create(db, ctx, {
        category: input.category,
        amount: input.amount,
        currency,
        incurredOn,
        supplier,
        description,
        invoiceFileId: input.invoiceFileId ?? null,
        plantingId: input.plantingId ?? null,
        seasonId: input.seasonId ?? null,
        locationId: input.locationId ?? null,
        parcelId: input.parcelId ?? null,
        leaseId: input.leaseId ?? null,
        amountPerDca: input.amountPerDca ?? null,
        commodityCanonical: input.commodityCanonical ?? null,
        payrollHeadcount: input.payrollHeadcount ?? null,
        payrollAnnualPerPerson: input.payrollAnnualPerPerson ?? null,
        itemId: input.itemId ?? null,
        allocationBasis: input.allocationBasis ?? 'TARGET',
        createdByUserId: ctx.userId ?? null,
        clientMutationId,
    });

    // Inside the same transaction as the entry: a subset written after a
    // committed row could fail and leave a PARCEL_SUBSET entry with no
    // denominator, which the calculator would report unattributed.
    if (input.allocationParcelIds?.length) {
        await CostEntryRepository.replaceAllocationParcels(db, ctx, record.id, [
            ...new Set(input.allocationParcelIds),
        ]);
    }

    await logEvent(db, ctx, {
        action: 'CREATE',
        entityType: 'CostEntry',
        entityId: record.id,
        details: `Recorded ${input.category} cost: ${input.amount} ${currency}`,
        detailsJson: {
            category: 'entity_lifecycle',
            entityName: 'CostEntry',
            operation: 'created',
            after: {
                costCategory: input.category,
                amount: input.amount,
                currency,
                hasInvoice: input.invoiceFileId != null,
                // WHERE a cost spreads decides which crop carries it, so a
                // change of basis is a change of money and belongs in the
                // trail beside the amount.
                allocationBasis: input.allocationBasis ?? 'TARGET',
                allocationParcelCount: input.allocationParcelIds?.length ?? 0,
            },
            summary: `Recorded a ${input.category} cost of ${input.amount} ${currency}`,
        },
    });

    // The create's own `include` ran before the subset rows existed, so the
    // response would claim an empty denominator. One extra read, on the
    // subset path only.
    if (input.allocationParcelIds?.length) {
        return (await CostEntryRepository.getById(db, ctx, record.id)) ?? record;
    }
    return record;
}

/**
 * Create a whole cost SHEET, all-or-nothing, at most once per batch key.
 *
 * agrent-ios' ask: "one sheet is up to about 10 lines, all-or-nothing, under
 * one `Idempotency-Key`. A half-saved sheet in the books is the failure to
 * avoid." Ten sequential POSTs over rural LTE is ten chances to leave the
 * books half-written, and a half-saved sheet is worse than one that failed —
 * the farmer cannot tell which lines landed.
 *
 * ## Ten lines CANNOT share one key, and that shapes everything
 *
 * `CostEntry` carries `@@unique([tenantId, clientMutationId])`, so the second
 * line of a batch sharing the batch key hits the index. "All-or-nothing under
 * one key" is precisely what that constraint forbids at row level.
 *
 * So each line gets a DERIVED key, `` `${batchKey}:${index}` ``: every row
 * keeps its own row-level idempotency, and the batch key remains the thing the
 * client holds.
 *
 * ## One transaction, so line 0 proves the whole sheet
 *
 * Every line commits together, which makes the replay check a single cheap
 * read: if line 0's derived key exists, the whole batch committed.
 *
 * Worth contrasting with `createFieldOperation`, which needs `parcelCount > 0`
 * as its discriminator for the OPPOSITE reason — it commits in TWO
 * transactions, so a Task can exist with no lines and must not be reported as
 * synced. The reasoning there does not transfer here, and the reasoning here
 * would be wrong there.
 *
 * ## Prepared before the transaction opens
 *
 * `prepareCostEntry` runs over every line FIRST. A malformed line is refused
 * before a single row is written, so the batch cannot write six rows and then
 * discover line 7 carries a contradictory allocation basis — and the
 * transaction's budget is not spent on string handling and date parsing.
 *
 * ## The P2002 catch is OUTSIDE the transaction
 *
 * A unique violation poisons an interactive Postgres transaction: every later
 * statement in it fails. A catch that re-read inside would be recovering in a
 * dead transaction. `createCostEntry` already has this structure and this
 * mirrors it rather than inventing one.
 */
export async function createCostEntryBatch(
    ctx: RequestContext,
    input: CreateCostEntryBatchInput,
    idempotencyKey?: string | null,
) {
    assertCanWrite(ctx);

    // Derived per line, and recomputed on the replay path from the SAME
    // payload — never read back by prefix. A `startsWith` lookup makes batch
    // key `abc` match the lines of batch key `abc:1`, and outbox item ids
    // routinely share a prefix, so that collision would appear exactly for the
    // clients this dedupe exists to serve.
    const derivedKeys = idempotencyKey
        ? input.lines.map((_line: CreateCostEntryInput, i: number) => `${idempotencyKey}:${i}`)
        : null;

    if (derivedKeys) {
        const replay = await replayBatch(ctx, derivedKeys);
        if (replay) return replay;
    }

    // Every line validated and normalised before anything is written.
    const prepared = input.lines.map((line: CreateCostEntryInput) => prepareCostEntry(line));

    try {
        const rows = await runInTenantContext(ctx, async (db) => {
            const written = [];
            for (const [i, line] of input.lines.entries()) {
                // Sequential, not `Promise.all`: these share one transaction,
                // and a parallel fan-out on one connection interleaves
                // statements on it. The bound above is what keeps this cheap.
                written.push(
                    await writeCostEntryOn(db, ctx, line, prepared[i], derivedKeys?.[i] ?? null),
                );
            }
            return written;
        });
        return { lines: rows.map(toDto) };
    } catch (err) {
        // Race backstop, mirroring the single create: two replays of the same
        // queued sheet arrive together, both miss the pre-check, and the loser
        // hits the unique index. Its answer is the winner's rows, not a 500.
        if (derivedKeys && isUniqueViolation(err)) {
            const replay = await replayBatch(ctx, derivedKeys);
            if (replay) return replay;
        }
        throw err;
    }
}

/**
 * The committed sheet for these derived keys, or null if it is not there.
 *
 * Requires EVERY key to be present, not just line 0. Line 0 alone is the
 * documented discriminator and would be sound on its own — one transaction
 * means all or none — but asserting the full set costs nothing on a read that
 * is already fetching them and makes the function honest about what it
 * returned. A partial match means something wrote these keys that was not this
 * batch, and answering a client with half a sheet is the failure the whole
 * endpoint exists to avoid.
 *
 * Rows are ordered by the CALLER's key array, not by the query: derived keys
 * sort lexicographically, so `:10` falls between `:1` and `:2` and the
 * database's order is not line order for a ten-line sheet.
 */
async function replayBatch(ctx: RequestContext, derivedKeys: readonly string[]) {
    const found = await runInTenantContext(ctx, (db) =>
        CostEntryRepository.findByClientMutationIds(db, ctx, derivedKeys),
    );
    if (found.length !== derivedKeys.length) return null;

    const byKey = new Map(found.map((r) => [r.clientMutationId, r]));
    const ordered = derivedKeys.map((k) => byKey.get(k));
    if (ordered.some((r) => r == null)) return null;

    // `toDto`, not the bare rows: it converts `amount` from a Prisma Decimal to
    // a number, so returning rows raw would answer a retry with STRINGS where
    // the first attempt sent numbers.
    return { lines: ordered.map((r) => toDto(r!)) };
}

/**
 * The per-decare rate of an entry whose total was corrected (agrent-ios #921).
 *
 * The land did not change, so the rate moves with the total. Left as it was,
 * the next «Нов разход» for the crop started from the figure the farmer had
 * just put right. By the ratio of the two totals and not by an area, which the
 * entry does not hold.
 *
 * Undefined: nothing to write. An entry whose farmer typed a total has no rate,
 * and gets none.
 */
function rateForNewTotal(
    rate: Prisma.Decimal | number | null | undefined,
    before: Prisma.Decimal | number,
    after: number,
): Prisma.Decimal | undefined {
    if (rate == null) return undefined;
    const was = new Prisma.Decimal(before);
    if (!was.greaterThan(0) || was.equals(after)) return undefined;
    return new Prisma.Decimal(rate).times(after).dividedBy(was).toDecimalPlaces(4);
}

export async function updateCostEntry(
    ctx: RequestContext,
    id: string,
    input: UpdateCostEntryInput,
) {
    assertCanWrite(ctx);

    const data: Prisma.CostEntryUncheckedUpdateInput = {};
    if (input.category !== undefined) data.category = input.category;
    if (input.amount !== undefined) data.amount = input.amount;
    if (input.currency !== undefined) data.currency = input.currency.trim().toUpperCase();
    if (input.incurredOn !== undefined) {
        data.incurredOn = parseRequiredDate(input.incurredOn, 'Incurred-on date');
    }
    if (input.supplier !== undefined) {
        data.supplier = input.supplier != null ? sanitizePlainText(input.supplier) : null;
    }
    if (input.description !== undefined) {
        data.description = input.description != null ? sanitizePlainText(input.description) : null;
    }
    for (const key of ['invoiceFileId', ...COST_DOMAIN_LINKS] as const) {
        if (input[key] !== undefined) data[key] = input[key] ?? null;
    }
    if (input.allocationBasis !== undefined) data.allocationBasis = input.allocationBasis;

    const row = await runInTenantContext(ctx, async (db) => {
        const existing = await CostEntryRepository.getById(db, ctx, id);
        if (!existing) throw codedNotFound('COST_ENTRY_NOT_FOUND', 'That cost entry was not found.');

        // Only when the patch actually carries a currency. Omitting it is how a
        // legacy row survives an edit to its description untouched — and the
        // form omits it, because the field is read-only there.
        if (input.currency !== undefined) {
            assertCurrencyPatch(existing.currency, input.currency);
        }

        // Validate the RESULTING row, not the patch: clearing one link
        // while setting another is legal, and checking the patch alone
        // would let a second link survive from the existing row.
        assertSingleDomainLink({
            category: input.category ?? existing.category,
            plantingId: input.plantingId !== undefined ? input.plantingId : existing.plantingId,
            seasonId: input.seasonId !== undefined ? input.seasonId : existing.seasonId,
            locationId: input.locationId !== undefined ? input.locationId : existing.locationId,
            parcelId: input.parcelId !== undefined ? input.parcelId : existing.parcelId,
            leaseId: input.leaseId !== undefined ? input.leaseId : existing.leaseId,
            itemId: input.itemId !== undefined ? input.itemId : existing.itemId,
        });

        // Same "validate the RESULTING row" rule, and it matters more
        // here: switching an entry to HOLDING while it still carries a
        // parcelId from before, or away from PARCEL_SUBSET while its
        // chosen parcels stay behind, are both states the patch alone
        // cannot see.
        const resultingBasis = input.allocationBasis ?? existing.allocationBasis;
        const resultingParcelIds =
            input.allocationParcelIds !== undefined
                ? input.allocationParcelIds
                : existing.allocationParcels.map((p) => p.parcelId);
        // The crop belongs to the CROP basis alone, so moving to another basis
        // takes it away even when the caller does not mention it.
        const resultingCommodity =
            input.commodityCanonical !== undefined
                ? input.commodityCanonical
                : resultingBasis === 'CROP'
                    ? existing.commodityCanonical
                    : null;
        assertAllocationBasis({
            allocationBasis: resultingBasis,
            allocationParcelIds: resultingParcelIds,
            commodityCanonical: resultingCommodity,
            plantingId: input.plantingId !== undefined ? input.plantingId : existing.plantingId,
            parcelId: input.parcelId !== undefined ? input.parcelId : existing.parcelId,
            locationId: input.locationId !== undefined ? input.locationId : existing.locationId,
        });

        await assertFksBelongToTenant(db, ctx, input);
        if (input.invoiceFileId) await assertUsableInvoice(db, ctx, input.invoiceFileId);

        if ((resultingCommodity ?? null) !== (existing.commodityCanonical ?? null)) {
            data.commodityCanonical = resultingCommodity ?? null;
        }
        if (input.amount !== undefined) {
            const rate = rateForNewTotal(existing.amountPerDca, existing.amount, input.amount);
            if (rate !== undefined) data.amountPerDca = rate;
        }
        const record = await CostEntryRepository.update(db, ctx, id, data);

        // Rewritten whenever the resulting subset differs from what is
        // stored — including the clear-on-basis-change case, where the
        // caller sends no ids at all and the rows left behind would be an
        // invisible denominator waiting to come back to life.
        const storedParcelIds = existing.allocationParcels.map((p) => p.parcelId).sort();
        const nextParcelIds = [...new Set(resultingParcelIds)].sort();
        const subsetChanged =
            storedParcelIds.length !== nextParcelIds.length ||
            storedParcelIds.some((v, i) => v !== nextParcelIds[i]);
        if (subsetChanged) {
            await CostEntryRepository.replaceAllocationParcels(db, ctx, id, nextParcelIds);
        }

        await logEvent(db, ctx, {
            action: 'UPDATE',
            entityType: 'CostEntry',
            entityId: id,
            details: `Updated cost entry ${id}`,
            detailsJson: {
                category: 'entity_lifecycle',
                entityName: 'CostEntry',
                operation: 'updated',
                changedFields: [...Object.keys(data), ...(subsetChanged ? ['allocationParcels'] : [])],
                summary: `Updated a cost entry`,
            },
        });

        // As on create: `update`'s own `include` ran before the subset was
        // rewritten, so the response would echo the OLD denominator.
        if (subsetChanged) {
            return (await CostEntryRepository.getById(db, ctx, id)) ?? record;
        }
        return record;
    });

    return toDto(row);
}

/**
 * Reset the farm's cost register — every live entry soft-deleted at once
 * (agrent-ios #610, owner ruling 2026-11-15).
 *
 * ## Why a bulk route exists at all
 *
 * The phone's «Нулирай» would otherwise loop `DELETE /grain/costs/{id}` over
 * hundreds of rows, and a loop that fails in the middle leaves a HALF-reset
 * calculator — a state neither the farmer nor the next read can make sense of.
 * One `updateMany` in one transaction cannot do that.
 *
 * ## SOFT, and the invoice files are untouched
 *
 * Identical semantics to `deleteCostEntry`, which has never removed an
 * invoice: it stamps `deletedAt` and leaves `invoiceFileId` and the file
 * alone. The owner ruled the bulk form match it (2026-11-15), against a true
 * hard delete, so a mistaken reset is recoverable by clearing the column.
 *
 * That is worth stating because the PHONE's protection is a 5-second undo, and
 * a 5-second window is not what this repo asks for before irreversible
 * destruction — `docs/destructive-actions.md` reserves typed confirmation for
 * that class. Soft semantics are what make the short window proportionate.
 *
 * ## ADMIN, not WRITE
 *
 * `deleteCostEntry` asserts `assertCanWrite`, because removing one row you can
 * see is ordinary editing. Emptying the whole register is not, so this asserts
 * `assertCanAdmin` — OWNER and ADMIN only, which the owner specified and which
 * is deliberately stricter than its per-row sibling. An EDITOR keeps the
 * ability to delete entries one at a time.
 *
 * ## ONE audit row for the batch, naming the count
 *
 * Not N rows: the act was one decision, and N rows would bury it. A DOMAIN
 * verb rather than `DELETE`, because the row-level shape understates it —
 * `detailsJson.operation` is `'deleted'` for one entry and for all of them, so
 * the verb is the only field a SIEM filter can separate them on. That is the
 * rule CLAUDE.md states for `InventoryLot`'s blend.
 */
export async function resetCostRegister(
    ctx: RequestContext,
): Promise<{ deleted: number }> {
    assertCanAdmin(ctx);

    return runInTenantContext(ctx, async (db) => {
        const { count } = await CostEntryRepository.softDeleteAllForTenant(db, ctx);

        // Logged even when the count is ZERO. A reset that found nothing is
        // still a decision somebody took, and a trail that records only the
        // non-empty ones cannot answer "did anybody try".
        await logEvent(db, ctx, {
            action: 'COST_REGISTER_RESET',
            entityType: 'CostEntry',
            // No single entity — the act is about the register, and the tenant
            // is already the audit row's scope.
            entityId: ctx.tenantId,
            details: `Reset the cost register (${count} entries)`,
            detailsJson: {
                category: 'entity_lifecycle',
                entityName: 'CostEntry',
                operation: 'deleted',
                summary: 'Soft-deleted every live cost entry',
                count,
            },
        });

        return { deleted: count };
    });
}

export async function deleteCostEntry(ctx: RequestContext, id: string) {
    assertCanWrite(ctx);

    return runInTenantContext(ctx, async (db) => {
        const existing = await CostEntryRepository.getById(db, ctx, id);
        if (!existing) throw codedNotFound('COST_ENTRY_NOT_FOUND', 'That cost entry was not found.');

        await CostEntryRepository.softDelete(db, ctx, id);

        await logEvent(db, ctx, {
            action: 'DELETE',
            entityType: 'CostEntry',
            entityId: id,
            details: `Deleted cost entry ${id}`,
            detailsJson: {
                category: 'entity_lifecycle',
                entityName: 'CostEntry',
                operation: 'deleted',
                summary: `Deleted a cost entry`,
            },
        });

        return { id };
    });
}

/**
 * The cost entries attached to a SET of domain records, as a map keyed by
 * that domain's id.
 *
 * This is the seam every domain surface uses — rent on the lease page,
 * input costs on the product page, per-planting costs on the planting.
 * They REFLECT the register; none of them writes into it, and none writes
 * into its own ledger on a cost entry's behalf.
 *
 * ── Why a map, and why one query ────────────────────────────────────
 *
 * The caller has N domain rows on screen and wants each row's costs. The
 * obvious shape — ask per row — is exactly what the D1 guardrail bans: a
 * lease list of 200 would issue 200 queries. One batched `IN` read plus an
 * in-memory group is the same answer at one round trip, and `take` keeps
 * it bounded (D2 has zero headroom).
 *
 * Ids with no entries are ABSENT from the map rather than present with an
 * empty array — a caller writing `map.get(id) ?? []` gets the right
 * answer either way, and the absence keeps the payload proportional to
 * what actually exists.
 */
export async function listCostEntriesForDomain(
    ctx: RequestContext,
    link: 'plantingId' | 'seasonId' | 'locationId' | 'parcelId' | 'leaseId' | 'itemId',
    ids: readonly string[],
    opts: { take?: number } = {},
): Promise<Map<string, ReturnType<typeof toDomainDto>[]>> {
    assertCanRead(ctx);
    if (ids.length === 0) return new Map();

    const rows = await runInTenantContext(ctx, (db) =>
        CostEntryRepository.listByDomainIds(db, ctx, link, ids, opts.take ?? LIST_TAKE),
    );

    const out = new Map<string, ReturnType<typeof toDomainDto>[]>();
    for (const row of rows) {
        const key = row[link];
        if (key == null) continue; // the IN filter guarantees this, defensively.
        const bucket = out.get(key);
        if (bucket) bucket.push(toDomainDto(row));
        else out.set(key, [toDomainDto(row)]);
    }
    return out;
}

/**
 * The projection a domain page needs: enough to render a line and open
 * the entry, and nothing more. `description` is absent — it is encrypted
 * at rest and its only renderer is the write-gated edit form, so
 * broadcasting it onto every domain page would decrypt it into readers'
 * payloads for no one's benefit.
 */
function toDomainDto(row: {
    id: string;
    category: CostCategory;
    amount: Prisma.Decimal | number;
    currency: string;
    incurredOn: Date;
    supplier: string | null;
    invoiceFileId: string | null;
}) {
    return {
        id: row.id,
        category: row.category,
        amount: dec(row.amount) ?? 0,
        currency: row.currency,
        incurredOn: row.incurredOn,
        supplier: row.supplier,
        hasInvoice: row.invoiceFileId != null,
    };
}

/** The storage `domain` invoices are filed under. */
const INVOICE_DOMAIN = 'cost-invoice';

/**
 * Upload an invoice and attach it to a cost entry.
 *
 * ── Why this reproduces the pipeline instead of calling an endpoint ──
 *
 * There is no generic "upload bytes, get a FileRecord id" route in this
 * repo — every multipart route mints its `FileRecord` inline as part of
 * an entity-specific write. So "reuse the existing path" means reusing
 * the SHAPE: allowlist the client's claim cheaply, reconcile the MIME
 * against the actual signature, scan, write the bytes, then
 * `createPending` + `markStored` inside one transaction. `markStored` is
 * the only writer of `STORED` in the codebase, and leaving a record
 * PENDING is a trap — nothing else advances that state.
 *
 * ── No SHA-256 dedup here, deliberately ─────────────────────────────
 *
 * The evidence path dedups identical uploads onto one `FileRecord`. That
 * is right for evidence and wrong for invoices: the surviving record
 * keeps the FIRST uploader's `originalName`, so a second cost entry
 * uploading the same PDF would display someone else's filename against
 * its own invoice. An invoice's filename is part of how a farmer
 * recognises it. Two entries with the same document get two records.
 */
export async function uploadCostInvoice(
    ctx: RequestContext,
    costEntryId: string,
    file: File,
) {
    assertCanWrite(ctx);

    // The entry first: bytes for a cost that does not exist are never written.
    await runInTenantContext(ctx, async (db) => {
        const entry = await CostEntryRepository.getById(db, ctx, costEntryId);
        if (!entry) throw codedNotFound('COST_ENTRY_NOT_FOUND', 'That cost entry was not found.');
    });

    // Validate → key → buffer → sniff → write → scan, once, in
    // `@/lib/upload/ingest`. What stays here is the part that is genuinely
    // per-entity: minting the FileRecord inside the same transaction as the
    // CostEntry update, so a dropped connection cannot leave an invoice
    // stored and attached to nothing.
    const ingested = await ingestUploadedFile(ctx.tenantId, file, {
        domain: INVOICE_DOMAIN,
        fallbackName: 'invoice',
        component: 'cost-entry',
        // Kept and served through the download gate, never opened here.
        storeUnverified: true,
    });

    return recordingStoredObjects(ctx.tenantId, [ingested.pathKey], () => runInTenantContext(ctx, async (db) => {
        const entry = await CostEntryRepository.getById(db, ctx, costEntryId);
        if (!entry) throw codedNotFound('COST_ENTRY_NOT_FOUND', 'That cost entry was not found.');

        const fileRecord = await FileRepository.createPending(db, ctx, {
            pathKey: ingested.pathKey,
            originalName: ingested.originalName,
            mimeType: ingested.mimeType,
            sizeBytes: ingested.sizeBytes,
            sha256: ingested.sha256,
            storageProvider: ingested.storageProvider,
            bucket: ingested.bucket,
            domain: ingested.domain,
        });
        await FileRepository.markStored(db, ctx, fileRecord.id, ingested.scanStatus);

        const updated = await CostEntryRepository.update(db, ctx, costEntryId, {
            invoiceFileId: fileRecord.id,
        });

        await logEvent(db, ctx, {
            action: 'UPDATE',
            entityType: 'CostEntry',
            entityId: costEntryId,
            details: `Attached invoice to cost entry ${costEntryId}`,
            detailsJson: {
                category: 'entity_lifecycle',
                entityName: 'CostEntry',
                operation: 'updated',
                changedFields: ['invoiceFileId'],
                summary: 'Attached an invoice to a cost entry',
            },
        });

        return toDto(updated);
    }));
}

/**
 * Detach the invoice from a cost entry.
 *
 * The `FileRecord` SURVIVES — only the pointer is cleared. A cost entry
 * is a money record and its document may be referenced by an export or an
 * audit pack; deleting the bytes because someone corrected an attachment
 * would destroy evidence to fix a typo.
 */
export async function detachCostInvoice(ctx: RequestContext, costEntryId: string) {
    assertCanWrite(ctx);

    return runInTenantContext(ctx, async (db) => {
        const entry = await CostEntryRepository.getById(db, ctx, costEntryId);
        if (!entry) throw codedNotFound('COST_ENTRY_NOT_FOUND', 'That cost entry was not found.');

        const updated = await CostEntryRepository.update(db, ctx, costEntryId, {
            invoiceFileId: null,
        });

        await logEvent(db, ctx, {
            action: 'UPDATE',
            entityType: 'CostEntry',
            entityId: costEntryId,
            details: `Detached invoice from cost entry ${costEntryId}`,
            detailsJson: {
                category: 'entity_lifecycle',
                entityName: 'CostEntry',
                operation: 'updated',
                changedFields: ['invoiceFileId'],
                summary: 'Detached an invoice from a cost entry',
            },
        });

        return toDto(updated);
    });
}
