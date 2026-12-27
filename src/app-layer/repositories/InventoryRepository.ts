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

/** Most uses with no linked harvest one trace lists; one more is read to see a cut. */
export const TRACE_UNHARVESTED_USE_CAP = 500;

/** Most distinct (lot, instant) uses read from one field for the season rule. */
export const FIELD_CONSUMPTION_CAP = 5_000;

/** Most harvest days read from one field. Decades of them, for a real farm. */
export const FIELD_HARVEST_DAY_CAP = 1_000;

/**
 * Most harvest lots one change re-links. Above what one delivery can touch: 500
 * waiting uses, each on a field with several loads since.
 */
export const RELINK_HARVEST_LOT_CAP = 5_000;

/** The farm day of a stored (UTC) instant, as `YYYY-MM-DD`. */
const farmDaySql = (at: Prisma.Sql) =>
    Prisma.sql`to_char((${at} AT TIME ZONE 'UTC') AT TIME ZONE ${FARM_TIME_ZONE}, 'YYYY-MM-DD')`;

/**
 * One lot used on one field, where the harvests linked to it may not hold what
 * that use went into. Both flags false: the season rule knows of no harvest
 * there on the day of the use or later. A yield typed on the yield page and a
 * diary entry that names no field work are not harvests it can see.
 */
