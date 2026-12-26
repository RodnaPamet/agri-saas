import { Prisma, type CostCategory } from '@prisma/client';
import { PrismaTx } from '@/lib/db-context';
import { RequestContext } from '../types';
import { MAX_ALLOCATION_PARCELS } from '../schemas/grain.schemas';

/**
 * CostEntry repository — the cost register behind `/grain/costs`
 * (enterprise-grain, GRAIN module). Tenant-scoped CRUD with explicit soft
 * delete via `deletedAt` / `deletedByUserId`, since CostEntry is not in
 * `SOFT_DELETE_MODELS`.
 *
 * Every method takes the caller's RLS-bound `PrismaTx` and re-asserts the
 * tenant filter in the `where` clause — defence in depth over RLS, per
 * CLAUDE.md's "Multi-Tenant Isolation" contract.
 *
 * EVERY read here is bounded. The D2 guardrail's unbounded-`findMany`
 * budget is 40 and the live count is exactly 40 — there is no headroom, so
 * an unbounded read added here fails CI on the first commit rather than
 * accumulating quietly.
 */

export interface CostEntryFilters {
    categories?: CostCategory[];
    plantingIds?: string[];
    seasonIds?: string[];
    locationIds?: string[];
    parcelIds?: string[];
    leaseIds?: string[];
    itemIds?: string[];
    /**
     * Free-text search over `supplier` + `currency`. Deliberately EXCLUDES
     * `description` — it is encrypted at rest (Epic B manifest), so a
     * `contains` over it would match ciphertext and never the farmer's
     * search term. `supplier` is searchable precisely BECAUSE it was left
     * out of that manifest; see the column's schema comment.
     */
    q?: string;
    /**
     * Inclusive `incurredOn` window, both bounds optional. The route builds
     * it with `parseDateRangeParam`, which anchors both ends in UTC and
     * widens `to` to end-of-day — `incurredOn` is a DateTime, so a
     * same-day window whose upper bound was left at midnight would match
     * nothing at all.
     */
    incurredFrom?: Date;
    incurredTo?: Date;
}

/** Relations every read needs for display. */
const COST_INCLUDE = {
    planting: {
        select: { id: true, successionNumber: true, cropPlan: { select: { name: true } } },
    },
    season: { select: { id: true, name: true } },
    location: { select: { id: true, name: true } },
    parcel: { select: { id: true, name: true } },
    item: { select: { id: true, name: true, category: true } },
    invoiceFile: { select: { id: true, originalName: true, mimeType: true, sizeBytes: true } },
    /**
     * The PARCEL_SUBSET denominator, so the edit form can prefill what was
     * chosen. `take` matches `MAX_ALLOCATION_PARCELS`, the cap the write
     * schema enforces — equal by design, so a subset written through the
     * API can never come back shorter than it went in. A shorter list is a
     * smaller allocation denominator, which would move money silently.
     */
    allocationParcels: { select: { parcelId: true }, take: MAX_ALLOCATION_PARCELS },
} satisfies Prisma.CostEntryInclude;

/**
 * The LIST projection — every scalar EXCEPT `description`.
 *
 * An explicit allowlist rather than an omit, mirroring
 * `PAYROLL_LIST_SELECT`: a column added later should default to NOT being
 * broadcast. `description` is commercial free text, encrypted at rest, and
 * its only renderer is the write-gated edit form — broadcasting it on the
 * list would decrypt it into every reader's RSC payload, including READERs
 * who can never open that form.
 */
const COST_LIST_SELECT = {
    id: true,
    category: true,
    amount: true,
    currency: true,
    incurredOn: true,
    supplier: true,
    invoiceFileId: true,
    plantingId: true,
    seasonId: true,
    locationId: true,
    parcelId: true,
    leaseId: true,
    itemId: true,
    allocationBasis: true,
    commodityCanonical: true,
    createdByUserId: true,
    createdAt: true,
    updatedAt: true,
    ...COST_INCLUDE,
} satisfies Prisma.CostEntrySelect;

