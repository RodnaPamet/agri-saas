import { Prisma } from '@prisma/client';
import { PrismaTx } from '@/lib/db-context';
import { RequestContext } from '../types';
import { buildCursorWhere, CURSOR_ORDER_BY, computePageInfo, clampLimit } from '@/lib/pagination';
import type { PaginatedResponse } from '@/lib/dto/pagination';
import { TRACE_LEVEL_LINK_CAP } from '@/lib/inventory/trace-walk';

/** Most DERIVATION parents one harvest auto-links from its field (#3504). */
export const HARVEST_DERIVATION_PARENT_CAP = 500;

/** Shared include for the lot list projections (list + paginated). */
const LOT_LIST_INCLUDE = {
    item: { select: { id: true, name: true, category: true, reorderLevel: true } },
    unit: { select: { id: true, symbol: true, name: true } },
    location: { select: { id: true, name: true } },
} satisfies Prisma.InventoryLotInclude;

/**
 * InventoryLot repository — all reads/writes tenant-scoped. The ledger
 * itself (StockTransaction) is written ONLY through
 * `src/lib/inventory/stock-ledger.ts`; this repository owns the lot
 * rows + read projections, never a direct StockTransaction write.
 */
export class InventoryRepository {
    /** List a tenant's lots (newest first), with item + unit for display. */
    static async listLots(
        db: PrismaTx,
        ctx: RequestContext,
        opts: { itemId?: string; take?: number } = {},
    ) {
        return db.inventoryLot.findMany({
            where: {
                tenantId: ctx.tenantId,
                deletedAt: null,
                ...(opts.itemId ? { itemId: opts.itemId } : {}),
            },
            include: LOT_LIST_INCLUDE,
            orderBy: [{ createdAt: 'desc' }],
            take: opts.take ?? 200,
        });
    }

    /**
     * Cursor-paginated lots (mirrors LocationRepository.listPaginated): a
     * stable (createdAt, id) cursor + a `limit+1` over-fetch to detect the
     * next page. Backs the inventory-traceability list on large fields
     * (10k+ lots) where the unbounded `listLots` take would be unsafe.
     */
    static async listLotsPaginated(
        db: PrismaTx,
        ctx: RequestContext,
        params: { limit?: number; cursor?: string; itemId?: string },
    ): Promise<PaginatedResponse<unknown>> {
        const limit = clampLimit(params.limit);
        const where: Prisma.InventoryLotWhereInput = {
            tenantId: ctx.tenantId,
            deletedAt: null,
            ...(params.itemId ? { itemId: params.itemId } : {}),
        };
        const cursorWhere = buildCursorWhere(params.cursor);
        if (cursorWhere) {
            where.AND = [cursorWhere as Prisma.InventoryLotWhereInput];
        }
        const items = await db.inventoryLot.findMany({
            where,
            orderBy: CURSOR_ORDER_BY,
            take: limit + 1,
            include: LOT_LIST_INCLUDE,
        });
        const { trimmedItems, nextCursor, hasNextPage } = computePageInfo(items, limit);
        return { items: trimmedItems, pageInfo: { nextCursor, hasNextPage } };
    }

    /** A single lot with its recent ledger (most-recent first). */
    static async getLot(db: PrismaTx, ctx: RequestContext, id: string) {
        return db.inventoryLot.findFirst({
            where: { id, tenantId: ctx.tenantId, deletedAt: null },
            include: {
                item: { select: { id: true, name: true, category: true } },
                unit: { select: { id: true, symbol: true, name: true } },
                location: { select: { id: true, name: true } },
            },
        });
    }

    /** The ledger rows for one lot (read projection, bounded). */
    static async lotLedger(db: PrismaTx, ctx: RequestContext, lotId: string, take = 100) {
        return db.stockTransaction.findMany({
            where: { tenantId: ctx.tenantId, lotId },
            include: {
                unit: { select: { symbol: true } },
                actor: { select: { id: true, name: true } },
            },
            orderBy: [{ occurredAt: 'desc' }, { createdAt: 'desc' }],
            take: take,
        });
    }