export interface UnharvestedUse {
    lotId: string;
    parcelId: string;
    /** The latest such use. */
    lastUsedAt: Date;
    /** A harvest of the field IS recorded on or after the use; it is just not linked to this lot for it. */
    harvestedSince: boolean;
    /** The field's latest harvest is linked and was on the use's own farm day, before it: what was sown after it is in no list. */
    harvestedSameDay: boolean;
}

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
            select: { id: true, parentLotId: true, childLotId: true, type: true, quantity: true, logEntryId: true, note: true },
            orderBy: { id: 'asc' },
            take,
        });
    }

    /** All that was ever received into each lot, corrections of a receipt included (#4038). */
    static async sumReceived(db: PrismaTx, ctx: RequestContext, lotIds: string[]): Promise<Map<string, number>> {
        if (lotIds.length === 0) return new Map();
        const rows = await db.stockTransaction.groupBy({
            by: ['lotId'],
            where: { tenantId: ctx.tenantId, lotId: { in: lotIds }, type: { in: ['RECEIPT', 'HARVEST_IN'] } },
            _sum: { quantityDelta: true },
        });
        return new Map(rows.map((row) => [row.lotId, Number(row._sum.quantityDelta ?? 0)]));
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
            select: { id: true, parentLotId: true, childLotId: true, type: true, quantity: true, logEntryId: true, note: true },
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
     *
     * `withoutEntry` says some of that stock was used with no journal entry (the
     * JOURNAL module was off), so nothing but the work order describes the use.
     */
    static async findConsumptionFields(
        db: PrismaTx,
        ctx: RequestContext,
        lotIds: string[],
        rootLotId: string,
    ): Promise<{ pairs: { lotId: string; parcelId: string; withoutEntry: boolean }[]; truncated: boolean }> {
        if (lotIds.length === 0) return { pairs: [], truncated: false };
        const rows = await db.$queryRaw<{ lotId: string; parcelId: string; withoutEntry: boolean }[]>(Prisma.sql`
            SELECT used."lotId", op."parcelId", BOOL_OR(le."id" IS NULL) AS "withoutEntry"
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

    /**
     * Uses of these lots that the linked harvests may not account for: the lot
     * went onto a field, and no harvest is known there since, or one is and it is
     * not linked to the lot (it made no stock, or its season does not hold the
     * use). In a recall that is produce the lot list below cannot show.
     *
     * A use is accounted for by a linked harvest of the field on a LATER farm day
     * whose own season holds it, by the harvest's marker; a harvest with no marker
     * linked everything before it. A linked harvest on the use's own day settles
     * it only when the use came first: work after it may be the next crop's, which
     * is why the season rule counts such work for both harvests. Only a DONE line
     * counts, as in the season rule. One read, the root's uses first.
     *
     * Uses and harvests meet by sorting, never by a join: Postgres has no
     * statistics on a CTE, guesses a handful of rows and compares every use with
     * every harvest (16 s for 7,200 against 24,000). `linked` puts a link beside
     * the harvest it leads to by a window over the harvest's lot (a lot has one
     * harvest); looked up one at a time, on a farm new to the planner, each harvest
     * read every link of the input. `days` puts uses and harvests on one row per
     * lot, field and farm day, and a window looks at the later days.
     */
    static async findUnharvestedUses(
        db: PrismaTx,
        ctx: RequestContext,
        lotIds: string[],
        rootLotId: string,
    ): Promise<{ uses: UnharvestedUse[]; truncated: boolean }> {
        if (lotIds.length === 0) return { uses: [], truncated: false };
        const rows = await db.$queryRaw<UnharvestedUse[]>(Prisma.sql`
            WITH "used" AS MATERIALIZED (${standingUses(ctx.tenantId, lotIds)}),
            uses AS MATERIALIZED (
                SELECT u."lotId", u."parcelId", ${farmDaySql(Prisma.sql`u."at"`)} AS "day", MAX(u."at") AS "at"
                FROM (
                    SELECT used."lotId", op."parcelId", COALESCE(used."entryAt", op."completedAt", used."occurredAt") AS "at"
                    FROM "used"
                    JOIN LATERAL (
                        SELECT x."parcelId", x."completedAt" FROM ${lineById(ctx.tenantId, Prisma.sql`used."lineId"`)} x
                        WHERE x."status" = 'DONE'
                    ) op ON TRUE
                ) u
                GROUP BY 1, 2, 3
            ),
            harvests AS MATERIALIZED (
                SELECT f."parcelId", f."lotId", f."previousHarvestAt", f."occurredAt" AS "at",
                       ${farmDaySql(Prisma.sql`f."occurredAt"`)} AS "day"
                FROM (${fieldHarvests(ctx.tenantId, Prisma.sql`ARRAY(SELECT DISTINCT "parcelId" FROM uses)`)}) f
            ),
            linked AS (
                SELECT m."lotId", m."parcelId", m."previousHarvestAt", m."at", m."day"
                FROM (
                    SELECT e."parentLotId" AS "lotId", MAX(e."parcelId") OVER own AS "parcelId",
                           MAX(e."previousHarvestAt") OVER own AS "previousHarvestAt",
                           MAX(e."at") OVER own AS "at", MAX(e."day") OVER own AS "day"
                    FROM (
                        SELECT ll."childLotId", ll."parentLotId", NULL::text AS "parcelId",
                               NULL::timestamp AS "previousHarvestAt", NULL::timestamp AS "at", NULL::text AS "day"
                        FROM "LotLink" ll
                        WHERE ll."tenantId" = ${ctx.tenantId} AND ll."parentLotId" = ANY(${lotIds})
                        UNION ALL
                        SELECT "lotId", NULL, "parcelId", "previousHarvestAt", "at", "day" FROM harvests WHERE "lotId" IS NOT NULL
                    ) e
                    WINDOW own AS (PARTITION BY e."childLotId")
                ) m
                WHERE m."lotId" IS NOT NULL AND m."parcelId" IS NOT NULL
            ),
            days AS (
                SELECT e."lotId", e."parcelId", e."day", MAX(e."usedAt") AS "usedAt", MAX(e."harvestedAt") AS "harvestedAt",
                       MIN(e."seasonStart") AS "seasonStart", MAX(e."lastHarvest") AS "lastHarvest"
                FROM (
                    SELECT "lotId", "parcelId", "day", "at" AS "usedAt", NULL::timestamp AS "harvestedAt",
                           NULL::timestamp AS "seasonStart", NULL::text AS "lastHarvest"
                    FROM uses
                    UNION ALL
                    SELECT "lotId", "parcelId", "day", NULL, "at", COALESCE("previousHarvestAt", '-infinity'), NULL
                    FROM linked
                    UNION ALL
                    SELECT NULL, "parcelId", NULL, NULL, NULL, NULL, MAX("day") FROM harvests GROUP BY 2
                ) e
                GROUP BY 1, 2, 3
            ),
            judged AS (
                SELECT d.*,
                       MAX(d."lastHarvest") OVER (PARTITION BY d."parcelId") AS "fieldLastHarvest",
                       MIN(d."seasonStart") OVER (
                           PARTITION BY d."parcelId", d."lotId" ORDER BY d."day" DESC
                           ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
                       ) AS "laterSeasonStart"
                FROM days d
            ),
            open_uses AS (
                SELECT "lotId", "parcelId", "usedAt",
                       COALESCE("fieldLastHarvest" > "day" OR ("fieldLastHarvest" = "day" AND "harvestedAt" IS NULL), false)
                           AS "harvestedSince",
                       COALESCE("fieldLastHarvest" = "day" AND "harvestedAt" IS NOT NULL, false) AS "harvestedSameDay"
                FROM judged
                WHERE "usedAt" IS NOT NULL
                  AND ("laterSeasonStart" < "usedAt") IS NOT TRUE
                  AND ("harvestedAt" >= "usedAt") IS NOT TRUE
            )
            SELECT "lotId", "parcelId", MAX("usedAt") AS "lastUsedAt", "harvestedSince", "harvestedSameDay"
            FROM open_uses
            GROUP BY "lotId", "parcelId", "harvestedSince", "harvestedSameDay"
            ORDER BY ("lotId" = ${rootLotId}) DESC, "lotId", "parcelId", "harvestedSince", "harvestedSameDay"
            LIMIT ${TRACE_UNHARVESTED_USE_CAP + 1}
        `);
        return {
            uses: rows.slice(0, TRACE_UNHARVESTED_USE_CAP),
            truncated: rows.length > TRACE_UNHARVESTED_USE_CAP,
        };
    }

    // ─── The season rule's reads (`@/lib/inventory/harvest-season`) ──
    //
    // Each of these reads all of a farm's harvests or a whole season of its
    // uses, inside the transaction of the write that moved them, and must stay
    // linear on a farm whose rows are new. Postgres has no statistics for such a
    // farm: with "tenantId" on both sides of a join every index looks the same to
    // it, and it compared all harvests with all harvests (57 s for 600 of them,
    // 2026-12-25). So each starts from the farm's movements or harvests and finds
    // the rest by primary key, one row at a time (`LATERAL … LIMIT 1`), and what has
    // to be left out is one list (`NOT IN`). A key worked out in the query
    // (`'spray-rev:' || id`, `split_part(…)`) cannot use an index at all under row
    // security, so it is worked out first (`MATERIALIZED`).

    /**
     * Every harvest recorded on each of these fields, one row per farm day and
     * item, newest first. Times are the journal entries' `occurredAt` — when the
     * harvest HAPPENED; `StockTransaction.occurredAt` is only when it was posted.
     *
     * Two arms. A harvest that minted a lot counts when its lot is not
     * withdrawn and its entry is still a DONE harvest; its field is the lot's
     * `harvestedFromParcelId`, else its entry's operation line. A harvest that
     * minted none — a farm activity on the field, or an entry linked to an
     * operation on it — counts through that operation line, with no item, for as
     * long as the line's task is not deleted.
     *
     * Not found: a harvest whose field was only in its `harvest.parcelId` while
     * the INVENTORY module was off. No lot was made, so the field was not kept.
     *
     * One statement whatever the number of fields; the cap is per field.
     */
    static async listFieldHarvests(
        db: PrismaTx,
        ctx: RequestContext,
        parcelIds: string[],
    ): Promise<Map<string, FieldHarvest[]>> {
        const rows = await db.$queryRaw<Array<FieldHarvest & { parcelId: string }>>(Prisma.sql`
            SELECT d."parcelId", d."day", d."itemId", d."at"
            FROM (
                SELECT g.*, ROW_NUMBER() OVER (PARTITION BY g."parcelId" ORDER BY g."day" DESC, g."at" DESC) AS "n"
                FROM (
                    SELECT h."parcelId",
                           to_char((h."occurredAt" AT TIME ZONE 'UTC') AT TIME ZONE ${FARM_TIME_ZONE}, 'YYYY-MM-DD') AS "day",
                           h."itemId",
                           MAX(h."occurredAt") AS "at"
                    FROM (${fieldHarvests(ctx.tenantId, Prisma.sql`${parcelIds}::text[]`)}) h
                    GROUP BY 1, 2, 3
                ) g
            ) d
            WHERE d."n" <= ${FIELD_HARVEST_DAY_CAP}
            ORDER BY d."parcelId", d."day" DESC, d."at" DESC
        `);
        return byField(rows, ({ day, itemId, at }) => ({ day, itemId, at }));
    }

    /**
     * What was consumed on each field after its window's `after` and before its
     * `before`, as distinct (lot, instant) uses, newest first, read one past the
     * cap. One statement whatever the number of fields; the cap is per field.
     *
     * Only a use that STANDS counts: its line is DONE and it was not taken back
     * (un-marked, corrected to another product or day, its record deleted). A
     * corrected line has several uses under its key and only the last one open.
     * The time is the entry's `occurredAt`, which is when the work was DONE,
     * also for a use posted later by a delivery or a count; for a movement with
     * no entry (JOURNAL off), whose line is the one its key names, it is the
     * line's completion.
     *
     * Instants go in as text and are read as `timestamp`, because the columns
     * hold UTC with no zone.
     */
    static async listFieldConsumptions(
        db: PrismaTx,
        ctx: RequestContext,
        windows: ReadonlyArray<{ parcelId: string; after: Date | null; before: Date }>,
    ): Promise<Map<string, { uses: FieldConsumption[]; truncated: boolean }>> {
        const parcelIds = windows.map((w) => w.parcelId);
        // By field, so that each use is held to its own field's window by one
        // key lookup and not by a join.
        const after = JSON.stringify(Object.fromEntries(windows.map((w) => [w.parcelId, w.after?.toISOString() ?? '-infinity'])));
        const before = JSON.stringify(Object.fromEntries(windows.map((w) => [w.parcelId, w.before.toISOString()])));
        const rows = await db.$queryRaw<Array<FieldConsumption & { parcelId: string }>>(Prisma.sql`
            WITH "used" AS MATERIALIZED (${standingUses(ctx.tenantId)})
            SELECT d."parcelId", d."lotId", d."at"
            FROM (
                SELECT g.*, ROW_NUMBER() OVER (PARTITION BY g."parcelId" ORDER BY g."at" DESC, g."lotId") AS "n"
                FROM (
                    SELECT DISTINCT u."parcelId", u."lotId", u."at"
                    FROM (
                        SELECT op."parcelId", used."lotId", COALESCE(used."entryAt", op."completedAt", used."occurredAt") AS "at"
                        FROM "used"
                        JOIN LATERAL (
                            SELECT x."parcelId", x."completedAt" FROM ${lineById(ctx.tenantId, Prisma.sql`used."lineId"`)} x
                            WHERE x."status" = 'DONE'
                        ) op ON op."parcelId" = ANY(${parcelIds}::text[])
                    ) u
                    WHERE u."at" > (${after}::jsonb ->> u."parcelId")::timestamp
                      AND u."at" < (${before}::jsonb ->> u."parcelId")::timestamp
                ) g
            ) d
            WHERE d."n" <= ${FIELD_CONSUMPTION_CAP + 1}
            ORDER BY d."parcelId", d."at" DESC, d."lotId"
        `);
        const uses = byField(rows, ({ lotId, at }) => ({ lotId, at }));
        return new Map(
            [...uses].map(([parcelId, all]) => [
                parcelId,
                { uses: all.slice(0, FIELD_CONSUMPTION_CAP), truncated: all.length > FIELD_CONSUMPTION_CAP },
            ]),
        );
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
            SELECT s."lotId", s."itemId", s."attributesJson", s."logEntryId", s."harvestedAt", s."parcelId"
            FROM (${harvestsInStock(ctx.tenantId)}) s
            WHERE s."harvestedAt" >= ${since.toISOString()}::timestamp
              AND s."parcelId" = ANY(${parcelIds}::text[])
            ORDER BY s."harvestedAt", s."lotId"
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
     * The same for many lots in one statement: a delivery may re-read the
     * harvests of every field the farm has. Ids and derived dates only, so the
     * caller's own audit row is the record of it.
     */
    static async setLotsAttributes(
        db: PrismaTx,
        ctx: RequestContext,
        lots: ReadonlyArray<{ lotId: string; attributesJson: Prisma.InputJsonObject }>,
    ) {
        if (lots.length === 0) return;
        await db.$executeRaw`
            UPDATE "InventoryLot" l
               SET "attributesJson" = u."attributes"::jsonb, "updatedAt" = ${new Date().toISOString()}::timestamp
              FROM unnest(${lots.map((l) => l.lotId)}::text[],
                          ${lots.map((l) => JSON.stringify(l.attributesJson))}::text[]) AS u("id", "attributes")
             WHERE l."id" = u."id" AND l."tenantId" = ${ctx.tenantId}`;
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

/**
 * One treatment line by its id, or nothing when it is another farm's. The farm
 * is compared after the row is found: beside the id it would invite an index on
 * the farm, and on a table without figures the planner takes it and reads every
 * line of the farm for each one asked for.
 */
const lineById = (tenantId: string, id: Prisma.Sql) => Prisma.sql`(
        SELECT found."parcelId", found."taskId", found."status", found."completedAt" FROM (
            SELECT o."tenantId", o."parcelId", o."taskId", o."status", o."completedAt"
            FROM "OperationParcel" o WHERE o."id" = ${id} LIMIT 1
        ) found WHERE found."tenantId" = ${tenantId})`;

/**
 * One journal entry, lot or task by its id, for the same reason in the same
 * shape. On a table whose figures were of other farms' rows, the entries of a
 * farm just added were read through the farm's index, half of them for each use
 * and each harvest (#3988).
 */
const entryById = (tenantId: string, id: Prisma.Sql) => Prisma.sql`(
        SELECT found."occurredAt", found."type", found."status", found."operationParcelId" FROM (
            SELECT o."tenantId", o."occurredAt", o."type", o."status", o."operationParcelId"
            FROM "LogEntry" o WHERE o."id" = ${id} LIMIT 1
        ) found WHERE found."tenantId" = ${tenantId})`;
const lotById = (tenantId: string, id: Prisma.Sql) => Prisma.sql`(
        SELECT found."itemId", found."attributesJson", found."withdrawnAt", found."deletedAt" FROM (
            SELECT o."tenantId", o."itemId", o."attributesJson", o."withdrawnAt", o."deletedAt"
            FROM "InventoryLot" o WHERE o."id" = ${id} LIMIT 1
        ) found WHERE found."tenantId" = ${tenantId})`;
const taskById = (tenantId: string, id: Prisma.Sql) => Prisma.sql`(
        SELECT found."deletedAt" FROM (
            SELECT o."tenantId", o."deletedAt" FROM "Task" o WHERE o."id" = ${id} LIMIT 1
        ) found WHERE found."tenantId" = ${tenantId})`;

/**
 * The farm's harvests that are in stock: each HARVEST_IN with its lot, its
 * journal entry and the field it came from. Withdrawn and archived lots are out.
 */
const harvestsInStock = (tenantId: string) => Prisma.sql`
    SELECT st."lotId", l."itemId", l."attributesJson", st."logEntryId", le."occurredAt" AS "harvestedAt",
           (le."type" = 'HARVEST' AND le."status" = 'DONE') AS "isDoneHarvest",
           COALESCE(l."attributesJson"->>'harvestedFromParcelId', op."parcelId") AS "parcelId"
    FROM "StockTransaction" st
    JOIN LATERAL (
        SELECT x."itemId", x."attributesJson" FROM ${lotById(tenantId, Prisma.sql`st."lotId"`)} x
        WHERE x."withdrawnAt" IS NULL AND x."deletedAt" IS NULL
    ) l ON TRUE
    JOIN LATERAL (
        SELECT x.* FROM ${entryById(tenantId, Prisma.sql`st."logEntryId"`)} x
    ) le ON TRUE
    LEFT JOIN LATERAL (
        SELECT x."parcelId" FROM ${lineById(tenantId, Prisma.sql`le."operationParcelId"`)} x
    ) op ON TRUE
    WHERE st."tenantId" = ${tenantId} AND st."type" = 'HARVEST_IN' AND st."quantityDelta" > 0`;

/**
 * Every harvest recorded on the fields `parcelIds` (a SQL text array) names, in
 * its two arms (`listFieldHarvests` says what they are). The one spelling of "a
 * harvest of this field", shared by the season rule and the trace. `itemId`,
 * `lotId` and `previousHarvestAt` are null for a harvest that made no lot.
 */
const fieldHarvests = (tenantId: string, parcelIds: Prisma.Sql) => Prisma.sql`
    SELECT s."parcelId", s."harvestedAt" AS "occurredAt", s."itemId", s."lotId",
           (s."attributesJson"->'derivationWindow'->>'previousHarvestAt')::timestamptz AT TIME ZONE 'UTC'
               AS "previousHarvestAt"
    FROM (${harvestsInStock(tenantId)}) s
    WHERE s."isDoneHarvest" AND s."parcelId" = ANY(${parcelIds})
    UNION ALL
    SELECT op."parcelId", le."occurredAt", NULL, NULL, NULL
    FROM "LogEntry" le
    JOIN LATERAL (
        SELECT x."parcelId", x."taskId" FROM ${lineById(tenantId, Prisma.sql`le."operationParcelId"`)} x
        WHERE x."status" = 'DONE'
    ) op ON op."parcelId" = ANY(${parcelIds})
    JOIN LATERAL (
        SELECT TRUE FROM ${taskById(tenantId, Prisma.sql`op."taskId"`)} x WHERE x."deletedAt" IS NULL
    ) t ON TRUE
    WHERE le."tenantId" = ${tenantId}
      AND le."type" = 'HARVEST' AND le."status" = 'DONE'
      AND le."id" NOT IN (
          SELECT x."logEntryId" FROM "StockTransaction" x
          WHERE x."tenantId" = ${tenantId} AND x."type" = 'HARVEST_IN' AND x."logEntryId" IS NOT NULL
      )`;

/**
 * The uses that STAND: not taken back since (un-marked, corrected, the record
 * deleted). Each with its entry's time and the operation line it was made on:
 * the entry's, else the one its dedup key names. Of `lotIds` only, when given;
 * a reversal is on its use's own lot.
 */
const standingUses = (tenantId: string, lotIds?: string[]) => {
    const ofLots = (column: Prisma.Sql) => (lotIds ? Prisma.sql`AND ${column} = ANY(${lotIds}::text[])` : Prisma.empty);
    return Prisma.sql`
        SELECT st."lotId", st."occurredAt", le."occurredAt" AS "entryAt",
               COALESCE(le."operationParcelId",
                        CASE WHEN st."idempotencyKey" LIKE 'spray:%'
                             THEN split_part(st."idempotencyKey", ':', 2) END) AS "lineId"
        FROM "StockTransaction" st
        LEFT JOIN LATERAL (
            SELECT x."occurredAt", x."operationParcelId" FROM ${entryById(tenantId, Prisma.sql`st."logEntryId"`)} x
        ) le ON TRUE
        WHERE st."tenantId" = ${tenantId}
          AND st."type" = 'CONSUMPTION' AND st."quantityDelta" < 0 ${ofLots(Prisma.sql`st."lotId"`)}
          AND st."id" NOT IN (
              SELECT split_part(r."idempotencyKey", ':', 2) FROM "StockTransaction" r
              WHERE r."tenantId" = ${tenantId} AND r."type" = 'CONSUMPTION' ${ofLots(Prisma.sql`r."lotId"`)}
                AND r."idempotencyKey" LIKE ${`${USE_REVERSAL_PREFIX}%`}
          )`;
};

/** Rows of several fields, each field's in the order they came. */
function byField<R extends { parcelId: string }, T>(rows: R[], pick: (row: R) => T): Map<string, T[]> {
    const fields = new Map<string, T[]>();
    for (const row of rows) {
        const own = fields.get(row.parcelId);
        if (own) own.push(pick(row));
        else fields.set(row.parcelId, [pick(row)]);
    }
    return fields;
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
