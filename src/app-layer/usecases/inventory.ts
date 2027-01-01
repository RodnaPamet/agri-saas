import { RequestContext } from '../types';
import { readTraceDocuments, type TraceDocuments } from './lot-documents';
import { spraysBefore } from './waiting-period';
import { assertCanRead, assertCanWrite, assertCanAdmin } from '../policies/common';
import { logEvent } from '../events/audit';
import { badRequest, codedBadRequest, codedConflict, codedNotFound } from '@/lib/errors/types';
import { isUniqueViolation, uniqueViolationTargets } from '@/lib/errors/prisma';
import { isStoredAsEuro } from '@/lib/grain/currencies';
import { keyReused } from '@/lib/http/idempotency-key';
import { requestDigest } from '@/lib/http/request-digest';
import { runInTenantContext } from '@/lib/db-context';
import { lockReplayKey } from '@/lib/db/replay-lock';
import type { PrismaTx } from '@/lib/db-context';
import { sanitizePlainText } from '@/lib/security/sanitize';
import type { Prisma } from '@prisma/client';
import { InventoryRepository } from '../repositories/InventoryRepository';
import { LocationRepository } from '../repositories/LocationRepository';
import { composeInputApplicationTitle } from '@/lib/journal/auto-title';
import { createLogEntryWithAudit, redateReopenedEntry } from './journal-write';
import {
    settledUses,
    settleWaitingUses,
    syncInputConsumption,
    type LineStock,
    type SettledUses,
} from './stock-use-sync';
import { ModuleSettingsRepository } from '../repositories/ModuleSettingsRepository';
import { AuditLogRepository } from '../repositories/AuditLogRepository';
import { resolveEnabledModules } from '@/lib/modules';
import { computeAppliedQuantity, recordedAppliedQuantity } from '@/lib/units/applied-quantity';
import { RATE_NUMERATOR_KEYS } from '@/lib/units/unit-conversion';
import { storedUnitCost } from '@/lib/inventory/stored-unit-cost';
import { sharesAbove, sharesBelow, type AmountLink, type LotShare } from '@/lib/inventory/trace-amounts';
import { earlyGrainIn, type EarlyGrain, type HarvestLot, type UnclearGrain } from '@/lib/rules/field-conclusions';
import { walkBounded, type TraceDirectionCompleteness } from '@/lib/inventory/trace-walk';
import {
    DERIVATION_LINK_NOTE,
    derivationLinkOrigin,
    derivationSeasonState,
    farmDayOf,
    harvestFieldRecorded,
    harvestDerivationWindow,
    harvestedFromParcelId,
    readDerivationWindow,
    type DerivationLinkOrigin,
    type DerivationSeasonState,
} from '@/lib/inventory/harvest-season';
import { withdrawalKey } from '@/lib/inventory/use-keys';
import { findHarvestParents, relinkFieldHarvests, type HarvestParents } from './harvest-lineage';
import { STOCK_REVERSAL_TX } from './stock-consumption';
import {
    appendStockTransaction,
    appendLotLinks,
    lockStockLedger,
    verifyStockChain,
    verifyLotBalances,
    type StockLedgerReconciliation,
} from '@/lib/inventory/stock-ledger';
import { traceAgUsecase, traceUsecase, recordAgOperationMetrics, recordTraceTruncated } from '@/lib/observability';
import { logger } from '@/lib/observability/logger';
import { trace } from '@opentelemetry/api';

/**
 * Inventory — lots + the append-only stock ledger.
 *
 * Lot rows are created empty and filled by RECEIPT ledger entries (or
 * an initial-stock RECEIPT at creation). Every quantity change flows
 * through `appendStockTransaction` (the single hash-chained writer),
 * never a direct StockTransaction write. The lots list surfaces a
 * computed `lowStock` when an item's total on-hand drops below its
 * `reorderLevel`.
 *
 * `recordInputApplication` is the spray-completion bridge: called from
 * `markOperationParcel` inside its transaction, it writes the
 * INPUT_APPLICATION journal record and the CONSUMPTION ledger entry —
 * but only for the modules the tenant has enabled (WP-2).
 */

function toNum(d: unknown): number {
    if (d === null || d === undefined) return 0;
    return typeof d === 'number' ? d : Number(d as { toString(): string });
}

/**
 * A lot's price per unit, in euro — null when it has none.
 *
 * Also null when it was priced in another currency. Nothing here converts
 * money, and answering 10 leva as `10` in a field every client labels «€» would
 * be a wrong price rather than a missing one.
 */
function lotPriceInEuro(lot: { unitCostAmount: unknown; unitCostCurrency: string | null }): number | null {
    if (lot.unitCostAmount === null || lot.unitCostAmount === undefined) return null;
    return isStoredAsEuro(lot.unitCostCurrency) ? toNum(lot.unitCostAmount) : null;
}

/** Who a delivery came from, as `createLotOn` stored it. */
function lotSupplier(attributesJson: unknown): string | null {
    if (!attributesJson || typeof attributesJson !== 'object' || Array.isArray(attributesJson)) return null;
    const supplier = (attributesJson as { supplier?: unknown }).supplier;
    return typeof supplier === 'string' ? supplier : null;
}

// ─── Reads ─────────────────────────────────────────────────────────

/**
 * Map a raw lot row (with item/unit/location includes) to the wire DTO —
 * Decimal `quantityOnHand` → number + computed `lowStock`. Shared by the
 * array and cursor-paginated list paths so both serialise identically
 * (see src/lib/dto/inventory.dto.ts::InventoryLotDTOSchema).
 */
function mapLotRow(l: {
    id: string;
    lotCode: string;
    item: { id: string; name: string; category: string; reorderLevel: unknown };
    unit: { id: string; symbol: string };
    location: { id: string; name: string } | null;
    quantityOnHand: unknown;
    expiresAt: Date | null;
    receivedAt: Date | null;
    unitCostAmount: unknown;
    unitCostCurrency: string | null;
}) {
    const onHand = toNum(l.quantityOnHand);
    const reorder = l.item.reorderLevel !== null ? toNum(l.item.reorderLevel) : null;
    return {
        id: l.id,
        lotCode: l.lotCode,
        item: { id: l.item.id, name: l.item.name, category: l.item.category },
        unit: { id: l.unit.id, symbol: l.unit.symbol },
        location: l.location ? { id: l.location.id, name: l.location.name } : null,
        quantityOnHand: onHand,
        expiresAt: l.expiresAt,
        receivedAt: l.receivedAt,
        unitCostAmount: lotPriceInEuro(l),
        lowStock: reorder !== null ? onHand < reorder : false,
    };
}

export async function listLots(ctx: RequestContext, opts: { itemId?: string; take?: number } = {}) {
    assertCanRead(ctx);
    return runInTenantContext(ctx, async (db) => {
        const lots = await InventoryRepository.listLots(db, ctx, opts);
        return lots.map(mapLotRow);
    });
}

/**
 * Cursor-paginated lots — the dual-mode `GET /inventory/lots?limit=&cursor=`
 * path for inventory traceability on large fields. Returns
 * `{ items: InventoryLot[], pageInfo }`; items map identically to `listLots`.
 */
export async function listLotsPaginated(
    ctx: RequestContext,
    params: { limit?: number; cursor?: string; itemId?: string } = {},
) {
    assertCanRead(ctx);
    return runInTenantContext(ctx, async (db) => {
        const page = await InventoryRepository.listLotsPaginated(db, ctx, params);
        return {
            items: (page.items as Parameters<typeof mapLotRow>[0][]).map(mapLotRow),
            pageInfo: page.pageInfo,
        };
    });
}

export async function getLot(ctx: RequestContext, id: string) {
    assertCanRead(ctx);
    return runInTenantContext(ctx, async (db) => {
        const lot = await InventoryRepository.getLot(db, ctx, id);
        if (!lot) throw codedNotFound('LOT_NOT_FOUND', 'That lot was not found.');
        const ledger = await InventoryRepository.lotLedger(db, ctx, id);
        const harvest = await InventoryRepository.getHarvestOfLot(db, ctx, id);
        return {
            id: lot.id,
            lotCode: lot.lotCode,
            item: lot.item,
            unit: lot.unit,
            location: lot.location,
            quantityOnHand: toNum(lot.quantityOnHand),
            expiresAt: lot.expiresAt,
            receivedAt: lot.receivedAt,
            unitCostAmount: lotPriceInEuro(lot),
            supplier: lotSupplier(lot.attributesJson),
            isHarvest: harvest !== null,
            withdrawnAt: lot.withdrawnAt,
            ledger: ledger.map((t) => ({
                id: t.id,
                type: t.type,
                quantityDelta: toNum(t.quantityDelta),
                unitSymbol: t.unit.symbol,
                occurredAt: t.occurredAt,
                reason: t.reason,
                actor: t.actor ? { id: t.actor.id, name: t.actor.name } : null,
                entryHash: t.entryHash,
            })),
        };
    });
}

interface LedgerRowRaw {
    id: string;
    type: string;
    quantityDelta: unknown;
    unit: { symbol: string };
    occurredAt: Date;
    reason: string | null;
    actor: { id: string; name: string | null } | null;
    entryHash: string;
}

/**
 * Cursor-paginated ledger for a lot — the deep-history companion to
 * `getLot` (whose inline `ledger` is the recent first page). Each entry
 * has the same shape as the getLot ledger rows; `pageInfo` carries the
 * next cursor. Backed by the `[tenantId, lotId, createdAt]` index.
 */
export async function listLotLedger(
    ctx: RequestContext,
    lotId: string,
    params: { limit?: number; cursor?: string } = {},
) {
    assertCanRead(ctx);
    return runInTenantContext(ctx, async (db) => {
        const lot = await InventoryRepository.getLot(db, ctx, lotId);
        if (!lot) throw codedNotFound('LOT_NOT_FOUND', 'That lot was not found.');
        const page = await InventoryRepository.lotLedgerPage(db, ctx, lotId, params);
        return {
            items: (page.items as LedgerRowRaw[]).map((t) => ({
                id: t.id,
                type: t.type,
                quantityDelta: toNum(t.quantityDelta),
                unitSymbol: t.unit.symbol,
                occurredAt: t.occurredAt,
                reason: t.reason,
                actor: t.actor ? { id: t.actor.id, name: t.actor.name } : null,
                entryHash: t.entryHash,
            })),
            pageInfo: page.pageInfo,
        };
    });
}