    /**
     * Cursor-paginated ledger for a lot — orders by (createdAt, id), the
     * canonical append / hash-chain order and the stable cursor key. Backs
     * the `/ledger` endpoint so a high-volume lot's full history pages
     * instead of being capped at the getLot inline first page. The
     * `[tenantId, lotId, createdAt]` index (perf-scale migration) serves
     * exactly this filter+sort.
     */
    static async lotLedgerPage(
        db: PrismaTx,
        ctx: RequestContext,
        lotId: string,
        params: { limit?: number; cursor?: string },
    ): Promise<PaginatedResponse<unknown>> {
        const limit = clampLimit(params.limit);
        const where: Prisma.StockTransactionWhereInput = { tenantId: ctx.tenantId, lotId };
        const cursorWhere = buildCursorWhere(params.cursor);
        if (cursorWhere) {
            where.AND = [cursorWhere as Prisma.StockTransactionWhereInput];
        }
        const items = await db.stockTransaction.findMany({
            where,
            orderBy: CURSOR_ORDER_BY,
            take: limit + 1,
            include: {
                unit: { select: { symbol: true } },
                actor: { select: { id: true, name: true } },
            },
        });
        const { trimmedItems, nextCursor, hasNextPage } = computePageInfo(items, limit);
        return { items: trimmedItems, pageInfo: { nextCursor, hasNextPage } };
    }

    /** Validate + fetch an item the lot/consumption will reference. */
    static async getItem(db: PrismaTx, ctx: RequestContext, itemId: string) {
        return db.item.findFirst({
            where: { id: itemId, tenantId: ctx.tenantId, deletedAt: null },
            select: {
                id: true,
                name: true,
                category: true,
                defaultUnitId: true,
                reorderLevel: true,
                defaultUnit: { select: { id: true, key: true, symbol: true } },
            },
        });
    }

    /** Create a lot row (stock is added separately via a RECEIPT ledger entry). */
    static async createLot(
        db: PrismaTx,
        ctx: RequestContext,
        input: {
            itemId: string;
            lotCode: string;
            unitId: string;
            locationId?: string | null;
            expiresAt?: Date | null;
            receivedAt?: Date | null;
            unitCostAmount?: number | null;
            unitCostCurrency?: string | null;
            attributesJson?: Prisma.InputJsonValue;
            clientMutationId?: string | null;
            requestDigest?: string | null;
        },
    ) {
        return db.inventoryLot.create({
            data: {
                tenantId: ctx.tenantId,
                itemId: input.itemId,
                lotCode: input.lotCode,
                unitId: input.unitId,
                locationId: input.locationId ?? null,
                expiresAt: input.expiresAt ?? null,
                receivedAt: input.receivedAt ?? null,
                unitCostAmount: input.unitCostAmount ?? null,
                unitCostCurrency: input.unitCostCurrency ?? null,
                ...(input.clientMutationId ? { clientMutationId: input.clientMutationId } : {}),
                ...(input.requestDigest ? { requestDigest: input.requestDigest } : {}),
                ...(input.attributesJson !== undefined ? { attributesJson: input.attributesJson } : {}),
            },
            select: { id: true, lotCode: true, unitId: true },
        });
    }

    /**
     * Write where a lot sits and what it cost — the two facts about it that are
     * not a movement.
     *
     * The type names exactly those columns and NOTHING else — deliberately. The
     * inventory module is single-writer: `quantityOnHand` is a denormalised
     * ledger sum refreshed only by the ledger writer, so a correction here must
     * not go near it. That is also why this is a lot-row update rather than
     * ledger transactions: no stock is created, consumed or moved between
     * items, and the cost of what was already posted stays as posted.
     */
    static async updateLot(
        db: PrismaTx,
        ctx: RequestContext,
        lotId: string,
        data: {
            locationId?: string | null;
            unitCostAmount?: number | null;
            unitCostCurrency?: string | null;
        },
    ) {
        const res = await db.inventoryLot.updateMany({
            where: { id: lotId, tenantId: ctx.tenantId, deletedAt: null },
            data,
        });
        return res.count;
    }

