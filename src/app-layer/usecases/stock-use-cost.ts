/**
 * What left the store, and the crop it was used on.
 *
 * The one read of used stock behind every cost figure: `loadStockUses` finds
 * and values the uses, `getStockUseCost` gives each its crop. The calculator
 * takes both; the organisation view takes the first, so the two cannot price
 * the same farm differently.
 *
 * ## Why this is not part of the planting rollup
 *
 * `cost-rollup.ts` reaches a use through `LogPlanting` only. A farm that keeps
 * its crop on the parcel has no plantings, so everything it spread, sowed or
 * sprayed cost it nothing in «Калкулатор».
 *
 * ## The path
 *
 * movement → `logEntryId` (a plain column, no relation) → journal entry → the
 * task line it completed → parcel → the crop there in the harvest year of the
 * day of use. A use is the NET of its movements per entry and lot: a deleted or
 * corrected record posts the opposite movement, so a taken-back use sums to
 * nothing and disappears instead of being listed without a price.
 *
 * ## Which crop
 *
 *   1. The plantings the entry itself names, in even shares: the entry says it
 *      covered them and not how the work divided (cost-rollup's rule).
 *   2. The plantings on the parcel for that harvest year, by area.
 *   3. The crop recorded for the parcel and that year (`ParcelCropSeason`).
 *   4. The parcel's own crop, for the CURRENT harvest year only. It says what
 *      stands there now, not what stood there two years ago.
 *   5. No crop. The money is still reported, as «без култура».
 *
 * A use with no parcel at all has no crop to find and is «без парцел»: one
 * booked with the journal switched off has no entry, and one booked on an entry
 * that came from no task names no field.
 *
 * ## What it is worth
 *
 * Quantity × the lot's price of TODAY, so a price typed after the work reaches
 * the work. Without one, the amount stored on the movement; without that, no
 * price — counted and named, never zero.
 */
import type { RequestContext } from '../types';
import { assertCanRead } from '../policies/common';
import { runInTenantContext, type PrismaTx } from '@/lib/db-context';
import { allocateByWeights, computeAreaWeights, type SpreadTarget } from '@/lib/grain/allocate';
import { costCategoryForItem } from '@/lib/grain/consumption-category';
import { canonicalCostCurrency } from '@/lib/grain/currencies';
import { currentHarvestYear, seasonHarvestYear } from '@/lib/grain/harvest-year';
import type { StockUse, StockUseShare } from '@/lib/grain/stock-use';
import { isCanonicalCommodity, normalizeCommodity, type CanonicalCommodity } from '@/lib/market/commodity-vocabulary';
import { COST_BEARING_MOVEMENTS } from './cost-rollup';

// ─── Bounds (read one past the cap, slice, report `capped`) ─────────────
/** Uses, newest first: one row per entry, lot, unit and currency. */
const USE_TAKE = 10_000;
const PLANTING_TAKE = 5_000;
const CROP_YEAR_TAKE = 20_000;

export interface StockUseCostResult {
    shares: StockUseShare[];
    /** True when a read hit its cap, so the figures cover part of the farm. */
    capped: boolean;
}

interface UseGroup {
    logEntryId: string | null;
    lotId: string;
    unitId: string;
    costCurrency: string | null;
    quantity: number;
    cost: number | null;
    lastUsed: Date;
}

const num = (v: unknown): number => (v == null ? 0 : Number(String(v)));
const round = (n: number, scale: number) => Math.round(n * 10 ** scale) / 10 ** scale;
/** `StockTransaction.quantityDelta` is Decimal(16,4). */
const QUANTITY_SCALE = 4;

/**
 * Every use of stock that still stands, valued. Three reads whatever the size
 * of the farm; the caller supplies the tenant transaction.
 */