// ─── Writes ────────────────────────────────────────────────────────

export interface CreateLotInput {
    itemId: string;
    lotCode: string;
    locationId?: string | null;
    expiresAt?: string | null;
    receivedAt?: string | null;
    unitCostAmount?: number | null;
    unitCostCurrency?: string | null;
    /** Optional initial stock — posted as a RECEIPT ledger entry. */
    initialQuantity?: number | null;
}

export async function createLot(
    ctx: RequestContext,
    input: CreateLotInput,
    idempotencyKey?: string | null,
) {
    assertCanWrite(ctx);
    const digest = idempotencyKey ? requestDigest('lot', { ...input }) : null;
    return runInTenantContext(ctx, async (db) => {
        if (idempotencyKey) {
            await lockReplayKey(db, ctx.tenantId, idempotencyKey);
            const recorded = await db.inventoryLot.findFirst({
                where: { tenantId: ctx.tenantId, clientMutationId: idempotencyKey },
                select: { id: true, lotCode: true, requestDigest: true },
            });
            if (recorded) {
                // No digest = recorded before the column, or by a blend. Those
                // are answered as they always were: refusing would fail a
                // client that is only repeating itself.
                if (recorded.requestDigest && recorded.requestDigest !== digest) throw keyReused();
                return { id: recorded.id, lotCode: recorded.lotCode };
            }
        }
        const item = await InventoryRepository.getItem(db, ctx, input.itemId);
        if (!item) throw badRequest('Item not found.');

        const lot = await createLotOn(db, ctx, item, {
            lotCode: input.lotCode,
            locationId: input.locationId ?? null,
            expiresAt: input.expiresAt ? new Date(input.expiresAt) : null,
            receivedAt: input.receivedAt ? new Date(input.receivedAt) : null,
            unitCostAmount: input.unitCostAmount ?? null,
            unitCostCurrency: input.unitCostCurrency ?? null,
            initialQuantity: input.initialQuantity ?? 0,
            // `costAmount` on a StockTransaction is the MOVEMENT total, not a
            // rate. Posting the per-unit price here booked 1000 L of product
            // at 5/L as a receipt worth 5 — a figure three orders of
            // magnitude light, which then flowed into the org dashboard's
            // activity cost. Multiply by the quantity received.
            receiptCost:
                input.unitCostAmount == null
                    ? null
                    // Decimal(14,2) — round where it is stored.
                    : Math.round((input.initialQuantity ?? 0) * input.unitCostAmount * 100) / 100,
            clientMutationId: idempotencyKey ?? null,
            requestDigest: digest,
        });
        return { id: lot.id, lotCode: lot.lotCode };
    }, STOCK_REVERSAL_TX);
}

export interface LotWrite {
    lotCode: string;
    locationId: string | null;
    expiresAt: Date | null;
    receivedAt: Date | null;
    /** Per unit of the lot. */
    unitCostAmount: number | null;
    unitCostCurrency: string | null;
    /** Posted as a RECEIPT ledger entry when above zero. */
    initialQuantity: number;
    /** What the whole receipt cost — the movement's total, never the rate. */
    receiptCost: number | null;
    /** When the stock arrived. Omitted = the moment it is recorded. */
    occurredAt?: Date;
    /** Who it came from. Kept on the lot whether or not a purchase is written. */
    supplier?: string | null;
    clientMutationId: string | null;
    requestDigest: string | null;
}

/**
 * The write itself — the lot row, its opening RECEIPT and the audit entry — on
 * a transaction the CALLER owns. `createLot` and `receiveDelivery` both come
 * through here, so a lot is the same thing whichever form recorded it.
 */
export async function createLotOn(
    db: PrismaTx,
    ctx: RequestContext,
    item: { id: string; name: string; defaultUnitId: string; defaultUnit: { key: string } },
    write: LotWrite,
): Promise<{ id: string; lotCode: string; unitId: string; settled: SettledUses | null }> {
    const lotCode = sanitizePlainText(write.lotCode.trim());
    if (!lotCode) throw badRequest('Lot code is required.');

    let lot;
    try {
        lot = await InventoryRepository.createLot(db, ctx, {
            itemId: item.id,
            lotCode,
            unitId: item.defaultUnitId,
            locationId: write.locationId,
            expiresAt: write.expiresAt,
            receivedAt: write.receivedAt,
            unitCostAmount: write.unitCostAmount,
            unitCostCurrency: write.unitCostCurrency,
            ...(write.supplier ? { attributesJson: lotAttributes(write) } : {}),
            clientMutationId: write.clientMutationId,
            requestDigest: write.requestDigest,
        });
    } catch (err) {
        // `@@unique([tenantId, itemId, lotCode])`. The raw P2002 is a 409 too,
        // with a body that names an index to somebody who typed a batch number.
        if (isUniqueViolation(err) && uniqueViolationTargets(err).some((t) => t.includes('lotCode'))) {
            throw codedConflict(
                'LOT_CODE_ALREADY_EXISTS',
                'That batch number is already recorded for this product.',
            );
        }
        throw err;
    }

    let settled: SettledUses | null = null;
    if (write.initialQuantity > 0) {
        await appendStockTransaction(db, ctx, {
            lotId: lot.id,
            type: 'RECEIPT',
            quantityDelta: write.initialQuantity,
            unitId: lot.unitId,
            occurredAt: write.occurredAt,
            costAmount: write.receiptCost,
            costCurrency: write.unitCostCurrency,
        });
        settled = settledUses(
            await settleWaitingUses(db, ctx, { itemId: item.id, lotId: lot.id }),
            item.defaultUnit.key,
        );
        // Kept, so that a re-sent delivery is given the same answer.
        if (settled) {
            await db.inventoryLot.update({
                where: { id: lot.id, tenantId: ctx.tenantId },
                data: { attributesJson: { ...lotAttributes(write), settledUses: { ...settled } } },
            });
        }
    }

    await logEvent(db, ctx, {
        action: 'INVENTORY_LOT_CREATED',
        entityType: 'InventoryLot',
        entityId: lot.id,
        details: `Created lot ${lot.lotCode} for item ${item.name}`,
        detailsJson: {
            category: 'entity_lifecycle',
            entityName: 'InventoryLot',
            operation: 'created',
            after: { itemId: item.id, lotCode: lot.lotCode, initialQuantity: write.initialQuantity },
            summary: `Created inventory lot ${lot.lotCode}`,
        },
    });

    return { ...lot, settled };
}

function lotAttributes(write: LotWrite): Record<string, string> {
    return write.supplier ? { supplier: write.supplier } : {};
}

/** Locations a lot may be stored in. A FIELD is a growing area, not a shelf. */
// Every non-FIELD LocationKind. Produce assigned to a FIELD is invisible to
// every bin view, so those are refused. (BARN/WAREHOUSE were listed here
// once; they are not LocationKind members and could never match.)
const STORAGE_LOCATION_KINDS = ['BIN', 'STORAGE'] as const;

/**
 * The place a lot is being put, or a refusal. Shared by a new delivery and a
 * move, so neither accepts a place the other would not.
 */
export async function requireStorageLocation(db: PrismaTx, ctx: RequestContext, locationId: string) {
    const location = await LocationRepository.getById(db, ctx, locationId);
    if (!location) throw codedBadRequest('STORAGE_LOCATION_NOT_FOUND', 'Storage location not found.');
    if (!STORAGE_LOCATION_KINDS.includes(location.kind as (typeof STORAGE_LOCATION_KINDS)[number])) {
        // Receipting produce into a FIELD would make it invisible to
        // every bin view while still counting as stock on hand.
        throw codedBadRequest(
            'STORAGE_LOCATION_REQUIRED',
            'Stock can only be stored in a bin or storage location.',
        );
    }
    return { id: location.id, name: location.name };
}

export interface UpdateLotInput {
    /** `null` takes the lot out of its storage place. Omitted = not touched. */
    locationId?: string | null;
    /** Euro per unit of the lot. `null` = no price. Omitted = not touched. */
    unitCostAmount?: number | null;
}

/**
 * Correct where a lot sits, what it cost per unit, or both.
 *
 * `InventoryLot.locationId` is what ties stock to a grain bin; the price is
 * what values everything drawn from the lot LATER. What was already posted keeps
 * the cost it was posted with — the ledger is append-only, and a correction
 * made in December must not change what a March treatment is recorded to have
 * cost.
 *
 * Neither is ledger activity: no quantity is created, consumed, or moved
 * between items. The module's single-writer rule still holds — `quantityOnHand`
 * is a denormalised ledger sum and this path does not touch it (enforced by the
 * type `InventoryRepository.updateLot` accepts). The change is audited with
 * what it was before, so a lot's whereabouts and price remain reconstructible.
 */