    /**
     * The lot codes a product already carries that start with `prefix`,
     * including those of removed lots — the unique index counts them too.
     */
    static async lotCodesStartingWith(
        db: PrismaTx,
        ctx: RequestContext,
        itemId: string,
        prefix: string,
    ): Promise<string[]> {
        const rows = await db.inventoryLot.findMany({
            where: { tenantId: ctx.tenantId, itemId, lotCode: { startsWith: prefix } },
            select: { lotCode: true },
            orderBy: { createdAt: 'desc' },
            take: 1000,
        });
        return rows.map((r) => r.lotCode);
    }

    /**
     * What a product has on hand, per unit its lots are kept in: the ledger sum
     * over its live, non-sample lots. `before` stops at the movements posted
     * earlier than that instant — the ledger stamps `createdAt` strictly
     * increasing under its lock, so "before this receipt" is exact.
     */
    static async onHandByUnit(
        db: PrismaTx,
        ctx: RequestContext,
        itemId: string,
        before?: Date,
    ): Promise<Array<{ unitKey: string; unitId: string; quantity: Prisma.Decimal }>> {
        const sums = await db.stockTransaction.groupBy({
            by: ['unitId'],
            where: {
                tenantId: ctx.tenantId,
                lot: { is: { itemId, deletedAt: null, isSampleData: false } },
                ...(before ? { createdAt: { lt: before } } : {}),
            },
            _sum: { quantityDelta: true },
        });
        if (sums.length === 0) return [];
        const units = await db.unit.findMany({
            where: { id: { in: sums.map((s) => s.unitId) } },
            select: { id: true, key: true },
        });
        const keyOf = new Map(units.map((u) => [u.id, u.key]));
        return sums.map((s) => ({
            unitId: s.unitId,
            unitKey: keyOf.get(s.unitId) ?? '',
            quantity: s._sum.quantityDelta ?? new Prisma.Decimal(0),
        }));
    }

    /**
     * Archive a lot that came into being only through a harvest entry that is
     * being deleted, once its stock has been taken back.
     *
     * The code is RELEASED with it. `(tenantId, itemId, lotCode)` is unique
     * over archived rows too, so otherwise the farmer who deletes a harvest
     * typed wrong and records it again under the same code would be refused.
     * The lot id in the archived code keeps it unique and says what it was.
     */
    static async archiveWithdrawnLot(db: PrismaTx, ctx: RequestContext, lot: { id: string; lotCode: string }) {
        const res = await db.inventoryLot.updateMany({
            where: { id: lot.id, tenantId: ctx.tenantId, deletedAt: null },
            data: {
                deletedAt: new Date(),
                deletedByUserId: ctx.userId ?? null,
                lotCode: `${lot.lotCode}#${lot.id}`,
            },
        });
        return res.count;
    }

    /**
     * First-Expiry-First-Out lot selection for an item: the non-deleted
     * lot with stock on hand whose contents expire soonest. Used by the
     * spray-completion CONSUMPTION path to pick which lot to draw from.
     * Returns null when the item has no lot with positive stock.
     */
    static async getFefoLot(db: PrismaTx, ctx: RequestContext, itemId: string) {
        return db.inventoryLot.findFirst({
            where: {
                tenantId: ctx.tenantId,
                itemId,
                deletedAt: null,
                quantityOnHand: { gt: 0 },
            },
            orderBy: [
                { expiresAt: { sort: 'asc', nulls: 'last' } },
                { receivedAt: { sort: 'asc', nulls: 'last' } },
                { createdAt: 'asc' },
            ],
            // unitCostAmount / unitCostCurrency are selected because the
            // CONSUMPTION that follows this lookup VALUES the draw-down —
            // without them `StockTransaction.costAmount` was always null and
            // every input cost in the product reported as zero. The column
            // was written at lot creation and read by nothing.
            select: {
                id: true,
                unitId: true,
                // The key is what the draw-down is converted INTO: a lot keeps
                // the unit it was opened in, which need not be the product's.
                unit: { select: { key: true } },
                lotCode: true,
                quantityOnHand: true,
                unitCostAmount: true,
                unitCostCurrency: true,
            },
        });
    }

    // ─── Lot genealogy + traceability (Phase 1 follow-up) ───────────

