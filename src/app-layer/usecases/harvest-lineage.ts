/**
 * Which input lots a harvest lot is linked to, and keeping that right when the
 * records around it change.
 *
 * The rule itself is pure (`@/lib/inventory/harvest-season`). This module reads
 * the field, applies the rule and writes the links. `LotLink` is append-only by
 * trigger, so a change can only ADD the links that are missing; a link the
 * season no longer holds is named in the lot's `derivationWindow` marker, and
 * the trace labels it instead of calling it season-bounded.
 *
 * Called inside the caller's transaction, by every write that can move a season:
 * a harvest recorded, corrected or withdrawn, and work posted, re-dated or
 * reopened on a field.
 */
import type { Prisma } from '@prisma/client';
import type { PrismaTx } from '@/lib/db-context';
import type { RequestContext } from '../types';
import { logEvent } from '../events/audit';
import { logger } from '@/lib/observability/logger';
import { appendLotLinks, lockStockLedger, type LotLinkInput } from '@/lib/inventory/stock-ledger';
import {
    HARVEST_DERIVATION_PARENT_CAP,
    endOfFarmDay,
    farmDayOf,
    harvestDerivationWindow,
    lotsConsumedInSeason,
    previousHarvestOf,
    readDerivationWindow,
} from '@/lib/inventory/harvest-season';
import { farmDayRange } from '@/lib/calendar-day-key';
import { InventoryRepository, RELINK_HARVEST_LOT_CAP } from '../repositories/InventoryRepository';

export interface HarvestParents {
    /** The season's input lots, at most `HARVEST_DERIVATION_PARENT_CAP`. */
    lotIds: string[];
    /** The season held more than were read or linked. */
    truncated: boolean;
    previousHarvestAt: Date | null;
}

/**
 * The input lots of one harvest from a field. Two reads, whatever the number of
 * lots. The caller holds the stock lock.
 */
export async function findHarvestParents(
    db: PrismaTx,
    ctx: RequestContext,
    input: { parcelId: string; itemId: string; harvestedAt: Date },
): Promise<HarvestParents> {
    const harvests = await InventoryRepository.listFieldHarvests(db, ctx, input.parcelId);
    const previousHarvestAt = previousHarvestOf(harvests, {
        day: farmDayOf(input.harvestedAt),
        itemId: input.itemId,
    });
    const { uses, truncated } = await InventoryRepository.listFieldConsumptions(db, ctx, input.parcelId, {
        after: previousHarvestAt,
        before: endOfFarmDay(input.harvestedAt),
    });
    const lotIds = lotsConsumedInSeason(uses, { after: previousHarvestAt, harvestedAt: input.harvestedAt });
    return {
        lotIds: lotIds.slice(0, HARVEST_DERIVATION_PARENT_CAP),
        truncated: truncated || lotIds.length > HARVEST_DERIVATION_PARENT_CAP,
        previousHarvestAt,
    };
}

/**
 * Re-read the season of every harvest lot taken from `parcelIds` on or after
 * `since`'s farm day: append the links that are missing and re-write each lot's
 * marker, naming the links its season no longer holds.
 *
 * Idempotent, and one read when no such lot exists, which is the ordinary case:
 * work is posted on a field before it is harvested. A harvest before `since`
 * cannot be affected, because a season only looks backwards.
 *
 * A lot recorded before the marker existed gains missing links and keeps no
 * marker: it was never season-bounded and must not start to read as if it was.
 */