export async function updateLot(ctx: RequestContext, lotId: string, input: UpdateLotInput) {
    assertCanWrite(ctx);
    return runInTenantContext(ctx, async (db) => {
        const lot = await InventoryRepository.getLot(db, ctx, lotId);
        if (!lot) throw codedNotFound('LOT_NOT_FOUND', 'That lot was not found.');

        const target = input.locationId ? await requireStorageLocation(db, ctx, input.locationId) : null;
        const previousLocationId = lot.locationId ?? null;
        const moved = input.locationId !== undefined && previousLocationId !== (target?.id ?? null);

        const previousPrice = lot.unitCostAmount == null ? null : toNum(lot.unitCostAmount);
        const previousCurrency = lot.unitCostCurrency ?? null;
        // The same number in another currency IS a change: what is typed here
        // is euro, and the row must stop saying otherwise.
        // Rounded before it is compared, so the same typed price twice is one change.
        const price = input.unitCostAmount == null ? input.unitCostAmount : storedUnitCost(input.unitCostAmount);
        const repriced =
            price !== undefined &&
            (previousPrice !== price ||
                (previousPrice !== null && !isStoredAsEuro(previousCurrency)));

        const result = {
            id: lot.id,
            locationId: moved ? (target?.id ?? null) : previousLocationId,
            unitCostAmount: repriced ? price : lotPriceInEuro(lot),
            moved,
        };
        // Resubmitting the same values is legal (an edit form does it) but must
        // not write an audit row claiming a change happened.
        if (!moved && !repriced) return result;

        const updated = await InventoryRepository.updateLot(db, ctx, lot.id, {
            ...(moved ? { locationId: target?.id ?? null } : {}),
            ...(repriced
                ? {
                      unitCostAmount: price,
                      unitCostCurrency: price === null ? null : 'EUR',
                  }
                : {}),
        });
        if (updated === 0) throw codedNotFound('LOT_NOT_FOUND', 'That lot was not found.');

        const moveText = target
            ? `Moved lot ${lot.lotCode} to ${target.name}`
            : `Removed lot ${lot.lotCode} from its storage location`;
        const summary = [...(moved ? [moveText] : []), ...(repriced ? [`Changed the price of lot ${lot.lotCode}`] : [])]
            .join('; ');
        // `UPDATE` + changedFields, not a bespoke MOVED verb — because changing
        // `locationId` IS a field update, and `changedFields` says which one.
        // The choice is right; the reason this comment used to give was not.
        // It claimed the vocabulary is "dominated by CREATE/UPDATE/SOFT_DELETE"
        // with one-off verbs "a known wart". Measured over every `logEvent`
        // call site in `src/app-layer` carrying a literal action: 193 sites,
        // 65 canonical (34%), 128 bespoke (66%) across 106 distinct domain
        // verbs. The wart is the majority, and it is deliberate — see the
        // audit-verb convention in CLAUDE.md. Canonical verb when the
        // operation genuinely IS a create/update/delete of the row; domain
        // verb when it is a distinct business event.
        await logEvent(db, ctx, {
            action: 'UPDATE',
            entityType: 'InventoryLot',
            entityId: lot.id,
            details: summary,
            detailsJson: {
                category: 'entity_lifecycle',
                entityName: 'InventoryLot',
                operation: 'updated',
                changedFields: [...(moved ? ['locationId'] : []), ...(repriced ? ['unitCostAmount'] : [])],
                before: {
                    ...(moved ? { locationId: previousLocationId } : {}),
                    ...(repriced ? { unitCostAmount: previousPrice } : {}),
                    // Only when it was not euro — otherwise the number alone is the fact.
                    ...(repriced && !isStoredAsEuro(previousCurrency) ? { unitCostCurrency: previousCurrency } : {}),
                },
                after: {
                    ...(moved ? { locationId: result.locationId } : {}),
                    ...(repriced ? { unitCostAmount: result.unitCostAmount } : {}),
                },
                summary,
            },
        });

        return result;
    });
}

/**
 * The ledger's dedup key for a movement a person posted. Prefixed so a caller's
 * key can never be one of the ledger's own (`spray:…`), and carrying the lot, so
 * the same key on another lot is another movement.
 */
function movementKey(kind: 'receive' | 'adjust', lotId: string, key?: string | null): string | null {
    return key ? `${kind}:${lotId}:${key}` : null;
}

/**
 * A withdrawn harvest never happened, so its lot takes no more stock. A movement
 * already posted before the withdrawal and only sent again gets its own answer.
 * Read under the stock lock, or a withdrawal committing now would be missed.
 */
async function assertNotWithdrawn(
    db: PrismaTx,
    ctx: RequestContext,
    lot: { withdrawnAt: Date | null },
    key: string | null,
): Promise<void> {
    if (!lot.withdrawnAt) return;
    const posted = key
        ? await db.stockTransaction.count({ where: { tenantId: ctx.tenantId, idempotencyKey: key } })
        : 0;
    if (posted > 0) return;
    throw codedConflict('LOT_WITHDRAWN', 'This harvest was withdrawn, so its lot takes no more stock.');
}

export async function receiveStock(
    ctx: RequestContext,
    lotId: string,
    quantity: number,
    idempotencyKey?: string | null,
) {
    assertCanWrite(ctx);
    if (!(quantity > 0)) throw badRequest('Receipt quantity must be positive.');
    return runInTenantContext(ctx, async (db) => {
        const key = movementKey('receive', lotId, idempotencyKey);
        await lockStockLedger(db, ctx);
        const lot = await InventoryRepository.getLot(db, ctx, lotId);
        if (!lot) throw codedNotFound('LOT_NOT_FOUND', 'That lot was not found.');
        await assertNotWithdrawn(db, ctx, lot, key);
        const res = await appendStockTransaction(db, ctx, {
            lotId,
            type: 'RECEIPT',
            quantityDelta: quantity,
            unitId: lot.unit.id,
            idempotencyKey: key,
        });
        // A re-send moved nothing, so it is not audited as a second receipt.
        if (res.deduplicated) return { quantityOnHand: res.quantityOnHand, entryHash: res.entryHash };
        // More of a product is a delivery too: what was waiting for it comes off.
        const settled = await settleWaitingUses(db, ctx, { itemId: lot.itemId, lotId });
        const quantityOnHand =
            settled.used.movements === 0
                ? res.quantityOnHand
                : Number((await InventoryRepository.getLot(db, ctx, lotId))!.quantityOnHand);
        await logEvent(db, ctx, {
            action: 'STOCK_RECEIVED',
            entityType: 'InventoryLot',
            entityId: lotId,
            details: `Received ${quantity} ${lot.unit.symbol} into lot ${lot.lotCode}`,
            detailsJson: {
                category: 'custom',
                summary: `Stock received into lot ${lot.lotCode}`,
                data: { lotId, quantity, onHand: quantityOnHand },
            },
        });
        return { quantityOnHand, entryHash: res.entryHash };
    }, STOCK_REVERSAL_TX);
}

export async function adjustStock(
    ctx: RequestContext,
    lotId: string,
    delta: number,
    reason: string,
    idempotencyKey?: string | null,
) {
    assertCanWrite(ctx);
    if (!Number.isFinite(delta) || delta === 0) throw badRequest('Adjustment delta must be non-zero.');
    const cleanReason = sanitizePlainText((reason ?? '').trim());
    if (!cleanReason) throw badRequest('Adjustment reason is required.');
    return runInTenantContext(ctx, async (db) => {
        const key = movementKey('adjust', lotId, idempotencyKey);
        await lockStockLedger(db, ctx);
        const lot = await InventoryRepository.getLot(db, ctx, lotId);
        if (!lot) throw codedNotFound('LOT_NOT_FOUND', 'That lot was not found.');
        await assertNotWithdrawn(db, ctx, lot, key);
        const res = await appendStockTransaction(db, ctx, {
            lotId,
            type: 'ADJUSTMENT',
            quantityDelta: delta,
            unitId: lot.unit.id,
            reason: cleanReason,
            // Conservation guard: a manual count correction must never
            // create physically-impossible negative stock. Rejected
            // atomically under the advisory lock (see StockAppendInput).
            // The operational spray CONSUMPTION path does NOT set this —
            // it records the true consumption and lets reconciliation flag
            // any resulting negative.
            disallowNegative: true,
            idempotencyKey: key,
        });
        if (res.deduplicated) return { quantityOnHand: res.quantityOnHand, entryHash: res.entryHash };
        await logEvent(db, ctx, {
            action: 'STOCK_ADJUSTED',
            entityType: 'InventoryLot',
            entityId: lotId,
            details: `Adjusted lot ${lot.lotCode} by ${delta} ${lot.unit.symbol}: ${cleanReason}`,
            detailsJson: {
                category: 'custom',
                summary: `Stock adjusted on lot ${lot.lotCode}`,
                data: { lotId, delta, reason: cleanReason, onHand: res.quantityOnHand },
            },
        });
        return { quantityOnHand: res.quantityOnHand, entryHash: res.entryHash };
    });
}

// ─── Spray-completion bridge (WP-2 module-gated) ───────────────────

/** The OperationParcel fields recordInputApplication needs. */
export interface InputApplicationLine {
    id: string;
    parcelId: string;
    productItemId: string;
    doseValue: unknown; // Prisma Decimal
    doseUnitId: string;
    /**
     * Mark the INPUT_APPLICATION entry as recorded by a person in the diary
     * (#1740). Default-false, so the operator path — a line completed from a
     * task in Задачи — is unchanged and stays hidden from the journal list by
     * the 2026-10-10 ruling.
     *
     * Set HERE rather than UPDATEd afterwards: a second write would leave a
     * window in which the entries exist and are invisible, and the flag
     * belongs to the write that knows where the record came from.
     */
    recordedInDiary?: boolean;
    /**
     * The treatment this line belongs to, denormalised onto the journal entry
     * so the ДНЕВНИК list can fold without a join (#1740).
     *
     * Set HERE for the same reason `recordedInDiary` is: a second write would
     * leave a window in which the entries exist un-grouped, and during that
     * window the list would show one row per parcel instead of one per
     * treatment. Omitted leaves the column at its own default, which is a
     * unique value per entry — so an entry belonging to no treatment folds to
     * itself rather than joining a group it has nothing to do with.
     */
    treatmentGroupId?: string;
    /**
     * When the treatment HAPPENED, for the journal entry's `occurredAt`
     * (#1740). Omitted means now, which is right for an operator completing a
     * line today and wrong for a backdated diary record.
     *
     * `JournalRepository.create` defaults `occurredAt` to `new Date()`, so
     * without this a treatment recorded for last Tuesday would sort as
     * today's and fall OUTSIDE a period filter — which for a regulatory
     * register means a treatment silently absent from the document for the
     * period it happened in.
     */
    occurredAt?: Date;
}