    /**
     * Batch-hydrate lots by id for the traceability walk — one query for
     * a whole BFS level (never a per-node read). `attributesJson` carries
     * `harvestedFromParcelId` for HARVEST_IN lots. Archived lots are left out,
     * so a trace that starts from one answers LOT_NOT_FOUND, as the lot does.
     */
    static async getLotsByIds(db: PrismaTx, ctx: RequestContext, ids: string[]) {
        if (ids.length === 0) return [];
        return db.inventoryLot.findMany({ // guardrail-allow: unbounded — bounded by the id:{in} BFS frontier (≤ TRACE_MAX_DEPTH × TRACE_LEVEL_LINK_CAP)
            where: { tenantId: ctx.tenantId, id: { in: ids }, deletedAt: null },
            select: {
                id: true,
                lotCode: true,
                quantityOnHand: true,
                attributesJson: true,
                receivedAt: true,
                item: { select: { id: true, name: true, category: true } },
                unit: { select: { id: true, symbol: true } },
            },
        });
    }

    /**
     * Genealogy edges INTO a set of child lots (one BFS level up).
     *
     * Ordered by link id, so a read cut at `take` keeps the same links every
     * time. Prisma 7 already adds `ORDER BY id ASC` to a `take` read that
     * declares no order (measured in the generated SQL); the order is spelled
     * out so the walk's determinism does not rest on that implicit behaviour.
     * The caller passes one more than it will use, so a cap is a fact it
     * observes (a row past the cap came back) rather than one it cannot tell
     * from a graph that happens to be exactly that wide.
     *
     * An archived lot is not a neighbour. The links are append-only, so they
     * stay when a deleted harvest archives its lot (`archiveWithdrawnLot`) or
     * the sample data is cleared, and would lead a recall to grain that was
     * never there. Left out HERE and in the two probes below rather than from
     * the result, so the nodes, the edges and the completeness all agree.
     */
    static async listParentLinks(
        db: PrismaTx,
        ctx: RequestContext,
        childLotIds: string[],
        take: number = TRACE_LEVEL_LINK_CAP,
    ) {
        if (childLotIds.length === 0) return [];
        return db.lotLink.findMany({
            where: { tenantId: ctx.tenantId, childLotId: { in: childLotIds }, parentLot: { deletedAt: null } },
            select: { id: true, parentLotId: true, childLotId: true, type: true, logEntryId: true },
            orderBy: { id: 'asc' },
            take,
        });
    }

    /** Genealogy edges OUT of a set of parent lots (one BFS level down). Same order and cap as `listParentLinks`. */
    static async listChildLinks(
        db: PrismaTx,
        ctx: RequestContext,
        parentLotIds: string[],
        take: number = TRACE_LEVEL_LINK_CAP,
    ) {
        if (parentLotIds.length === 0) return [];
        return db.lotLink.findMany({
            where: { tenantId: ctx.tenantId, parentLotId: { in: parentLotIds }, childLot: { deletedAt: null } },
            select: { id: true, parentLotId: true, childLotId: true, type: true, logEntryId: true },
            orderBy: { id: 'asc' },
            take,
        });
    }

    /**
     * Does any lot in `childLotIds` have a parent OUTSIDE `visitedLotIds`?
     * The depth-bound probe of the trace walk: one batched existence read
     * over the whole final frontier, never one per lot. A frontier whose
     * parents were all visited already is not a hidden continuation.
     */
    static async hasUnvisitedParent(
        db: PrismaTx,
        ctx: RequestContext,
        childLotIds: string[],
        visitedLotIds: string[],
    ): Promise<boolean> {
        if (childLotIds.length === 0) return false;
        const row = await db.lotLink.findFirst({
            where: {
                tenantId: ctx.tenantId,
                childLotId: { in: childLotIds },
                parentLotId: { notIn: visitedLotIds },
                parentLot: { deletedAt: null },
            },
            select: { id: true },
        });
        return row !== null;
    }