export async function loadStockUses(
    db: PrismaTx,
    tenantId: string,
): Promise<{ uses: StockUse[]; capped: boolean }> {
    // Summed in the database, so a reversal and its original meet there and a
    // pair that cancels out is dropped before it can take up the cap.
    const rows = await db.stockTransaction.groupBy({
        by: ['logEntryId', 'lotId', 'unitId', 'costCurrency'],
        where: {
            tenantId,
            type: { in: [...COST_BEARING_MOVEMENTS] },
            // Mixing two lots of grain posts a CONSUMPTION with no entry
            // (`grain-blend.ts`). The grain is still in the store under another
            // lot, so it is not a use of anything.
            NOT: { logEntryId: null, lot: { item: { category: 'HARVESTED_PRODUCE' } } },
        },
        _sum: { quantityDelta: true, costAmount: true },
        _max: { occurredAt: true },
        having: { quantityDelta: { _sum: { not: 0 } } },
        orderBy: [
            { _max: { occurredAt: 'desc' } },
            { logEntryId: 'desc' },
            { lotId: 'desc' },
            { unitId: 'desc' },
            { costCurrency: 'desc' },
        ],
        take: USE_TAKE + 1,
    });
    const capped = rows.length > USE_TAKE;
    const groups = rows.slice(0, USE_TAKE).map(
        (r): UseGroup => ({
            logEntryId: r.logEntryId,
            lotId: r.lotId,
            unitId: r.unitId,
            costCurrency: r.costCurrency,
            // A draw-down is negative in the ledger and a used quantity is not.
            quantity: -num(r._sum.quantityDelta),
            cost: r._sum.costAmount == null ? null : num(r._sum.costAmount),
            lastUsed: r._max.occurredAt ?? new Date(0),
        }),
    );
    if (groups.length === 0) return { uses: [], capped };

    const lots = await db.inventoryLot.findMany({
        // Deleted lots included: throwing away an empty bag does not give back
        // what was spread from it.
        where: { tenantId, id: { in: [...new Set(groups.map((g) => g.lotId))] } },
        select: {
            id: true,
            lotCode: true,
            unitId: true,
            unitCostAmount: true,
            unitCostCurrency: true,
            item: { select: { id: true, name: true, category: true, defaultUnitId: true } },
        },
        // guardrail-allow: unbounded — at most one lot per group, and the groups are capped above.
    });
    const entryIds = [...new Set(groups.flatMap((g) => (g.logEntryId ? [g.logEntryId] : [])))];
    const entries = entryIds.length
        ? await db.logEntry.findMany({
              // A deleted record takes its cost with it even when nothing
              // reversed its movements, as it did before reversals existed.
              where: { tenantId, id: { in: entryIds }, deletedAt: null },
              select: {
                  id: true,
                  occurredAt: true,
                  operationParcel: { select: { parcelId: true } },
              },
              // guardrail-allow: unbounded — at most one entry per group, and the groups are capped above.
          })
        : [];
    const lotById = new Map(lots.map((l) => [l.id, l]));
    const entryById = new Map(entries.map((e) => [e.id, e]));

    const byUse = new Map<string, UseGroup[]>();
    for (const g of groups) {
        const key = `${g.logEntryId ?? ''}|${g.lotId}|${g.unitId}`;
        const bucket = byUse.get(key);
        if (bucket) bucket.push(g);
        else byUse.set(key, [g]);
    }

    const uses: StockUse[] = [];
    for (const parts of byUse.values()) {
        const [first] = parts;
        const lot = lotById.get(first.lotId);
        const entry = first.logEntryId ? entryById.get(first.logEntryId) : undefined;
        if (!lot || (first.logEntryId && !entry)) continue;
        const quantity = round(parts.reduce((s, p) => s + p.quantity, 0), QUANTITY_SCALE);
        if (quantity === 0) continue;

        const base = {
            logEntryId: first.logEntryId,
            lotId: lot.id,
            lotCode: lot.lotCode,
            itemId: lot.item.id,
            productName: lot.item.name,
            category: costCategoryForItem(lot.item.category),
            usedOn: entry?.occurredAt ?? parts.reduce((d, p) => (p.lastUsed > d ? p.lastUsed : d), first.lastUsed),
            parcelId: entry?.operationParcel?.parcelId ?? null,
        };
        const priced = lot.unitCostAmount != null;
        // Rows from before 2026-12-24 could be posted in the product's unit
        // against a lot kept in another, and were left without a cost for it.
        // Nothing on the row says which unit the number is in, and a guess can
        // be a thousand times wrong.
        const doubtful =
            first.unitId !== lot.unitId ||
            (lot.unitId !== lot.item.defaultUnitId && parts.some((p) => p.cost == null));
        if (priced && !doubtful) {
            uses.push({
                ...base,
                amount: round(quantity * num(lot.unitCostAmount), 2),
                currency: canonicalCostCurrency(lot.unitCostCurrency),
                unpricedReason: null,
            });
            continue;
        }
        for (const part of parts) {
            uses.push({
                ...base,
                amount: part.cost,
                currency: canonicalCostCurrency(part.costCurrency),
                unpricedReason: part.cost != null ? null : priced ? 'unitMismatch' : 'noUnitCost',
            });
        }
    }
    return { uses, capped };
}