export interface InputApplicationResult {
    journalEntryId: string | null;
    /**
     * How much was USED, whether or not stock moved: in the product's unit, or
     * (`unit_mismatch`) in the unit of the dose, which the product's cannot hold.
     */
    consumed: number;
    deductedFromLotId: string | null;
    /**
     * Why no deduction happened — OR (`over_consumption`) that the
     * deduction landed but drove the lot's on-hand below zero: the spray
     * consumed more than the tracked stock, so the ledger recorded the
     * true amount and the lot is now negative (flagged by reconciliation).
     */
    note?:
        | 'inventory_disabled'
        | 'no_lot_available'
        | 'zero_quantity'
        | 'already_applied'
        | 'over_consumption'
        // A diary-recorded treatment on a farm with no opening count: the
        // journal entry was written and the stock was left alone (owner ruling
        // 2026-10-13, #1740). With a `Tenant.stockUseFrom` the diary deducts too
        // (owner, 2026-12-24). Distinct from `inventory_disabled`, which says the MODULE is off —
        // a caller that conflated them could not tell a farm with no stock
        // tracking from a farm whose diary does not touch it.
        | 'diary_record_only'
        // The dose cannot be expressed in the unit the lot is kept in (litres
        // used, kilograms in the store), so stock was left ALONE: there is no
        // honest number to take off. The journal entry was still written, in
        // the unit the farmer used.
        | 'unit_mismatch'
        // Used before the day of the farm's opening count, so it is in the count.
        | 'before_start'
        // The ledger refused and the record was saved without it. The next
        // change of the record, or delivery of the product, posts the use.
        | 'stock_failed';
}

/**
 * Emit the field record + stock effect of completing a spray line.
 * Runs INSIDE the caller's tenant transaction (`db`). Module-gated via a
 * non-throwing read of TenantModuleSettings on the same handle (so no
 * nested transaction): JOURNAL drives the LogEntry, INVENTORY drives the
 * CONSUMPTION, which is `syncInputConsumption`'s to post: it says from which
 * lots, and when a use is left off the stock (the journal record still stands).
 */
export async function recordInputApplication(
    db: PrismaTx,
    ctx: RequestContext,
    line: InputApplicationLine,
): Promise<InputApplicationResult> {
    return traceAgUsecase('inventory.recordInputApplication', ctx, () =>
        recordInputApplicationImpl(db, ctx, line),
    );
}

async function recordInputApplicationImpl(
    db: PrismaTx,
    ctx: RequestContext,
    line: InputApplicationLine,
): Promise<InputApplicationResult> {
    const modules = resolveEnabledModules(await ModuleSettingsRepository.get(db, ctx));
    const journalOn = modules.includes('JOURNAL');
    const inventoryOn = modules.includes('INVENTORY');
    if (!journalOn && !inventoryOn) {
        return { journalEntryId: null, consumed: 0, deductedFromLotId: null, note: 'inventory_disabled' };
    }

    // A line has ONE application on record. Marked again (a retry, or done,
    // un-marked and done over with another dose or day), it keeps its entry and
    // the entry takes the day and the quantity of the latest completion.
    const existingApplication = await db.logEntry.findFirst({
        where: { tenantId: ctx.tenantId, operationParcelId: line.id, type: 'INPUT_APPLICATION' },
        select: { id: true, occurredAt: true },
    });

    const [parcel, product, lineRow] = await Promise.all([
        db.parcel.findFirst({
            where: { id: line.parcelId, tenantId: ctx.tenantId },
            select: { name: true, areaHa: true },
        }),
        db.item.findFirst({
            where: { id: line.productItemId, tenantId: ctx.tenantId },
            select: { id: true, name: true, defaultUnitId: true },
        }),
        // The TREATED area, read from the row rather than taken off `line`
        // (#2284). `line` is a literal the caller builds, and the caller that
        // sets a treated area — `markOperationParcelImpl` — writes it with an
        // `updateMany`, which returns no row, through a three-way branch whose
        // third arm leaves the column UNCHANGED. Reconstructing the effective
        // value from the options would mean duplicating that branch here and
        // keeping the copy in step with it. This runs inside the same
        // transaction and after that write, so the row is the authority.
        db.operationParcel.findFirst({
            where: { id: line.id, tenantId: ctx.tenantId },
            select: { treatedAreaHa: true, completedAt: true },
        }),
    ]);
    if (!parcel || !product) {
        return { journalEntryId: null, consumed: 0, deductedFromLotId: null, note: 'zero_quantity' };
    }

    const units = await db.unit.findMany({
        where: {
            OR: [
                { id: { in: [line.doseUnitId, product.defaultUnitId] } },
                // The unit a rate dose is IN once an area is applied to it, for
                // the record of a dose the product's own unit cannot hold.
                { key: { in: [...RATE_NUMERATOR_KEYS] } },
            ],
        },
        select: { id: true, measure: true, symbol: true, key: true },
    });
    const doseUnit = units.find((u) => u.id === line.doseUnitId);
    const productUnit = units.find((u) => u.id === product.defaultUnitId);

    // Dimensionally-correct consumption over the TREATED area, in
    // `computeAppliedQuantity` so the #2172 correction route recomputes it the
    // same way instead of carrying a second copy of the arithmetic. The unit
    // branches, the legacy fallback and the `treatedAreaHa ?? areaHa` coalesce
    // that #2284 was about are all documented on that module.
    const doseOverArea = {
        doseValue: toNum(line.doseValue),
        treatedAreaHa: lineRow?.treatedAreaHa == null ? null : toNum(lineRow.treatedAreaHa),
        parcelAreaHa: parcel.areaHa === null ? null : toNum(parcel.areaHa),
    };
    const consumed = computeAppliedQuantity({ ...doseOverArea, doseUnit, productUnit });

    // 1 — journal record (the compliant spray record).
    const applied = recordedAppliedQuantity({
        ...doseOverArea,
        doseUnitId: line.doseUnitId,
        productUnitId: product.defaultUnitId,
        units,
    });
    let journalEntryId: string | null = existingApplication?.id ?? null;
    if (existingApplication) {
        await restateApplication(db, ctx, existingApplication, lineRow?.completedAt ?? null, applied);
    } else if (journalOn) {
        // Goes through the audited seam so the auto-generated record gets a
        // CREATE event too — these entries are freely editable, so the audit
        // trail is what makes that safe (see createLogEntryWithAudit).
        // Composed by the SERVER, so it carries a descriptor rather than a
        // finished sentence — `title` is the Bulgarian rendering and
        // `titleKey`/`titleParams` are what it was rendered from. A rendered
        // string keeps no trace of its inputs, which is precisely why the 9
        // rows written in English before #1073 had to be rewritten by a
        // backfill instead of fixed by this edit.
        const composed = await composeInputApplicationTitle({
            product: product.name,
            parcel: parcel.name,
        });
        const entry = await createLogEntryWithAudit(db, ctx, {
            type: 'INPUT_APPLICATION',
            recordedInDiary: line.recordedInDiary ?? false,
            // Spread rather than `?? undefined`: the column is NOT NULL with
            // its own default, so passing an explicit undefined would be a
            // write of nothing, while omitting the key lets the default apply.
            ...(line.treatmentGroupId ? { treatmentGroupId: line.treatmentGroupId } : {}),
            ...(line.occurredAt ? { occurredAt: line.occurredAt } : {}),
            title: composed.title,
            titleKey: composed.titleKey,
            titleParams: composed.titleParams,
            operationParcelId: line.id,
            // No `label`. Same class as the title above: it would be
            // server-authored English on a row a Bulgarian operator reads. It
            // is a QUANTITY label, so the honest fix is to omit it — the
            // measure and unit already say what the number is, and the entry
            // type says what happened to it.
            quantities: applied ? [{ ...applied, label: undefined }] : [],
        }, 'field_operation');
        journalEntryId = entry.id;
    }

    // 2 — the stock. Whether this use is deducted at all, from which lots and
    // what it cost is `syncInputConsumption`'s to say, for this and for every
    // later change of the line.
    const stock = await syncInputConsumption(db, ctx, [line.id], {
        reason: 'USE_CORRECTED',
        subject: { entityType: 'OperationParcel', entityId: line.id },
        recordComesFirst: line.recordedInDiary === true,
    });
    const use = stock.lines.get(line.id);
    const deductedFromLotId = use?.posted[0]?.lotId ?? null;
    const note = existingApplication && !use?.posted.length ? 'already_applied' : applicationNote(use, consumed);

    trace.getActiveSpan()?.setAttributes({
        'ag.operationParcelId': line.id,
        'ag.parcelId': line.parcelId,
        'ag.productItemId': line.productItemId,
        'ag.doseValue': toNum(line.doseValue),
        'ag.consumed': consumed,
        'ag.deductedFromLotId': deductedFromLotId ?? '',
        ...(note ? { 'ag.note': note } : {}),
    });

    // Nothing new was applied when the same line is only reported again.
    return { journalEntryId, consumed: note === 'already_applied' ? 0 : consumed, deductedFromLotId, note };
}

/** What the mark's answer says about the stock, in the words it always used. */
function applicationNote(use: LineStock | undefined, consumed: number): InputApplicationResult['note'] {
    if (use?.overdrawn) return 'over_consumption';
    switch (use?.note) {
        case 'NO_STOCK':
            return 'no_lot_available';
        case 'UNIT_MISMATCH':
            return 'unit_mismatch';
        case 'NO_QUANTITY':
            return 'zero_quantity';
        case 'DIARY_OFF':
            return 'diary_record_only';
        case 'BEFORE_START':
            return 'before_start';
        case 'FAILED':
            return 'stock_failed';
        default:
            return consumed <= 0 ? 'zero_quantity' : undefined;
    }
}