    /** `hasUnvisitedParent`, downward: any child of `parentLotIds` outside `visitedLotIds`? */
    static async hasUnvisitedChild(
        db: PrismaTx,
        ctx: RequestContext,
        parentLotIds: string[],
        visitedLotIds: string[],
    ): Promise<boolean> {
        if (parentLotIds.length === 0) return false;
        const row = await db.lotLink.findFirst({
            where: {
                tenantId: ctx.tenantId,
                parentLotId: { in: parentLotIds },
                childLotId: { notIn: visitedLotIds },
                childLot: { deletedAt: null },
            },
            select: { id: true },
        });
        return row !== null;
    }

    /**
     * The fields (parcels) a set of lots was CONSUMED on — walks the ledger's
     * entry → operation line → parcel chain. One query for all lots; the
     * caller groups by `lotId` in memory.
     *
     * One row per (lot, entry), NETTED: a consumption that was taken back in
     * full left nothing on the field, so it is not a field the lot touched.
     * The joins are inner on purpose. An entry that no longer exists names no
     * parcel, and what it consumed has been returned
     * (`usecases/stock-consumption.ts`).
     *
     * Raw SQL because `StockTransaction.logEntryId` is a plain column with no
     * relation to walk — see its comment in inventory.prisma.
     */
    static async findConsumptionParcels(
        db: PrismaTx,
        ctx: RequestContext,
        lotIds: string[],
    ): Promise<Array<{ lotId: string; parcelId: string; parcelName: string }>> {
        if (lotIds.length === 0) return [];
        return db.$queryRaw<Array<{ lotId: string; parcelId: string; parcelName: string }>>(Prisma.sql`
            SELECT st."lotId"   AS "lotId",
                   p."id"       AS "parcelId",
                   p."name"     AS "parcelName"
              FROM "StockTransaction" st
              JOIN "LogEntry" le ON le."id" = st."logEntryId" AND le."tenantId" = st."tenantId"
              JOIN "OperationParcel" op ON op."id" = le."operationParcelId" AND op."tenantId" = st."tenantId"
              JOIN "Parcel" p ON p."id" = op."parcelId" AND p."tenantId" = st."tenantId"
             WHERE st."tenantId" = ${ctx.tenantId}
               AND st."type" = 'CONSUMPTION'
               AND st."lotId" IN (${Prisma.join(lotIds)})
             GROUP BY st."lotId", le."id", p."id"
            HAVING SUM(st."quantityDelta") < 0
             ORDER BY MAX(st."occurredAt") DESC, le."id" DESC
             LIMIT 500
        `);
    }