function buildSearchWhere(q: string): Prisma.CostEntryWhereInput {
    const term = q.trim();
    if (!term) return {};
    return {
        OR: [
            { supplier: { contains: term, mode: 'insensitive' } },
            { currency: { contains: term, mode: 'insensitive' } },
        ],
    };
}

export class CostEntryRepository {
    static buildWhere(ctx: RequestContext, filters?: CostEntryFilters): Prisma.CostEntryWhereInput {
        return {
            tenantId: ctx.tenantId,
            deletedAt: null,
            ...(filters?.categories?.length ? { category: { in: filters.categories } } : {}),
            ...(filters?.plantingIds?.length ? { plantingId: { in: filters.plantingIds } } : {}),
            ...(filters?.seasonIds?.length ? { seasonId: { in: filters.seasonIds } } : {}),
            ...(filters?.locationIds?.length ? { locationId: { in: filters.locationIds } } : {}),
            ...(filters?.parcelIds?.length ? { parcelId: { in: filters.parcelIds } } : {}),
            ...(filters?.leaseIds?.length ? { leaseId: { in: filters.leaseIds } } : {}),
            ...(filters?.itemIds?.length ? { itemId: { in: filters.itemIds } } : {}),
            // Guarded on having a bound: `{ incurredOn: {} }` is legal Prisma
            // and matches everything, but it makes a cleared facet look like
            // an applied one in a logged query.
            ...(filters?.incurredFrom || filters?.incurredTo
                ? {
                      incurredOn: {
                          ...(filters.incurredFrom ? { gte: filters.incurredFrom } : {}),
                          ...(filters.incurredTo ? { lte: filters.incurredTo } : {}),
                      },
                  }
                : {}),
            ...(filters?.q ? buildSearchWhere(filters.q) : {}),
        };
    }

    static async list(
        db: PrismaTx,
        ctx: RequestContext,
        filters: CostEntryFilters | undefined,
        take: number,
    ) {
        return db.costEntry.findMany({
            where: this.buildWhere(ctx, filters),
            // `id` breaks the tie: `incurredOn` is a DATE, so a day with
            // several entries has no total order without it, and a capped
            // read would return a different subset on each refresh.
            orderBy: [{ incurredOn: 'desc' }, { id: 'desc' }],
            select: COST_LIST_SELECT,
            take,
        });
    }

    /** The amounts recorded on these days, to tell a paper read a second time (#3899). */
    static async amountsOnDays(db: PrismaTx, ctx: RequestContext, days: readonly string[]) {
        if (days.length === 0) return [];
        const at = days.map((day) => Date.parse(`${day}T00:00:00.000Z`));
        const dayMs = 24 * 60 * 60 * 1000;
        const rows = await db.costEntry.findMany({
            where: {
                tenantId: ctx.tenantId,
                deletedAt: null,
                OR: at.map((from) => ({ incurredOn: { gte: new Date(from), lt: new Date(from + dayMs) } })),
            },
            select: { incurredOn: true, amount: true },
            orderBy: [{ incurredOn: 'desc' }, { id: 'desc' }],
            take: 1000,
        });
        return rows.map((row) => ({ day: row.incurredOn.toISOString().slice(0, 10), amount: Number(row.amount) }));
    }

    static async count(db: PrismaTx, ctx: RequestContext, filters?: CostEntryFilters) {
        return db.costEntry.count({ where: this.buildWhere(ctx, filters) });
    }

    static async getById(db: PrismaTx, ctx: RequestContext, id: string) {
        return db.costEntry.findFirst({
            where: { id, tenantId: ctx.tenantId, deletedAt: null },
            include: COST_INCLUDE,
        });
    }