/** Bring an existing application entry to the day and quantity just recorded. */
async function restateApplication(
    db: PrismaTx,
    ctx: RequestContext,
    entry: { id: string; occurredAt: Date },
    occurredAt: Date | null,
    applied: ReturnType<typeof recordedAppliedQuantity>,
): Promise<void> {
    if (occurredAt) await redateReopenedEntry(db, ctx, entry, occurredAt);
    // The one this app wrote. A quantity somebody added by hand is theirs.
    const own = await db.logQuantity.findFirst({
        where: { tenantId: ctx.tenantId, logEntryId: entry.id },
        orderBy: { id: 'asc' },
        select: { id: true },
    });
    if (own) await db.logQuantity.deleteMany({ where: { tenantId: ctx.tenantId, id: own.id } });
    if (applied) {
        await db.logQuantity.create({
            data: { tenantId: ctx.tenantId, logEntryId: entry.id, ...applied } as Prisma.LogQuantityUncheckedCreateInput,
        });
    }
}

// ─── Ledger reconciliation (integrity sweep + drift alerting) ──────

/**
 * Re-walk the tenant's hash-chained stock ledger from scratch AND
 * reconcile every lot's on-hand cache against the authoritative ledger
 * sum — BOTH integrity halves, so an intact chain can't hide a drifted or
 * negative balance. The operator-facing "is my inventory ledger intact?"
 * check, surfaced at `POST /api/t/:slug/admin/ledger-reconciliation`.
 *
 * Observability is deliberately hand-rolled rather than reusing
 * `traceAgUsecase`: a reconciliation that RUNS cleanly but DETECTS drift
 * (no throw) is exactly the event the `AgLedgerReconciliationDrift` SLO
 * alert pages on. So the `ag.operation` metric outcome is keyed on what was
 * FOUND (chain valid AND every cache equal to its ledger sum), not on "did
 * the function throw" — a break or a drifted balance records
 * `ag_outcome="failure"` so the alert fires, while still returning the
 * report to the caller (200, not 500). A lot below zero is reported
 * (`balances.negative`, `healthy: false`) but does NOT fail the metric: the
 * farm used a product before entering its delivery, and the alert is for a
 * ledger that was tampered with. An actual exception also records
 * failure via the `finally`. The span (via `traceUsecase`) carries the
 * full trace.
 */
export async function reconcileStockLedger(ctx: RequestContext): Promise<StockLedgerReconciliation> {
    assertCanAdmin(ctx);
    const startMs = performance.now();
    let intact = false;
    try {
        const verification = await traceUsecase('inventory.reconcileStockLedger', ctx, async () => {
            const result = await runInTenantContext(ctx, async (db) => {
                const chain = await verifyStockChain(db, ctx.tenantId);
                const balances = await verifyLotBalances(db, ctx.tenantId);
                const v: StockLedgerReconciliation = { ...chain, balances };
                // "Passed" means the same here as on the metric below: the
                // chain holds and every cache matches. Lots below zero are
                // named in the sentence, never called a failure.
                const clean = chain.valid && balances.balanced;
                const balanceIssue = balances.drift.length > 0 || balances.negative.length > 0;
                const belowZero = `${balances.negative.length} lot(s) below zero`;
                await logEvent(db, ctx, {
                    action: 'LEDGER_RECONCILIATION_RUN',
                    entityType: 'StockTransaction',
                    entityId: ctx.tenantId,
                    details: clean
                        ? `Stock ledger verified intact: chain OK across ${chain.totalEntries} entries, ${balances.lotsChecked} lot balances reconciled, ${belowZero}`
                        : !chain.valid
                            ? `Stock ledger DRIFT detected at entry ${chain.firstBreakAt} (${chain.firstBreakId})`
                            : `Stock ledger balance drift: ${balances.drift.length} cache mismatch(es), ${belowZero}`,
                    detailsJson: {
                        category: 'data_lifecycle',
                        summary: clean
                            ? `Ledger reconciliation passed (${chain.totalEntries} entries, ${balances.lotsChecked} balances, ${belowZero})`
                            : !chain.valid
                                ? `Ledger reconciliation FAILED — chain drift at entry ${chain.firstBreakAt}`
                                : `Ledger reconciliation FAILED — ${balances.drift.length} balance drift, ${belowZero}`,
                        data: {
                            valid: chain.valid,
                            totalEntries: chain.totalEntries,
                            firstBreakAt: chain.firstBreakAt ?? null,
                            firstBreakId: chain.firstBreakId ?? null,
                            // Balance half — so "verified intact" can't hide a
                            // drifted or negative cache in the history rows.
                            balanced: balances.balanced,
                            balanceHealthy: balances.healthy,
                            lotsChecked: balances.lotsChecked,
                            driftCount: balances.drift.length,
                            negativeCount: balances.negative.length,
                            balanceIssue,
                        },
                    },
                });
                return v;
            });
            trace.getActiveSpan()?.setAttributes({
                'ag.operation': 'inventory.reconcileStockLedger',
                'ag.ledgerValid': result.valid,
                'ag.ledgerEntries': result.totalEntries,
                'ag.balanceHealthy': result.balances.healthy,
                'ag.balanceDriftCount': result.balances.drift.length,
                'ag.balanceNegativeCount': result.balances.negative.length,
                ...(result.firstBreakId ? { 'ag.firstBreakId': result.firstBreakId } : {}),
                ...(result.firstBreakAt !== undefined ? { 'ag.firstBreakAt': result.firstBreakAt } : {}),
            });
            return result;
        });
        intact = verification.valid && verification.balances.balanced;
        return verification;
    } finally {
        recordAgOperationMetrics({
            operation: 'inventory.reconcileStockLedger',
            // Success only when BOTH halves are intact — a drifted balance
            // fires the same alert as a broken chain; a negative one does not.
            success: intact,
            durationMs: Math.round(performance.now() - startMs),
        });
    }
}

/** A past reconciliation run, reconstructed from its audit row. */
export interface LedgerReconciliationRun {
    id: string;
    /** ISO timestamp of the run. */
    runAt: string;
    /** null when the audit row predates the structured payload. */
    valid: boolean | null;
    totalEntries: number | null;
    firstBreakAt: number | null;
    firstBreakId: string | null;
    /**
     * Balance-half status. null on rows written before the balance check
     * was reconciled here (chain-only runs) — the UI degrades to "—".
     */
    balanceHealthy: boolean | null;
    lotsChecked: number | null;
    driftCount: number | null;
    negativeCount: number | null;
    /** Display name (or email) of who ran it; null for system runs. */
    runBy: string | null;
}

/**
 * The reconciliation timeline — every `LEDGER_RECONCILIATION_RUN` audit
 * row, newest first, reshaped from its `detailsJson.data` into the wire
 * DTO the admin Ledger Integrity page renders. The audit log IS the
 * durable record of runs (no separate table), so this is a thin read
 * over `AuditLogRepository.listByAction` (backed by `[tenantId, action]`).
 */
export async function listLedgerReconciliationHistory(
    ctx: RequestContext,
    opts: { take?: number } = {},
): Promise<LedgerReconciliationRun[]> {
    assertCanRead(ctx);
    const rows = await runInTenantContext(ctx, (db) =>
        AuditLogRepository.listByAction(db, ctx, 'LEDGER_RECONCILIATION_RUN', opts.take ?? 50),
    );
    return rows.map((r) => {
        const data = (r.detailsJson as { data?: Record<string, unknown> } | null)?.data ?? {};
        return {
            id: r.id,
            runAt: r.createdAt.toISOString(),
            valid: typeof data.valid === 'boolean' ? data.valid : null,
            totalEntries: typeof data.totalEntries === 'number' ? data.totalEntries : null,
            firstBreakAt: typeof data.firstBreakAt === 'number' ? data.firstBreakAt : null,
            firstBreakId: typeof data.firstBreakId === 'string' ? data.firstBreakId : null,
            balanceHealthy: typeof data.balanceHealthy === 'boolean' ? data.balanceHealthy : null,
            lotsChecked: typeof data.lotsChecked === 'number' ? data.lotsChecked : null,
            driftCount: typeof data.driftCount === 'number' ? data.driftCount : null,
            negativeCount: typeof data.negativeCount === 'number' ? data.negativeCount : null,
            runBy: r.user?.name ?? r.user?.email ?? null,
        };
    });
}

// ─── Harvest → lot wiring (HARVEST_IN + genealogy) ─────────────────

/** What a HARVEST journal entry needs to mint an output lot. */
export interface HarvestLotInput {
    /** The HARVEST LogEntry that produced this lot (provenance link). */
    logEntryId: string;
    /** The harvested-produce Item the new lot holds. */
    itemId: string;
    /** Harvested amount (positive); posted as the HARVEST_IN delta. */
    quantity: number;
    /** Optional explicit lot code; auto-derived from the entry otherwise. */
    lotCode?: string | null;
    /** Storage Location the harvest lot lands in (a barn/silo). */
    locationId?: string | null;
    expiresAt?: string | null;
    /** The field harvested — drives both the recorded provenance and the
     *  DERIVATION genealogy (input lots consumed on this parcel this season). */
    parcelId?: string | null;
    /**
     * When the harvest HAPPENED — the journal entry's `occurredAt`. Bounds the
     * genealogy window from above, and is what the NEXT harvest on the field
     * bounds its own window by (#3504). Required rather than defaulted to now:
     * a backdated harvest defaulting to the moment it was typed would claim
     * inputs from the season after it.
     */
    harvestedAt: Date;
    /** Extra explicit parent lots to link (seed lots not auto-discovered). */
    sourceLotIds?: string[];
    costAmount?: number | null;
    costCurrency?: string | null;
}

export interface HarvestLotResult {
    lotId: string | null;
    lotCode: string | null;
    /** How many DERIVATION genealogy edges were recorded. */
    derivedFrom: number;
    /** The season held more input lots than one harvest links, so some were
     *  not linked (#3504). Absent when nothing was cut. */
    derivationTruncated?: true;
    note?: 'inventory_disabled' | 'item_not_found' | 'zero_quantity';
}