export async function relinkFieldHarvests(
    db: PrismaTx,
    ctx: RequestContext,
    input: { parcelIds: string[]; since: Date; reason: string },
): Promise<{ lots: number; linksAdded: number }> {
    const parcelIds = [...new Set(input.parcelIds)];
    if (parcelIds.length === 0) return { lots: 0, linksAdded: 0 };
    await lockStockLedger(db, ctx);

    const since = farmDayRange(farmDayOf(input.since)).start;
    const found = await InventoryRepository.listFieldHarvestLots(db, ctx, parcelIds, since);
    if (found.length === 0) return { lots: 0, linksAdded: 0 };
    const lots = found.slice(0, RELINK_HARVEST_LOT_CAP);
    if (found.length > RELINK_HARVEST_LOT_CAP) {
        logger.warn('harvest lineage re-link cut — later harvests on these fields were not re-read', {
            component: 'usecase',
            operation: 'harvest-lineage.relink',
            tenantId: ctx.tenantId,
            parcelIds,
            relinked: lots.length,
        });
    }

    const linkedByLot = new Map<string, Set<string>>();
    for (const l of await InventoryRepository.listDerivationParents(db, ctx, lots.map((l) => l.lotId))) {
        if (!linkedByLot.has(l.childLotId)) linkedByLot.set(l.childLotId, new Set());
        linkedByLot.get(l.childLotId)!.add(l.parentLotId);
    }

    const missing: LotLinkInput[] = [];
    let changed = 0;
    for (const parcelId of new Set(lots.map((l) => l.parcelId))) {
        const ofField = lots.filter((l) => l.parcelId === parcelId);
        const harvests = await InventoryRepository.listFieldHarvests(db, ctx, parcelId);
        const seasons = ofField.map((lot) => ({
            lot,
            previousHarvestAt: previousHarvestOf(harvests, { day: farmDayOf(lot.harvestedAt), itemId: lot.itemId }),
        }));
        // One read of the field's uses covers every season being re-read.
        const starts = seasons.map((s) => s.previousHarvestAt);
        const { uses, truncated } = await InventoryRepository.listFieldConsumptions(db, ctx, parcelId, {
            after: starts.some((s) => s === null)
                ? null
                : new Date(Math.min(...starts.map((s) => s!.getTime()))),
            before: endOfFarmDay(ofField[ofField.length - 1].harvestedAt),
        });

        for (const { lot, previousHarvestAt } of seasons) {
            const season = lotsConsumedInSeason(uses, { after: previousHarvestAt, harvestedAt: lot.harvestedAt });
            const inSeason = new Set(season);
            const linked = linkedByLot.get(lot.lotId) ?? new Set<string>();
            const add = season
                .slice(0, HARVEST_DERIVATION_PARENT_CAP)
                .filter((id) => id !== lot.lotId && !linked.has(id));
            for (const parentLotId of add) {
                missing.push({ parentLotId, childLotId: lot.lotId, type: 'DERIVATION', logEntryId: lot.logEntryId });
            }

            const before = readDerivationWindow(lot.attributesJson);
            const after =
                before &&
                harvestDerivationWindow({
                    previousHarvestAt,
                    harvestedAt: lot.harvestedAt,
                    truncated: truncated || season.length > HARVEST_DERIVATION_PARENT_CAP,
                    explicitParentLotIds: before.explicitParentLotIds,
                    // A cut read cannot say a link is outside the season.
                    outsideParentLotIds: truncated
                        ? before.outsideParentLotIds
                        : [...linked].filter((id) => !inSeason.has(id) && !before.explicitParentLotIds?.includes(id)),
                });
            const markerChanged = after !== null && JSON.stringify(after) !== JSON.stringify(before);
            if (markerChanged) {
                await InventoryRepository.setLotAttributes(db, ctx, lot.lotId, {
                    ...(lot.attributesJson as Prisma.JsonObject),
                    harvestedFromParcelId: parcelId,
                    derivationWindow: after,
                } as Prisma.InputJsonObject);
            }
            if (markerChanged || add.length > 0) changed += 1;
        }
    }

    const { created } = await appendLotLinks(db, ctx, missing);
    if (changed > 0) {
        await logEvent(db, ctx, {
            action: 'HARVEST_LINEAGE_UPDATED',
            entityType: 'InventoryLot',
            entityId: lots[0].lotId,
            details: `Re-read the source lots of ${changed} harvest lot(s): ${created} link(s) added`,
            detailsJson: {
                category: 'custom',
                summary: `Harvest lineage re-read (${input.reason})`,
                data: {
                    reason: input.reason,
                    parcelIds: parcelIds.slice(0, 50),
                    lotIds: lots.slice(0, 50).map((l) => l.lotId),
                    lotsChanged: changed,
                    linksAdded: created,
                },
            },
        });
    }
    return { lots: changed, linksAdded: created };
}