    /**
     * Every entry in a set of categories, for the calculator's cost and
     * cash-out figures. ONE batched read — the caller reduces in memory.
     */
    static async listByCategories(
        db: PrismaTx,
        ctx: RequestContext,
        categories: readonly CostCategory[],
        take: number,
    ) {
        if (categories.length === 0) return [];
        return db.costEntry.findMany({
            where: {
                tenantId: ctx.tenantId,
                deletedAt: null,
                category: { in: [...categories] },
            },
            orderBy: [{ id: 'asc' }],
            select: {
                id: true,
                category: true,
                amount: true,
                currency: true,
                plantingId: true,
                seasonId: true,
            },
            take,
        });
    }

    /**
     * Entries linked to a SET of domain ids, in ONE read.
     *
     * This is the shape every domain page uses — rent on the lease
     * surface, input costs on the product surface. The alternative, a read
     * per row, is what D1 bans: a lease list of 200 would issue 200
     * queries. The caller builds an in-memory map from the result.
     */
    static async listByDomainIds(
        db: PrismaTx,
        ctx: RequestContext,
        link: 'plantingId' | 'seasonId' | 'locationId' | 'parcelId' | 'leaseId' | 'itemId',
        ids: readonly string[],
        take: number,
    ) {
        if (ids.length === 0) return [];
        return db.costEntry.findMany({
            where: {
                tenantId: ctx.tenantId,
                deletedAt: null,
                [link]: { in: [...ids] },
            },
            orderBy: [{ incurredOn: 'desc' }, { id: 'desc' }],
            select: {
                id: true,
                category: true,
                amount: true,
                currency: true,
                incurredOn: true,
                supplier: true,
                invoiceFileId: true,
                plantingId: true,
                seasonId: true,
                locationId: true,
                parcelId: true,
                leaseId: true,
                itemId: true,
            },
            take,
        });
    }


    /**
     * The row a previous attempt at this same logical write already created,
     * or null. Keyed on the UNIQUE (tenantId, clientMutationId), so a replay
     * returns the original instead of minting a second financial record.
     * Deleted since or not: the deleted row still holds the key, so a new one
     * could not be written under it, and a retry must not undo a deletion.
     */
    static async findByClientMutationId(db: PrismaTx, ctx: RequestContext, clientMutationId: string) {
        return db.costEntry.findFirst({
            where: { tenantId: ctx.tenantId, clientMutationId },
            // COST_INCLUDE, because the caller feeds this to the same `toDto`
            // as the create path. Without the relations the replay answer is a
            // DIFFERENT SHAPE from the first attempt — and the replay is the
            // path that only runs when the connection is bad, so the odd shape
            // lands exactly where it is least likely to be noticed.
            include: COST_INCLUDE,
        });
    }
    /**
     * Replay lookup for a BATCH, by EXACT derived keys (#1524).
     *
     * `in`, never `startsWith`. A prefix lookup makes batch key `abc` match the
     * lines of batch key `abc:1` — and outbox item ids routinely share a
     * prefix, so the collision appears precisely for the clients this dedupe
     * exists to serve. The caller recomputes the derived keys from the payload
     * and passes them, so the read can be exact.
     *
     * The order is NOT line order and the caller must not treat it as such.
     * Derived keys end `:0`, `:1`, … `:10`, which sort LEXICOGRAPHICALLY — so
     * `:10` lands between `:1` and `:2`. I wrote `orderBy: clientMutationId`
     * here first and claimed it gave line order; it does for nine lines and
     * silently does not for ten, which is the batch size the phone actually
     * sends. A client pairing rows positionally would then show a figure
     * against the wrong line.
     *
     * `orderBy` is kept only for DETERMINISM — a `take`-bounded read with no
     * order is the planner's choice and can differ between calls. The caller
     * holds the authoritative order (it computed the keys) and maps by key.
     *
     * Deleted lines are included, as in `findByClientMutationId`: without them
     * a sheet that lost one line would look like a sheet never recorded.
     */
    static async findByClientMutationIds(
        db: PrismaTx,
        ctx: RequestContext,
        clientMutationIds: readonly string[],
    ) {
        if (clientMutationIds.length === 0) return [];
        return db.costEntry.findMany({
            where: {
                tenantId: ctx.tenantId,
                clientMutationId: { in: [...clientMutationIds] },
            },
            include: COST_INCLUDE,
            orderBy: { clientMutationId: 'asc' },
            take: clientMutationIds.length,
        });
    }