/**
 * Mint the inventory lot a HARVEST journal entry produces, post its
 * HARVEST_IN ledger entry, and record lot genealogy. Runs INSIDE the
 * caller's tenant transaction (`db`) — called from `journal.createLogEntry`
 * when a HARVEST entry carries a `harvest` payload. INVENTORY-module
 * gated: with inventory off the journal entry still stands, no lot is
 * minted. Genealogy: every input lot CONSUMED on `parcelId` in this harvest's
 * season (plus any explicit `sourceLotIds`) becomes a DERIVATION parent of the
 * harvest lot, so the traceability walk threads seed-lot → field → harvest-lot
 * without reaching across seasons. What a season is — loads within 30 days of
 * each other are one harvest, compared by farm day — is
 * `@/lib/inventory/harvest-season`. Links already written before #3504 are
 * append-only and stay as they are.
 */
export async function recordHarvestLot(
    db: PrismaTx,
    ctx: RequestContext,
    input: HarvestLotInput,
): Promise<HarvestLotResult> {
    const modules = resolveEnabledModules(await ModuleSettingsRepository.get(db, ctx));
    if (!modules.includes('INVENTORY')) {
        return { lotId: null, lotCode: null, derivedFrom: 0, note: 'inventory_disabled' };
    }
    if (!(input.quantity > 0)) {
        return { lotId: null, lotCode: null, derivedFrom: 0, note: 'zero_quantity' };
    }

    const item = await InventoryRepository.getItem(db, ctx, input.itemId);
    if (!item) {
        return { lotId: null, lotCode: null, derivedFrom: 0, note: 'item_not_found' };
    }

    const askedCode =
        sanitizePlainText((input.lotCode ?? '').trim()) ||
        `HARV-${new Date().toISOString().slice(0, 10)}-${input.logEntryId.slice(-6)}`;
    // The entry's withdrawn lot keeps its code, and the real harvest of the same
    // entry is usually given the same one, so it is numbered instead of refused.
    const earlier = await db.stockTransaction.findMany({
        where: { tenantId: ctx.tenantId, logEntryId: input.logEntryId, type: 'HARVEST_IN', quantityDelta: { gt: 0 } },
        select: { lot: { select: { lotCode: true } } },
        take: 100,
    });
    const taken = new Set(earlier.map((m) => m.lot.lotCode));
    let lotCode = askedCode;
    for (let n = 2; taken.has(lotCode); n++) lotCode = `${askedCode}-${n}`;

    // Checked before anything is written: an id that is not this farm's lot would
    // break the link's foreign key and answer a 500 for the whole entry. Unknown
    // and another farm's read the same, so the answer says nothing about either.
    const namedLotIds = [...new Set(input.sourceLotIds ?? [])];
    if (namedLotIds.length > 0) {
        const own = await InventoryRepository.getLotsByIds(db, ctx, namedLotIds);
        if (own.length < namedLotIds.length) {
            throw codedBadRequest('SOURCE_LOT_NOT_FOUND', 'One of the source lots named for this harvest was not found.');
        }
    }

    // The season is read BEFORE the lot exists, so the lot can carry the marker
    // saying how its parents were chosen — and AFTER the stock lock, so a
    // harvest of the same field being saved at this moment is waited for and
    // then seen, instead of leaving this one reaching back past it.
    await lockStockLedger(db, ctx);
    const season: HarvestParents = input.parcelId
        ? await findHarvestParents(db, ctx, {
              parcelId: input.parcelId,
              itemId: item.id,
              harvestedAt: input.harvestedAt,
          })
        : { lotIds: [], truncated: false, previousHarvestAt: null };

    const lot = await InventoryRepository.createLot(db, ctx, {
        itemId: item.id,
        lotCode,
        unitId: item.defaultUnitId,
        locationId: input.locationId ?? null,
        // Guarded at the DOOR, not here. The only caller is `journal.ts:325`,
        // which passes `data.harvest.expiresAt` from `HarvestLotPayloadSchema`
        // — `instantTimestamp()` since #1559 — so an unparseable value cannot
        // reach this line today. `yield-record.ts` discusses this function but
        // does not call it (grep: 0 call sites).
        //
        // That makes this safe and FRAGILE in the way #1557 was: a second
        // caller with its own schema would bypass the check, exactly as
        // `/farm-tasks` bypassed the one protecting `/tasks` on a shared write
        // site. If one is added, validate at that door too.
        expiresAt: input.expiresAt ? new Date(input.expiresAt) : null,
        receivedAt: new Date(),
        attributesJson: {
            ...(input.parcelId ? { harvestedFromParcelId: input.parcelId } : {}),
            derivationWindow: harvestDerivationWindow({
                previousHarvestAt: season.previousHarvestAt,
                harvestedAt: input.harvestedAt,
                truncated: season.truncated,
                explicitParentLotIds: namedLotIds,
            }),
        },
    });

    // HARVEST_IN — the output stock, chained + linked to the journal entry.
    await appendStockTransaction(db, ctx, {
        lotId: lot.id,
        type: 'HARVEST_IN',
        quantityDelta: input.quantity,
        unitId: lot.unitId,
        logEntryId: input.logEntryId,
        costAmount: input.costAmount ?? null,
        costCurrency: input.costCurrency ?? null,
        actorUserId: ctx.userId ?? null,
    });

    // Genealogy — the season's input lots + any explicit sources.
    const named = new Set(namedLotIds);
    const parentIds = new Set<string>([...namedLotIds, ...season.lotIds]);
    const derivationTruncated = season.truncated;
    if (derivationTruncated) {
        logger.warn('harvest genealogy cut at the parent cap — some consumed lots not linked', {
            component: 'usecase',
            operation: 'inventory.recordHarvestLot',
            tenantId: ctx.tenantId,
            lotId: lot.id,
            parcelId: input.parcelId,
            linked: season.lotIds.length,
        });
    }
    const { created: derivedFrom } = await appendLotLinks(
        db,
        ctx,
        [...parentIds].map((parentLotId) => ({
            parentLotId,
            childLotId: lot.id,
            type: 'DERIVATION' as const,
            logEntryId: input.logEntryId,
            // Which of the two it was, kept on the link: the trace says so.
            note: named.has(parentLotId) ? DERIVATION_LINK_NOTE.NAMED : DERIVATION_LINK_NOTE.FIELD,
        })),
    );

    await logEvent(db, ctx, {
        action: 'HARVEST_LOT_CREATED',
        entityType: 'InventoryLot',
        entityId: lot.id,
        details: `Harvest produced lot ${lot.lotCode} of ${item.name} (${input.quantity})`,
        detailsJson: {
            category: 'entity_lifecycle',
            entityName: 'InventoryLot',
            operation: 'created',
            after: {
                itemId: item.id,
                lotCode: lot.lotCode,
                quantity: input.quantity,
                derivedFrom,
                ...(derivationTruncated ? { derivationTruncated: true } : {}),
            },
            summary: `Harvest lot ${lot.lotCode} created from ${derivedFrom} input lot(s)`,
        },
    });

    // A harvest typed in after a later one moves where that one's season began.
    if (input.parcelId) {
        await relinkFieldHarvests(db, ctx, {
            parcelIds: [input.parcelId],
            since: input.harvestedAt,
            reason: 'harvest_recorded',
        });
    }

    return {
        lotId: lot.id,
        lotCode: lot.lotCode,
        derivedFrom,
        ...(derivationTruncated ? { derivationTruncated: true as const } : {}),
    };
}

// ─── Withdrawing a harvest recorded by mistake ─────────────────────

export interface WithdrawHarvestResult {
    id: string;
    withdrawnAt: Date;
    quantityOnHand: number;
    /** How much stock this call wrote off; 0 when none was left. */
    writtenOff: number;
    /** The harvest had been withdrawn already, so this call changed nothing. */
    alreadyWithdrawn: boolean;
    /** The harvest was also counted as yield, and that record still stands. */
    yieldRecordId: string | null;
}

/**
 * Withdraw a harvest that never happened, or happened on another field.
 *
 * The lot and its ledger rows are append-only, so nothing is deleted: the stock
 * still on hand is written off with an ADJUSTMENT, the lot is stamped
 * `withdrawnAt`, and from then on it does not end its field's season. Harvests
 * recorded after it are re-read at once, so the real one gets the inputs this
 * one had cut it off from.
 *
 * Stock that already left the lot (sold, blended, consumed) stays as recorded:
 * only what remains is written off. A YieldRecord made from the same entry is
 * NOT removed; its id comes back so the caller can say so.
 *
 * Safe to repeat: the second call answers with the first one's result.
 */
export async function withdrawHarvestLot(
    ctx: RequestContext,
    lotId: string,
    reason: string,
): Promise<WithdrawHarvestResult> {
    assertCanWrite(ctx);
    const cleanReason = sanitizePlainText(reason ?? '');
    if (!cleanReason) throw codedBadRequest('WITHDRAW_REASON_REQUIRED', 'Say why this harvest is withdrawn.');
    return runInTenantContext(ctx, async (db) => {
        await lockStockLedger(db, ctx);
        const lot = await InventoryRepository.getLot(db, ctx, lotId);
        if (!lot) throw codedNotFound('LOT_NOT_FOUND', 'That lot was not found.');
        const harvest = await InventoryRepository.getHarvestOfLot(db, ctx, lotId);
        if (!harvest) {
            throw codedConflict(
                'LOT_NOT_A_HARVEST',
                'Only a lot made by a harvest can be withdrawn. Correct this lot with a stock adjustment instead.',
            );
        }
        const yieldRecord = harvest.logEntryId
            ? await db.yieldRecord.findFirst({
                  where: { tenantId: ctx.tenantId, logEntryId: harvest.logEntryId, deletedAt: null },
                  select: { id: true },
              })
            : null;
        const onHand = toNum(lot.quantityOnHand);
        if (lot.withdrawnAt) {
            return {
                id: lot.id,
                withdrawnAt: lot.withdrawnAt,
                quantityOnHand: onHand,
                writtenOff: 0,
                alreadyWithdrawn: true,
                yieldRecordId: yieldRecord?.id ?? null,
            };
        }

        const withdrawnAt = new Date();
        const writtenOff = onHand > 0 ? onHand : 0;
        if (writtenOff > 0) {
            await appendStockTransaction(db, ctx, {
                lotId,
                type: 'ADJUSTMENT',
                quantityDelta: -writtenOff,
                unitId: lot.unit.id,
                reason: cleanReason,
                disallowNegative: true,
                idempotencyKey: withdrawalKey(lotId),
            });
        }
        await db.inventoryLot.updateMany({
            where: { id: lotId, tenantId: ctx.tenantId },
            data: { withdrawnAt },
        });

        const parcelId =
            harvestedFromParcelId(lot.attributesJson) ?? harvest.logEntry?.operationParcel?.parcelId ?? null;
        await logEvent(db, ctx, {
            action: 'HARVEST_LOT_WITHDRAWN',
            entityType: 'InventoryLot',
            entityId: lotId,
            details: `Withdrew harvest lot ${lot.lotCode} (${writtenOff} ${lot.unit.symbol} written off): ${cleanReason}`,
            detailsJson: {
                category: 'custom',
                summary: `Harvest lot ${lot.lotCode} withdrawn`,
                data: { lotId, logEntryId: harvest.logEntryId, parcelId, writtenOff, reason: cleanReason },
            },
        });
        if (parcelId && harvest.logEntry) {
            await relinkFieldHarvests(db, ctx, {
                parcelIds: [parcelId],
                since: harvest.logEntry.occurredAt,
                reason: 'harvest_withdrawn',
            });
        }
        return {
            id: lot.id,
            withdrawnAt,
            quantityOnHand: onHand - writtenOff,
            writtenOff,
            alreadyWithdrawn: false,
            yieldRecordId: yieldRecord?.id ?? null,
        };
    });
}

