import { Prisma } from '@prisma/client';
import { PrismaTx } from '@/lib/db-context';
import { RequestContext } from '../types';
import { buildCursorWhere, CURSOR_ORDER_BY, computePageInfo, clampLimit } from '@/lib/pagination';
import type { PaginatedResponse } from '@/lib/dto/pagination';
import { FARM_TIME_ZONE } from '@/lib/calendar-day-key';
import { TRACE_LEVEL_LINK_CAP } from '@/lib/inventory/trace-walk';
import type { FieldConsumption, FieldHarvest } from '@/lib/inventory/harvest-season';
import { USE_REVERSAL_PREFIX } from '@/lib/inventory/use-keys';

/** Most (lot, field) pairs one trace reads; one more is read to see a cut. */
export const TRACE_FIELD_PAIR_CAP = 5_000;

/** Most distinct (lot, instant) uses read from one field for the season rule. */
export const FIELD_CONSUMPTION_CAP = 5_000;

/** Most harvest days read from one field. Decades of them, for a real farm. */
export const FIELD_HARVEST_DAY_CAP = 1_000;

/** Most harvest lots of the fields one correction re-links. */
export const RELINK_HARVEST_LOT_CAP = 500;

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
    static async archiveDeletedHarvestLot(db: PrismaTx, ctx: RequestContext, lot: { id: string; lotCode: string }) {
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
                withdrawnAt: true,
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
     * stay when a deleted harvest archives its lot (`archiveDeletedHarvestLot`) or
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
     * The fields a set of lots was CONSUMED on, as distinct (lot, parcel)
     * pairs, whatever the number of movements behind them: one lot sprayed on
     * two fields six hundred times is two pairs. `rootLotId`'s own fields come
     * first, so a cut drops another lot's.
     *
     * Reads one past `TRACE_FIELD_PAIR_CAP`, so `truncated` is a fact. The field
     * is the movement's journal entry's operation line; a movement whose entry
     * names no line (the JOURNAL module was off, or the link was cleared) falls
     * back to the line its dedup key names (`spray:<operationParcelId>`, with a
     * number after it from the second use on).
     *
     * Each use is NETTED with its reversal: one that was taken back in full left
     * nothing on the field, so it is not a field the lot touched
     * (`usecases/stock-consumption.ts`). A reversal is on its use's own lot.
     */
    static async findConsumptionFields(
        db: PrismaTx,
        ctx: RequestContext,
        lotIds: string[],
        rootLotId: string,
    ): Promise<{ pairs: { lotId: string; parcelId: string }[]; truncated: boolean }> {
        if (lotIds.length === 0) return { pairs: [], truncated: false };
        const rows = await db.$queryRaw<{ lotId: string; parcelId: string }[]>(Prisma.sql`
            SELECT used."lotId", op."parcelId"
            FROM (
                SELECT st."lotId",
                       MAX(st."logEntryId") AS "logEntryId",
                       MAX(CASE WHEN st."idempotencyKey" LIKE 'spray:%'
                                THEN split_part(st."idempotencyKey", ':', 2) END) AS "lineId"
                FROM "StockTransaction" st
                WHERE st."tenantId" = ${ctx.tenantId}
                  AND st."type" = 'CONSUMPTION'
                  AND st."lotId" = ANY(${lotIds})
                GROUP BY st."lotId",
                         CASE WHEN st."idempotencyKey" LIKE ${`${USE_REVERSAL_PREFIX}%`}
                              THEN split_part(st."idempotencyKey", ':', 2) ELSE st."id" END
                HAVING SUM(st."quantityDelta") < 0
            ) used
            LEFT JOIN "LogEntry" le ON le."id" = used."logEntryId" AND le."tenantId" = ${ctx.tenantId}
            JOIN "OperationParcel" op ON op."tenantId" = ${ctx.tenantId}
                 AND op."id" = COALESCE(le."operationParcelId", used."lineId")
            GROUP BY used."lotId", op."parcelId"
            ORDER BY (used."lotId" = ${rootLotId}) DESC, used."lotId", op."parcelId"
            LIMIT ${TRACE_FIELD_PAIR_CAP + 1}
        `);
        return { pairs: rows.slice(0, TRACE_FIELD_PAIR_CAP), truncated: rows.length > TRACE_FIELD_PAIR_CAP };
    }

    // ─── The season rule's reads (`@/lib/inventory/harvest-season`) ──

    /**
     * Every harvest recorded on a field, one row per farm day and item, newest
     * first. Times are the journal entries' `occurredAt` — when the harvest
     * HAPPENED; `StockTransaction.occurredAt` is only when it was posted.
     *
     * Two arms. A harvest that minted a lot counts when its lot is not
     * withdrawn and its entry is still a DONE harvest; its field is the lot's
     * `harvestedFromParcelId`, else its entry's operation line. A harvest that
     * minted none — a farm activity on the field, or an entry linked to an
     * operation on it — counts through that operation line, with no item.
     *
     * Not found: a harvest whose field was only in its `harvest.parcelId` while
     * the INVENTORY module was off. No lot was made, so the field was not kept.
     */
    static async listFieldHarvests(db: PrismaTx, ctx: RequestContext, parcelId: string): Promise<FieldHarvest[]> {
        return db.$queryRaw<FieldHarvest[]>(Prisma.sql`
            SELECT to_char((h."occurredAt" AT TIME ZONE 'UTC') AT TIME ZONE ${FARM_TIME_ZONE}, 'YYYY-MM-DD') AS "day",
                   h."itemId",
                   MAX(h."occurredAt") AS "at"
            FROM (
                SELECT le."occurredAt", l."itemId"
                FROM "StockTransaction" st
                JOIN "InventoryLot" l ON l."id" = st."lotId" AND l."tenantId" = st."tenantId"
                JOIN "LogEntry" le ON le."id" = st."logEntryId" AND le."tenantId" = st."tenantId"
                LEFT JOIN "OperationParcel" op ON op."id" = le."operationParcelId" AND op."tenantId" = st."tenantId"
                WHERE st."tenantId" = ${ctx.tenantId}
                  AND st."type" = 'HARVEST_IN' AND st."quantityDelta" > 0
                  AND le."type" = 'HARVEST' AND le."status" = 'DONE'
                  AND l."withdrawnAt" IS NULL AND l."deletedAt" IS NULL
                  AND COALESCE(l."attributesJson"->>'harvestedFromParcelId', op."parcelId") = ${parcelId}
                UNION ALL
                SELECT le."occurredAt", NULL
                FROM "OperationParcel" op
                JOIN "LogEntry" le ON le."operationParcelId" = op."id" AND le."tenantId" = op."tenantId"
                WHERE op."tenantId" = ${ctx.tenantId}
                  AND op."parcelId" = ${parcelId}
                  AND op."status" = 'DONE'
                  AND le."type" = 'HARVEST' AND le."status" = 'DONE'
                  AND NOT EXISTS (
                      SELECT 1 FROM "StockTransaction" s
                      WHERE s."tenantId" = le."tenantId" AND s."logEntryId" = le."id" AND s."type" = 'HARVEST_IN'
                  )
            ) h
            GROUP BY 1, 2
            ORDER BY 1 DESC, 3 DESC
            LIMIT ${FIELD_HARVEST_DAY_CAP}
        `);
    }

    /**
     * What was consumed on a field after `after` and before `before`, as
     * distinct (lot, instant) uses, newest first, read one past the cap.
     *
     * Only a use that STANDS counts: its line is DONE and it was not taken back
     * (un-marked, corrected to another product or day, its record deleted). A
     * corrected line has several uses under its key and only the last one open.
     * The time is the entry's `occurredAt`, which is when the work was DONE,
     * also for a use posted later by a delivery or a count; for a movement with
     * no entry (JOURNAL off) it is the line's completion.
     *
     * The reversal is looked up per row, on its unique key: as an `EXISTS` the
     * planner compared every movement with every other one after a large write.
     * Instants go in as text and are read as `timestamp`, because the columns
     * hold UTC with no zone.
     */
    static async listFieldConsumptions(
        db: PrismaTx,
        ctx: RequestContext,
        parcelId: string,
        window: { after: Date | null; before: Date },
    ): Promise<{ uses: FieldConsumption[]; truncated: boolean }> {
        const lower = window.after ? Prisma.sql`AND u."at" > ${window.after.toISOString()}::timestamp` : Prisma.empty;
        const rows = await db.$queryRaw<FieldConsumption[]>(Prisma.sql`
            SELECT u."lotId", u."at"
            FROM (
                SELECT st."id", st."lotId", le."occurredAt" AS "at"
                FROM "OperationParcel" op
                JOIN "LogEntry" le ON le."operationParcelId" = op."id" AND le."tenantId" = op."tenantId"
                JOIN "StockTransaction" st ON st."logEntryId" = le."id" AND st."tenantId" = op."tenantId"
                WHERE op."tenantId" = ${ctx.tenantId} AND op."parcelId" = ${parcelId}
                  AND op."status" = 'DONE' AND st."type" = 'CONSUMPTION' AND st."quantityDelta" < 0
                UNION ALL
                SELECT st."id", st."lotId", COALESCE(le."occurredAt", op."completedAt", st."occurredAt") AS "at"
                FROM "OperationParcel" op
                JOIN "StockTransaction" st ON st."tenantId" = op."tenantId"
                     AND st."idempotencyKey" LIKE 'spray:%' AND split_part(st."idempotencyKey", ':', 2) = op."id"
                LEFT JOIN "LogEntry" le ON le."id" = st."logEntryId" AND le."tenantId" = op."tenantId"
                WHERE op."tenantId" = ${ctx.tenantId} AND op."parcelId" = ${parcelId}
                  AND op."status" = 'DONE' AND st."type" = 'CONSUMPTION' AND st."quantityDelta" < 0
                  AND le."operationParcelId" IS NULL
            ) u
            LEFT JOIN LATERAL (
                SELECT TRUE AS "taken" FROM "StockTransaction" r
                WHERE r."tenantId" = ${ctx.tenantId} AND r."idempotencyKey" = ${USE_REVERSAL_PREFIX} || u."id"
                LIMIT 1
            ) back ON TRUE
            WHERE back."taken" IS NULL AND u."at" < ${window.before.toISOString()}::timestamp ${lower}
            GROUP BY u."lotId", u."at"
            ORDER BY u."at" DESC, u."lotId"
            LIMIT ${FIELD_CONSUMPTION_CAP + 1}
        `);
        return { uses: rows.slice(0, FIELD_CONSUMPTION_CAP), truncated: rows.length > FIELD_CONSUMPTION_CAP };
    }

    /**
     * The harvest lots taken from any of `parcelIds` at or after `since`, oldest
     * first, withdrawn ones left out. What a correction re-links.
     */
    static async listFieldHarvestLots(
        db: PrismaTx,
        ctx: RequestContext,
        parcelIds: string[],
        since: Date,
    ): Promise<FieldHarvestLot[]> {
        if (parcelIds.length === 0) return [];
        return db.$queryRaw<FieldHarvestLot[]>(Prisma.sql`
            SELECT l."id" AS "lotId", l."itemId", l."attributesJson", le."id" AS "logEntryId",
                   le."occurredAt" AS "harvestedAt",
                   COALESCE(l."attributesJson"->>'harvestedFromParcelId', op."parcelId") AS "parcelId"
            FROM "StockTransaction" st
            JOIN "InventoryLot" l ON l."id" = st."lotId" AND l."tenantId" = st."tenantId"
            JOIN "LogEntry" le ON le."id" = st."logEntryId" AND le."tenantId" = st."tenantId"
            LEFT JOIN "OperationParcel" op ON op."id" = le."operationParcelId" AND op."tenantId" = st."tenantId"
            WHERE st."tenantId" = ${ctx.tenantId}
              AND st."type" = 'HARVEST_IN' AND st."quantityDelta" > 0
              AND l."withdrawnAt" IS NULL AND l."deletedAt" IS NULL
              AND le."occurredAt" >= ${since.toISOString()}::timestamp
              AND COALESCE(l."attributesJson"->>'harvestedFromParcelId', op."parcelId") = ANY(${parcelIds})
            ORDER BY le."occurredAt", l."id"
            LIMIT ${RELINK_HARVEST_LOT_CAP + 1}
        `);
    }

    /** The DERIVATION links into a set of harvest lots. */
    static async listDerivationParents(db: PrismaTx, ctx: RequestContext, childLotIds: string[]) {
        if (childLotIds.length === 0) return [];
        return db.lotLink.findMany({ // guardrail-allow: unbounded — bounded by the id:{in} set (≤ RELINK_HARVEST_LOT_CAP lots, each linked to at most the parent cap per season)
            where: { tenantId: ctx.tenantId, childLotId: { in: childLotIds }, type: 'DERIVATION' },
            select: { parentLotId: true, childLotId: true },
        });
    }

    /** Replace a lot's structured attributes. The caller read them under the stock lock. */
    static async setLotAttributes(
        db: PrismaTx,
        ctx: RequestContext,
        lotId: string,
        attributesJson: Prisma.InputJsonObject,
    ) {
        await db.inventoryLot.updateMany({ where: { id: lotId, tenantId: ctx.tenantId }, data: { attributesJson } });
    }

    /**
     * The harvest that minted a lot, or null for a lot no harvest made. Two reads:
     * a movement holds its entry's id and no relation to walk.
     */
    static async getHarvestOfLot(db: PrismaTx, ctx: RequestContext, lotId: string) {
        const movement = await db.stockTransaction.findFirst({
            where: { tenantId: ctx.tenantId, lotId, type: 'HARVEST_IN', quantityDelta: { gt: 0 } },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            select: { logEntryId: true },
        });
        if (!movement) return null;
        const logEntry = movement.logEntryId
            ? await db.logEntry.findFirst({
                  where: { id: movement.logEntryId, tenantId: ctx.tenantId },
                  select: { occurredAt: true, operationParcel: { select: { parcelId: true } } },
              })
            : null;
        return { logEntryId: movement.logEntryId, logEntry };
    }
}

/** A harvest lot as the season rule re-reads it. */
export interface FieldHarvestLot {
    lotId: string;
    itemId: string;
    attributesJson: Prisma.JsonValue | null;
    logEntryId: string;
    harvestedAt: Date;
    parcelId: string;
}