    static async create(
        db: PrismaTx,
        ctx: RequestContext,
        data: Omit<Prisma.CostEntryUncheckedCreateInput, 'tenantId'>,
    ) {
        return db.costEntry.create({
            data: { ...data, tenantId: ctx.tenantId },
            include: COST_INCLUDE,
        });
    }

    /**
     * `where: { id }` only. The tenant check is the caller's job (the usecase runs `getById`, which
     * IS tenant-filtered, before calling this), so a foreign id never
     * reaches here; RLS is the hard backstop underneath both.
     */
    static async update(
        db: PrismaTx,
        _ctx: RequestContext,
        id: string,
        data: Prisma.CostEntryUncheckedUpdateInput,
    ) {
        return db.costEntry.update({ where: { id }, data, include: COST_INCLUDE });
    }

    /**
     * Replace an entry's chosen parcels wholesale.
     *
     * Delete-then-insert rather than a diff, because this set IS the
     * allocation denominator: a partial failure that leaves a stale row
     * behind re-weights a historical cost, and "the subset is exactly what
     * was submitted" is a property the caller's transaction can then
     * guarantee outright. Two statements, no read, no loop.
     *
     * `createMany` is one INSERT — a `create` per parcel inside a loop is
     * what the D1 guardrail bans, and 200 of them would be 200 round
     * trips inside one transaction.
     */
    static async replaceAllocationParcels(
        db: PrismaTx,
        ctx: RequestContext,
        costEntryId: string,
        parcelIds: readonly string[],
    ) {
        await db.costEntryAllocationParcel.deleteMany({
            where: { tenantId: ctx.tenantId, costEntryId },
        });
        if (parcelIds.length === 0) return;
        await db.costEntryAllocationParcel.createMany({
            data: parcelIds.map((parcelId) => ({
                tenantId: ctx.tenantId,
                costEntryId,
                parcelId,
            })),
            skipDuplicates: true,
        });
    }

    /** Soft delete — CostEntry is not in SOFT_DELETE_MODELS. */
    static async softDelete(db: PrismaTx, ctx: RequestContext, id: string) {
        return db.costEntry.update({
            where: { id },
            data: { deletedAt: new Date(), deletedByUserId: ctx.userId ?? null },
            select: { id: true },
        });
    }

    /**
     * Soft-delete EVERY live cost entry for the tenant — the calculator reset
     * (agrent-ios #610, owner ruling 2026-11-15).
     *
     * ONE statement, so it cannot stop halfway. That is the whole reason the
     * route exists: looping the per-row delete from a phone over hundreds of
     * rows can fail in the middle and leave a half-reset calculator, which is
     * worse than either outcome.
     *
     * `deletedAt: null` in the `where` is not decoration — without it a repeat
     * reset would re-stamp rows already deleted, moving a timestamp somebody
     * may be reading as "when was this removed", and the returned count would
     * claim to have deleted rows it only touched again.
     *
     * Invoice files are left ALONE, matching `softDelete` above. The single
     * delete has never removed them, and the owner's ruling is that the bulk
     * form matches it — so a mistaken reset is recoverable by clearing the
     * column, and nothing irreversible happens.
     *
     * The tenant bound comes from `runInTenantContext`'s RLS, as everywhere
     * else here; `tenantId` is written into the clause as well, which is the
     * defence-in-depth the repository layer applies to every query.
     */
    static async softDeleteAllForTenant(db: PrismaTx, ctx: RequestContext) {
        return db.costEntry.updateMany({
            where: { tenantId: ctx.tenantId, deletedAt: null },
            data: { deletedAt: new Date(), deletedByUserId: ctx.userId ?? null },
        });
    }
}