/** What can carry a share: a planting, or a crop somebody recorded. */
interface CropTarget extends SpreadTarget {
    commodity: CanonicalCommodity | null;
    plantingId: string | null;
    seasonId: string | null;
    harvestYear: number;
}

/**
 * Every use with its crop. `seasonId` keeps the uses that season's plantings
 * carry, and those of the same harvest year that no planting carries.
 * `withoutSampleLand` leaves out what was used on the sample fields (#4082).
 */
export async function getStockUseCost(
    ctx: RequestContext,
    opts: { seasonId?: string; now?: Date; withoutSampleLand?: boolean } = {},
): Promise<StockUseCostResult> {
    assertCanRead(ctx);
    const thisYear = currentHarvestYear(opts.now);

    return runInTenantContext(ctx, async (db) => {
        const { uses, capped } = await loadStockUses(db, ctx.tenantId);
        if (uses.length === 0) return { shares: [], capped };

        const entryIds = [...new Set(uses.flatMap((u) => (u.logEntryId ? [u.logEntryId] : [])))];
        const parcelIds = [...new Set(uses.flatMap((u) => (u.parcelId ? [u.parcelId] : [])))];
        const years = [...new Set(uses.map((u) => currentHarvestYear(u.usedOn)))];

        const plantings = await db.planting.findMany({
            where: {
                tenantId: ctx.tenantId,
                deletedAt: null,
                OR: [
                    { parcelId: { in: parcelIds } },
                    { logPlantings: { some: { logEntryId: { in: entryIds } } } },
                ],
            },
            select: {
                id: true,
                parcelId: true,
                areaM2: true,
                cropPlan: {
                    select: {
                        cropType: { select: { commodityCanonical: true } },
                        season: { select: { id: true, year: true, startDate: true, endDate: true } },
                    },
                },
                logPlantings: { where: { logEntryId: { in: entryIds } }, select: { logEntryId: true } },
            },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            take: PLANTING_TAKE + 1,
        });
        const parcels = await db.parcel.findMany({
            // Deleted parcels included: the work on one still cost its crop.
            where: { tenantId: ctx.tenantId, id: { in: parcelIds } },
            select: { id: true, cropType: true, isSampleData: true },
            // guardrail-allow: unbounded — at most one parcel per use, and the uses are capped.
        });
        const cropYears = await db.parcelCropSeason.findMany({
            where: {
                tenantId: ctx.tenantId,
                deletedAt: null,
                parcelId: { in: parcelIds },
                year: { in: years },
            },
            select: { id: true, parcelId: true, year: true, cropType: true, sownAt: true, harvestedAt: true },
            orderBy: [{ year: 'desc' }, { id: 'desc' }],
            take: CROP_YEAR_TAKE + 1,
        });
        const season = opts.seasonId
            ? await db.season.findFirst({
                  where: { tenantId: ctx.tenantId, id: opts.seasonId },
                  select: { year: true, startDate: true, endDate: true },
              })
            : null;

        const byEntry = new Map<string, CropTarget[]>();
        const byParcelYear = new Map<string, CropTarget[]>();
        const push = (map: Map<string, CropTarget[]>, key: string, target: CropTarget) => {
            const bucket = map.get(key);
            if (bucket) bucket.push(target);
            else map.set(key, [target]);
        };
        for (const p of plantings.slice(0, PLANTING_TAKE)) {
            const { cropType, season: planned } = p.cropPlan;
            const crop = cropType.commodityCanonical;
            const target: CropTarget = {
                id: p.id,
                areaHa: num(p.areaM2) / 10_000,
                // As the calculator resolves a planting, or one planting could
                // be a crop in one figure and unknown in the next.
                commodity: crop != null && isCanonicalCommodity(crop) ? crop : null,
                plantingId: p.id,
                seasonId: planned.id,
                harvestYear: seasonHarvestYear(planned),
            };
            // One planting linked at two stages is one planting.
            for (const entryId of new Set(p.logPlantings.map((l) => l.logEntryId))) push(byEntry, entryId, target);
            if (p.parcelId) push(byParcelYear, `${p.parcelId}|${target.harvestYear}`, target);
        }
        const recorded = new Map<string, (typeof cropYears)[number][]>();
        for (const row of cropYears.slice(0, CROP_YEAR_TAKE)) {
            const key = `${row.parcelId}|${row.year}`;
            const bucket = recorded.get(key);
            if (bucket) bucket.push(row);
            else recorded.set(key, [row]);
        }
        const cropOfParcel = new Map(parcels.map((p) => [p.id, p.cropType]));

        /** The crops recorded for the parcel that year and in the ground that day. */
        const recordedOn = (parcelId: string, year: number, day: Date): CropTarget[] => {
            const all = recorded.get(`${parcelId}|${year}`) ?? [];
            // A second crop is a second row for the year. The dates say which of
            // the two the work was for; when they rule out both, they are wrong.
            const notYetCut = all.filter((r) => r.harvestedAt == null || r.harvestedAt >= day);
            const open = notYetCut.length > 0 ? notYetCut : all;
            const sown = open.filter((r) => r.sownAt == null || r.sownAt <= day);
            return (sown.length > 0 ? sown : open).map((r) => ({
                id: r.id,
                areaHa: 0,
                commodity: normalizeCommodity(r.cropType),
                plantingId: null,
                seasonId: null,
                harvestYear: year,
            }));
        };

        const sampleLand = new Set(opts.withoutSampleLand ? parcels.filter((p) => p.isSampleData).map((p) => p.id) : []);
        const shares: StockUseShare[] = [];
        for (const use of uses) {
            if (use.parcelId && sampleLand.has(use.parcelId)) continue;
            const year = currentHarvestYear(use.usedOn);
            const linked = use.logEntryId ? byEntry.get(use.logEntryId) : undefined;
            let targets: CropTarget[] = linked ?? [];
            if (!linked && use.parcelId) {
                const { parcelId } = use;
                targets = byParcelYear.get(`${parcelId}|${year}`) ?? recordedOn(parcelId, year, use.usedOn);
                if (targets.length === 0) {
                    targets = [
                        {
                            id: parcelId,
                            areaHa: 0,
                            commodity: year === thisYear ? normalizeCommodity(cropOfParcel.get(parcelId)) : null,
                            plantingId: null,
                            seasonId: null,
                            harvestYear: year,
                        },
                    ];
                }
            }
            if (targets.length === 0) {
                shares.push({ use, amount: use.amount, commodity: null, plantingId: null, seasonId: null, harvestYear: year });
                continue;
            }
            const weights = linked ? new Map(targets.map((t) => [t.id, 1])) : computeAreaWeights(targets);
            const money = use.amount == null ? null : allocateByWeights(use.amount, weights);
            for (const t of targets) {
                shares.push({
                    use,
                    amount: money ? (money.get(t.id) ?? 0) : null,
                    commodity: t.commodity,
                    plantingId: t.plantingId,
                    seasonId: t.seasonId,
                    harvestYear: t.harvestYear,
                });
            }
        }

        const seasonYear = season ? seasonHarvestYear(season) : null;
        return {
            shares: opts.seasonId
                ? shares.filter((s) => (s.seasonId ? s.seasonId === opts.seasonId : s.harvestYear === seasonYear))
                : shares,
            capped: capped || plantings.length > PLANTING_TAKE || cropYears.length > CROP_YEAR_TAKE,
        };
    });
}