// ─── Traceability walk (seed-lot → field → harvest-lot) ────────────

export interface TraceLotField {
    id: string;
    name: string;
    /** Some of this lot was used on the field with no journal entry (the JOURNAL module was off). Absent otherwise. */
    usedWithoutJournalEntry?: true;
}

export interface TraceLotNode {
    id: string;
    lotCode: string;
    item: { id: string; name: string; category: string };
    unitSymbol: string;
    quantityOnHand: number;
    /** Fields this lot touched — consumed-on parcels + (harvest) source field. */
    fields: TraceLotField[];
    /** Did the harvest that made this lot name its field? null when no harvest is known to have made it. */
    harvestFieldRecorded: boolean | null;
    /** When this lot's harvest was withdrawn as a mistake; null for every other lot. */
    withdrawnAt: Date | null;
    /** Levels from the root at first visit, in this lot's direction (the root is 0). */
    depth: number;
    /**
     * How the walk reached this lot: ONE shortest path back to the root, read
     * off the walk's parent pointers (`walkBounded`). Present on every
     * ancestor and descendant, absent on the root. It is a witness that the
     * lot is reachable, never a claim that no other path exists.
     */
    witness?: TraceLotWitness;
    /**
     * Of an ancestor: how much of the traced lot is from it. Of a descendant: how
     * much of THAT lot has the traced one in it (#4038). `share` is null when not
     * known, and `atLeast` says that the walk was cut, so there may be more.
     * `overHarvest`: grown with it, and not made of it. Absent on the root.
     */
    amount?: LotShare & { atLeast: boolean };
}

export interface TraceWitnessStep {
    linkId: string;
    type: string;
    parentLotId: string;
    childLotId: string;
    /**
     * For a DERIVATION step: `true` when the harvest (child) lot was recorded
     * under the season rule and its season still holds this link; `false` when
     * the harvest predates the rule, or a later correction left this link
     * outside its season. `null` for a MERGE or SPLIT step, where no season
     * applies. `seasonState` says which, and whether an earlier harvest was
     * found at all.
     */
    seasonBounded: boolean | null;
    /** `null` for a MERGE or SPLIT step. */
    seasonState: DerivationSeasonState | null;
    /** How a DERIVATION link was made; `null` for a MERGE or SPLIT step. */
    origin: DerivationLinkOrigin | null;
}

export interface TraceLotWitness {
    /** The root first, this lot last. */
    lotIds: string[];
    /** `steps[i]` is the link between `lotIds[i]` and `lotIds[i + 1]`. */
    steps: TraceWitnessStep[];
}

export interface TraceLotEdge {
    linkId: string;
    parentLotId: string;
    childLotId: string;
    type: string;
    /** As on a witness step, so a link no path runs over is labelled too. */
    seasonState: DerivationSeasonState | null;
    origin: DerivationLinkOrigin | null;
}

/** A use of a lot on a field that the linked harvests may not account for. */
export interface TraceUnharvestedUse {
    lotId: string;
    field: { id: string; name: string };
    /** The latest such use. */
    lastUsedAt: Date;
    /**
     * `true`: the field was harvested since, but no harvest linked to this lot
     * holds the use. `false`: no harvest that went into stock, or was done as
     * field work, is known there since. A yield record or a plain diary entry
     * may still say otherwise: neither is read here.
     */
    harvestedSince: boolean;
    /** The use came after a linked harvest on the same farm day, with none later: a second crop would be in no list. */
    harvestedSameDay: boolean;
}

export type TraceLotResult = TraceLots & TraceDocuments;

interface TraceLots {
    root: TraceLotNode;
    /** Upstream input/seed lots (BFS up the genealogy graph). */
    ancestors: TraceLotNode[];
    /** Downstream harvest/output lots (BFS down). */
    descendants: TraceLotNode[];
    edges: TraceLotEdge[];
    /**
     * Whether each direction's walk read every reachable lot, or which bound
     * cut it (`DEPTH`, `WIDTH`). See `@/lib/inventory/trace-walk`. Upstream
     * can also be cut by `DERIVATION`: a harvest in it had more input lots than
     * one harvest links, so some were never recorded as links at all. Either can
     * be cut by `MISSING_LOT`: a link leads to a lot whose own record was not
     * found, so it is in `edges` and in no list.
     */
    completeness: { upstream: TraceDirectionCompleteness; downstream: TraceDirectionCompleteness };
    /** The lots' `fields` are not the whole list: more uses were recorded than one trace reads. */
    fieldsTruncated: boolean;
    /**
     * Where the traced lot, or a lot made from it, was used on a field and the
     * linked harvests may not hold what it went into. The traced lot's own come first. Not asked of the
     * lots above it: each has a trace of its own.
     */
    unharvestedUses: TraceUnharvestedUse[];
    /** There were more of them than one trace lists. */
    unharvestedUsesTruncated: boolean;
    /** Harvests in the traced lot, its own or blended into it, that were made inside a spray's waiting period (#4041). */
    earlyHarvests: EarlyGrain[];
    /** Harvests in it after a spray with no period recorded, and no other: nobody can say if they were late enough (#4060). */
    unclearHarvests: UnclearGrain[];
    /** Not all of it was worked out: there may be more. */
    earlyHarvestsTruncated: boolean;
}

/**
 * Walk a lot's provenance both ways: ancestors (the seed/input lots it
 * derives from) and descendants (the harvest lots derived from it),
 * annotating every lot with the fields it touched. This is the
 * food-safety recall query — "given this seed lot, which fields and which
 * harvest lots are implicated?" and its inverse.
 */
/**
 * Say when a trace was cut (A5). The response already carries `completeness`;
 * this is the operator's half, so a cut trace in production is a line in the
 * app log (ids, reasons and counts only) and a count, rather than something
 * only the person who opened the lot ever saw. One line per cut trace, one
 * count per cut direction; a whole trace says nothing.
 */
function reportTraceCut(
    rootLotId: string,
    upstream: TraceDirectionCompleteness,
    downstream: TraceDirectionCompleteness,
    fieldsTruncated: boolean,
): void {
    if (upstream.status !== 'TRUNCATED' && downstream.status !== 'TRUNCATED' && !fieldsTruncated) return;
    logger.info('lot trace cut', {
        component: 'inventory',
        lotId: rootLotId,
        upstream: upstream.status === 'TRUNCATED' ? upstream.reasons.join(',') : 'COMPLETE',
        downstream: downstream.status === 'TRUNCATED' ? downstream.reasons.join(',') : 'COMPLETE',
        fields: fieldsTruncated ? 'CUT' : 'COMPLETE',
    });
    for (const [direction, c] of [['upstream', upstream], ['downstream', downstream]] as const) {
        if (c.status !== 'TRUNCATED') continue;
        recordTraceTruncated({ direction, reason: c.reasons.join(',') });
    }
}

/**
 * How long one trace may hold its transaction. The default is 5 s. The widest
 * trace the bounds allow (12,000 lots) takes under 2 s alone, and more than 5 s
 * when a full pool of them runs at once, which answered a 500 in a recall. Read
 * only, so waiting costs a connection and nothing else.
 */
const TRACE_TRANSACTION_TIMEOUT_MS = 20_000;