    /**
     * The input lots a harvest from `parcelId` derives from — the DERIVATION
     * parents `recordHarvestLot` links (#3504, owner decision 2026-12-13).
     *
     * A harvest derives from the lots CONSUMED on that field SINCE THE FIELD'S
     * PREVIOUS HARVEST, not from every input the field ever received. Before
     * this window existed, season 1's seed became a parent of season 2's
     * grain, and of every harvest after it.
     *
     * Times are the journal entries' `occurredAt` — when the treatment and the
     * harvest HAPPENED, which is what a season is. `StockTransaction.occurredAt`
     * is the moment the movement was POSTED (neither the spray path nor the
     * harvest path passes one), so a harvest typed in December for an August
     * cut would otherwise claim October's sprays for the next crop. The entry
     * is joined, so a movement whose entry was DELETED is not read at all.
     *
     * Movements are NETTED per entry on both sides. A consumption taken back
     * in full is no input of this harvest, and a harvest taken back in full is
     * no season boundary: a LotLink is append-only, so a parent linked from a
     * withdrawn spray could never be unlinked again.
     *
     * Boundary, with H this harvest's instant and P the previous one's:
     *   · previous harvest = the newest HARVEST_IN from this field whose entry
     *     occurred STRICTLY before H, this harvest's own entry excluded (two
     *     lots recorded from one cut at the same instant share their parents);
     *   · a consumption belongs to this harvest when P < occurredAt <= H — one
     *     at the same instant as H is this harvest's, one at exactly P is the
     *     previous harvest's;
     *   · no previous harvest: everything consumed on the field up to H.
     *
     * "From this field" for a HARVEST_IN is EITHER arm: the lot's
     * `attributesJson.harvestedFromParcelId`, or the entry's operation line on
     * the field. The first is the only place the product records a harvest's
     * field today — `journal.createLogEntry` copies `operationParcelId` from
     * the request, and neither the web journal modal nor the harvest payload
     * sets it — so the indexed `operationParcel` arm alone would find no
     * previous harvest and leave the window unbounded. The JSON arm is a
     * filter on the joined lot of rows the `(tenantId, type, occurredAt)`
     * index already narrowed to this farm's HARVEST_IN movements, one per
     * harvest. A harvest recorded with the INVENTORY module off minted no
     * HARVEST_IN and so bounds nothing.
     *
     * Two queries for the whole harvest, never one per lot. Bounded at
     * `HARVEST_DERIVATION_PARENT_CAP` distinct lots, read one past it so a cut
     * is a fact (`truncated`) rather than a silence. The order keeps the lots
     * consumed closest to the harvest.
     */
    static async findInputLotsConsumedOnParcel(
        db: PrismaTx,
        ctx: RequestContext,
        input: { parcelId: string; harvestedAt: Date; logEntryId: string },
    ): Promise<{ lotIds: string[]; truncated: boolean; previousHarvestAt: Date | null }> {
        const { parcelId, harvestedAt, logEntryId } = input;

        // Instants go in as text and are read as `timestamp`: the columns hold
        // UTC with no zone, and a bound Date would be compared in the
        // session's zone.
        const until = harvestedAt.toISOString();

        const [previous] = await db.$queryRaw<Array<{ occurredAt: Date }>>(Prisma.sql`
            SELECT le."occurredAt" AS "occurredAt"
              FROM "StockTransaction" st
              JOIN "LogEntry" le ON le."id" = st."logEntryId" AND le."tenantId" = st."tenantId"
              JOIN "InventoryLot" l ON l."id" = st."lotId" AND l."tenantId" = st."tenantId"
              LEFT JOIN "OperationParcel" op
                     ON op."id" = le."operationParcelId" AND op."tenantId" = st."tenantId"
             WHERE st."tenantId" = ${ctx.tenantId}
               AND st."type" = 'HARVEST_IN'
               AND le."id" <> ${logEntryId}
               AND le."occurredAt" < ${until}::timestamp
               AND (l."attributesJson"->>'harvestedFromParcelId' = ${parcelId} OR op."parcelId" = ${parcelId})
             GROUP BY le."id"
            HAVING SUM(st."quantityDelta") > 0
             ORDER BY le."occurredAt" DESC, le."id" DESC
             LIMIT 1
        `);
        const previousHarvestAt = previous?.occurredAt ?? null;

        const rows = await db.$queryRaw<Array<{ lotId: string }>>(Prisma.sql`
            SELECT used."lotId" AS "lotId"
              FROM (
                    SELECT st."lotId" AS "lotId", le."occurredAt" AS "occurredAt"
                      FROM "StockTransaction" st
                      JOIN "LogEntry" le ON le."id" = st."logEntryId" AND le."tenantId" = st."tenantId"
                      JOIN "OperationParcel" op
                        ON op."id" = le."operationParcelId" AND op."tenantId" = st."tenantId"
                     WHERE st."tenantId" = ${ctx.tenantId}
                       AND st."type" = 'CONSUMPTION'
                       AND op."parcelId" = ${parcelId}
                       AND le."occurredAt" <= ${until}::timestamp
                       ${previousHarvestAt
                           ? Prisma.sql`AND le."occurredAt" > ${previousHarvestAt.toISOString()}::timestamp`
                           : Prisma.empty}
                     GROUP BY st."lotId", le."id"
                    HAVING SUM(st."quantityDelta") < 0
                   ) used
             GROUP BY used."lotId"
             ORDER BY MAX(used."occurredAt") DESC, used."lotId" DESC
             LIMIT ${HARVEST_DERIVATION_PARENT_CAP + 1}
        `);
        return {
            lotIds: rows.slice(0, HARVEST_DERIVATION_PARENT_CAP).map((r) => r.lotId),
            truncated: rows.length > HARVEST_DERIVATION_PARENT_CAP,
            previousHarvestAt,
        };
    }
}