export async function traceLot(ctx: RequestContext, rootLotId: string): Promise<TraceLotResult> {
    assertCanRead(ctx);
    return runInTenantContext(ctx, async (db) => {
        const [root] = await InventoryRepository.getLotsByIds(db, ctx, [rootLotId]);
        if (!root) throw codedNotFound('LOT_NOT_FOUND', 'That lot was not found.');

        // BFS up (ancestors) and down (descendants), one batched query per
        // level, each direction with its own visited set. Both bounds are
        // observed and reported, never silent (`walkBounded`).
        const started = Date.now();
        let walkReads = 0;
        const counted = <T>(read: Promise<T>): Promise<T> => {
            walkReads += 1;
            return read;
        };
        const up = await walkBounded({
            rootId: rootLotId,
            readLevel: (frontier, take) => counted(InventoryRepository.listParentLinks(db, ctx, frontier, take)),
            neighbourOf: (l) => l.parentLotId,
            hasUnvisitedNeighbour: (frontier, visited) =>
                counted(InventoryRepository.hasUnvisitedParent(db, ctx, frontier, visited)),
        });
        const down = await walkBounded({
            rootId: rootLotId,
            readLevel: (frontier, take) => counted(InventoryRepository.listChildLinks(db, ctx, frontier, take)),
            neighbourOf: (l) => l.childLotId,
            hasUnvisitedNeighbour: (frontier, visited) =>
                counted(InventoryRepository.hasUnvisitedChild(db, ctx, frontier, visited)),
        });
        const ancestorIds = up.reached;
        const descendantIds = down.reached;
        // One line per trace (A5.2): the size and cost of the walk, no names.
        logger.info('lot traced', {
            component: 'inventory',
            lotId: rootLotId,
            nodes: 1 + ancestorIds.length + descendantIds.length,
            walkReads,
            walkMs: Date.now() - started,
        });

        const allIds = [rootLotId, ...ancestorIds, ...descendantIds];
        const lots = await InventoryRepository.getLotsByIds(db, ctx, allIds);
        const byId = new Map(lots.map((l) => [l.id, l]));

        const labelsOf = (l: (typeof up.links)[number]) =>
            l.type === 'DERIVATION'
                ? {
                      seasonState: derivationSeasonState(byId.get(l.childLotId)?.attributesJson, l.parentLotId),
                      origin: derivationLinkOrigin(l.note),
                  }
                : { seasonState: null, origin: null };
        const edges: TraceLotEdge[] = [...up.links, ...down.links].map((l) => ({
            linkId: l.id,
            parentLotId: l.parentLotId,
            childLotId: l.childLotId,
            type: l.type,
            ...labelsOf(l),
        }));

        // A harvest whose own inputs were cut when it was recorded has parents
        // no link names, so the walk cannot have read every lot above it.
        // Downstream is unaffected: that harvest was itself reached.
        const upwards = new Set([rootLotId, ...ancestorIds]);
        const inputsCut = lots.some((l) => upwards.has(l.id) && readDerivationWindow(l.attributesJson)?.truncated);
        // A link to a lot whose record is gone is a lot this trace cannot list.
        // The foreign keys make it very unlikely; dropping it in silence under
        // COMPLETE would be a false all-clear.
        const withFacts = (
            walked: TraceDirectionCompleteness,
            reached: string[],
            derivationCut: boolean,
        ): TraceDirectionCompleteness => {
            const reasons = [...walked.reasons];
            if (derivationCut) reasons.push('DERIVATION');
            if (reached.some((id) => !byId.has(id))) reasons.push('MISSING_LOT');
            return { status: reasons.length ? 'TRUNCATED' : 'COMPLETE', reasons };
        };
        const upstream = withFacts(up.completeness, ancestorIds, inputsCut);
        const downstream = withFacts(down.completeness, descendantIds, false);

        // Fields per lot: consumed-on parcels + (harvest) recorded source field.
        const consumed = await InventoryRepository.findConsumptionFields(db, ctx, allIds, rootLotId);
        // Where the traced lot, and what was made from it, went with nothing to show for it.
        const unharvested = await InventoryRepository.findUnharvestedUses(
            db,
            ctx,
            [rootLotId, ...descendantIds],
            rootLotId,
        );
        reportTraceCut(rootLotId, upstream, downstream, consumed.truncated);
        const fieldsByLot = new Map<string, Map<string, TraceLotField>>();
        const addField = (lotId: string, id: string, name: string | undefined, withoutEntry: boolean) => {
            if (!name) return;
            if (!fieldsByLot.has(lotId)) fieldsByLot.set(lotId, new Map());
            const held = fieldsByLot.get(lotId)!.get(id);
            fieldsByLot.get(lotId)!.set(id, {
                id,
                name,
                ...(withoutEntry || held?.usedWithoutJournalEntry ? { usedWithoutJournalEntry: true as const } : {}),
            });
        };
        // Harvest lots record their source field on the lot. One read names them all.
        const touched: { lotId: string; parcelId: string; withoutEntry?: boolean }[] = [...consumed.pairs];
        for (const l of lots) {
            const parcelId = harvestedFromParcelId(l.attributesJson);
            if (parcelId) touched.push({ lotId: l.id, parcelId });
        }
        let fieldNameById = new Map<string, string>();
        const fieldIds = new Set([...touched, ...unharvested.uses].map((p) => p.parcelId));
        if (fieldIds.size) {
            const parcels = await db.parcel.findMany({
                where: { tenantId: ctx.tenantId, id: { in: [...fieldIds] } },
                select: { id: true, name: true },
            });
            fieldNameById = new Map(parcels.map((p) => [p.id, p.name]));
            for (const p of touched) addField(p.lotId, p.parcelId, fieldNameById.get(p.parcelId), p.withoutEntry === true);
        }

        // Grain that was harvested too early, its own or blended into it.
        const harvests: HarvestLot[] = lots.flatMap((l) => {
            const [parcelId, at] = [harvestedFromParcelId(l.attributesJson), readDerivationWindow(l.attributesJson)?.harvestedAt];
            return upwards.has(l.id) && parcelId && at && !l.withdrawnAt
                ? [{ lotId: l.id, parcelId, parcel: fieldNameById.get(parcelId) ?? parcelId, day: farmDayOf(new Date(at)) }] : [];
        });
        const days = harvests.map((h) => h.day).sort();
        const early = days.length === 0 ? { found: [], unclear: [], cut: false } : earlyGrainIn(
            rootLotId,
            harvests,
            up.links.filter((l) => l.type === 'MERGE').map((l) => ({ from: l.parentLotId, into: l.childLotId })),
            (await spraysBefore(db, ctx, { parcelIds: harvests.map((h) => h.parcelId) }, days.at(-1)!, days[0]))
                .map((s) => ({ id: s.id, entryId: s.entryId, parcelId: s.parcelId, parcel: s.parcel, product: s.product, day: s.sprayedOn, periodDays: s.periodDays, register: [] })),
        );

        const withWitness = (node: TraceLotNode, witness: TraceLotWitness | undefined): TraceLotNode =>
            witness ? { ...node, witness } : node;

        // How much, over every path. One read, and only when a blend kept its amounts.
        const amountLinks = (links: typeof up.links): AmountLink[] =>
            links.map((l) => ({ ...l, quantity: l.quantity == null ? null : Number(l.quantity) }));
        const [linksUp, linksDown] = [amountLinks(up.links), amountLinks(down.links)];
        const blends = [...linksUp, ...linksDown].filter((l) => l.type === 'MERGE' && l.quantity !== null).map((l) => l.childLotId);
        const received = blends.length > 0 ? await InventoryRepository.sumReceived(db, ctx, [...new Set(blends)]) : new Map<string, number>();
        const above = sharesAbove(rootLotId, linksUp, received);
        const below = sharesBelow(rootLotId, linksDown, received);
        const withAmount = (node: TraceLotNode, shares: Map<string, LotShare>, whole: TraceDirectionCompleteness): TraceLotNode => {
            const share = shares.get(node.id);
            return share ? { ...node, amount: { ...share, atLeast: whole.status === 'TRUNCATED' } } : node;
        };

        // One path back to the root per lot, read off the parent pointers the
        // walk already holds — no read. `back` is the lot one level nearer the
        // root across a pointer link, in that direction.
        const witnessOf = (
            id: string,
            pointers: Map<string, (typeof up.links)[number]>,
            back: (l: (typeof up.links)[number]) => string,
        ): TraceLotWitness | undefined => {
            const lotIds = [id];
            const reversed: TraceWitnessStep[] = [];
            let at = id;
            while (at !== rootLotId) {
                const l = pointers.get(at);
                // Every reached lot has a pointer; a missing one (never
                // expected) leaves the node without a witness, not a wrong one.
                if (!l || reversed.length > pointers.size) return undefined;
                const { seasonState, origin } = labelsOf(l);
                reversed.push({
                    linkId: l.id,
                    type: l.type,
                    parentLotId: l.parentLotId,
                    childLotId: l.childLotId,
                    seasonBounded:
                        seasonState === null
                            ? null
                            : seasonState !== 'NOT_BOUNDED' && seasonState !== 'OUTSIDE_SEASON',
                    seasonState,
                    origin,
                });
                at = back(l);
                lotIds.push(at);
            }
            return { lotIds: lotIds.reverse(), steps: reversed.reverse() };
        };

        const toNode = (l: (typeof lots)[number], depth: number): TraceLotNode => ({
            id: l.id,
            lotCode: l.lotCode,
            item: { id: l.item.id, name: l.item.name, category: l.item.category },
            unitSymbol: l.unit.symbol,
            quantityOnHand: toNum(l.quantityOnHand),
            fields: [...(fieldsByLot.get(l.id)?.values() ?? [])],
            harvestFieldRecorded: harvestFieldRecorded(l.attributesJson),
            withdrawnAt: l.withdrawnAt,
            depth,
        });

        const documents = await readTraceDocuments(db, ctx, rootLotId, [...ancestorIds, ...descendantIds]);

        return {
            root: toNode(byId.get(rootLotId)!, 0),
            ancestors: ancestorIds
                .map((id) => byId.get(id))
                .filter(Boolean)
                .map((l) => withAmount(withWitness(toNode(l!, up.depthById.get(l!.id)!), witnessOf(l!.id, up.parentLinkById, (k) => k.childLotId)), above, upstream)),
            descendants: descendantIds
                .map((id) => byId.get(id))
                .filter(Boolean)
                .map((l) => withAmount(withWitness(toNode(l!, down.depthById.get(l!.id)!), witnessOf(l!.id, down.parentLinkById, (k) => k.parentLotId)), below, downstream)),
            edges,
            completeness: { upstream, downstream },
            fieldsTruncated: consumed.truncated,
            unharvestedUses: unharvested.uses.map((u) => ({
                lotId: u.lotId,
                field: { id: u.parcelId, name: fieldNameById.get(u.parcelId) ?? u.parcelId },
                lastUsedAt: u.lastUsedAt,
                harvestedSince: u.harvestedSince,
                harvestedSameDay: u.harvestedSameDay,
            })),
            unharvestedUsesTruncated: unharvested.truncated,
            earlyHarvests: early.found,
            unclearHarvests: early.unclear,
            earlyHarvestsTruncated: early.cut,
            ...documents,
        };
    }, { timeout: TRACE_TRANSACTION_TIMEOUT_MS });
}
