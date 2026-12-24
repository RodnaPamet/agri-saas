import { RequestContext } from '../types';
import { assertCanRead, assertCanWrite, assertCanAdmin } from '../policies/common';
import { logEvent } from '../events/audit';
import { badRequest, codedBadRequest, codedConflict, codedNotFound } from '@/lib/errors/types';
import { isUniqueViolation, uniqueViolationTargets } from '@/lib/errors/prisma';
import { isStoredAsEuro } from '@/lib/grain/currencies';
import { requestDigest } from '@/lib/http/request-digest';
import { runInTenantContext } from '@/lib/db-context';
import { lockReplayKey } from '@/lib/db/replay-lock';
import type { PrismaTx } from '@/lib/db-context';
import { sanitizePlainText } from '@/lib/security/sanitize';
import type { Prisma } from '@prisma/client';
import { InventoryRepository } from '../repositories/InventoryRepository';
import { LocationRepository } from '../repositories/LocationRepository';
import { composeInputApplicationTitle } from '@/lib/journal/auto-title';
import { createLogEntryWithAudit } from './journal-write';
import { isConsumptionReversed } from './stock-consumption';
import { ModuleSettingsRepository } from '../repositories/ModuleSettingsRepository';
import { AuditLogRepository } from '../repositories/AuditLogRepository';
import { resolveEnabledModules } from '@/lib/modules';
import {
    appliedQuantityInUnit,
    computeAppliedQuantity,
    recordedAppliedQuantity,
} from '@/lib/units/applied-quantity';
import { RATE_NUMERATOR_KEYS } from '@/lib/units/unit-conversion';
import { storedUnitCost } from '@/lib/inventory/stored-unit-cost';
import { walkBounded, type TraceDirectionCompleteness } from '@/lib/inventory/trace-walk';
import {
    appendStockTransaction,
    appendLotLink,
    verifyStockChain,
    verifyLotBalances,
    type StockAppendInput,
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
    });
}

/** The key names a record made from a DIFFERENT body, so there is no answer to repeat. */
export function keyReused() {
    return codedConflict(
        'IDEMPOTENCY_KEY_REUSED',
        'That key was already used for a different request. Send the new one with a new key.',
    );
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
    item: { id: string; name: string; defaultUnitId: string },
    write: LotWrite,
): Promise<{ id: string; lotCode: string; unitId: string }> {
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
            ...(write.supplier
                ? { attributesJson: { supplier: write.supplier } satisfies Prisma.InputJsonValue }
                : {}),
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

    return lot;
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

export async function receiveStock(
    ctx: RequestContext,
    lotId: string,
    quantity: number,
    idempotencyKey?: string | null,
) {
    assertCanWrite(ctx);
    if (!(quantity > 0)) throw badRequest('Receipt quantity must be positive.');
    return runInTenantContext(ctx, async (db) => {
        const lot = await InventoryRepository.getLot(db, ctx, lotId);
        if (!lot) throw codedNotFound('LOT_NOT_FOUND', 'That lot was not found.');
        const res = await appendStockTransaction(db, ctx, {
            lotId,
            type: 'RECEIPT',
            quantityDelta: quantity,
            unitId: lot.unit.id,
            idempotencyKey: movementKey('receive', lotId, idempotencyKey),
        });
        // A re-send moved nothing, so it is not audited as a second receipt.
        if (res.deduplicated) return { quantityOnHand: res.quantityOnHand, entryHash: res.entryHash };
        await logEvent(db, ctx, {
            action: 'STOCK_RECEIVED',
            entityType: 'InventoryLot',
            entityId: lotId,
            details: `Received ${quantity} ${lot.unit.symbol} into lot ${lot.lotCode}`,
            detailsJson: {
                category: 'custom',
                summary: `Stock received into lot ${lot.lotCode}`,
                data: { lotId, quantity, onHand: res.quantityOnHand },
            },
        });
        return { quantityOnHand: res.quantityOnHand, entryHash: res.entryHash };
    });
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
        const lot = await InventoryRepository.getLot(db, ctx, lotId);
        if (!lot) throw codedNotFound('LOT_NOT_FOUND', 'That lot was not found.');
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
            idempotencyKey: movementKey('adjust', lotId, idempotencyKey),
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
        // A diary-recorded treatment: the journal entry was written and the
        // stock arm was deliberately skipped (owner ruling 2026-10-13, #1740).
        // Distinct from `inventory_disabled`, which says the MODULE is off —
        // a caller that conflated them could not tell a farm with no stock
        // tracking from a farm whose diary does not touch it.
        | 'diary_record_only'
        // The dose cannot be expressed in the unit the lot is kept in (litres
        // used, kilograms in the store), so stock was left ALONE: there is no
        // honest number to take off. The journal entry was still written, in
        // the unit the farmer used.
        | 'unit_mismatch';
}

/**
 * Emit the field record + stock effect of completing a spray line.
 * Runs INSIDE the caller's tenant transaction (`db`). Module-gated via a
 * non-throwing read of TenantModuleSettings on the same handle (so no
 * nested transaction): JOURNAL drives the LogEntry, INVENTORY drives the
 * CONSUMPTION. Lot selection is FEFO; if the product has no lot with
 * stock, or the dose cannot be expressed in the lot's unit, the
 * consumption is skipped (the journal record still stands).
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

    // Idempotency guard (layer 1): a spray line is applied at most once.
    // If an INPUT_APPLICATION journal entry already exists for this
    // operationParcelId, this is a retry / double-click — return the
    // existing entry without minting a duplicate record or a second
    // CONSUMPTION. The race-safe DB backstop is the `spray:<id>` dedup key
    // on the CONSUMPTION append below (layer 2), serialised by the stock
    // advisory lock.
    const existingApplication = await db.logEntry.findFirst({
        where: { tenantId: ctx.tenantId, operationParcelId: line.id, type: 'INPUT_APPLICATION' },
        select: { id: true },
    });
    if (existingApplication) {
        return {
            journalEntryId: existingApplication.id,
            consumed: 0,
            deductedFromLotId: null,
            note: 'already_applied',
        };
    }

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
            select: { treatedAreaHa: true },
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
    let journalEntryId: string | null = null;
    if (journalOn) {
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
        const applied = recordedAppliedQuantity({
            ...doseOverArea,
            doseUnitId: line.doseUnitId,
            productUnitId: product.defaultUnitId,
            units,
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

    // 2 — stock effect (CONSUMPTION) against the FEFO lot.
    let deductedFromLotId: string | null = null;
    let note: InputApplicationResult['note'];
    // Owner ruling 2026-10-13 (#1740): a treatment recorded in the diary does
    // NOT deduct stock. The Дневник is a compliance record; stock stays
    // managed through Задачи and adjustments.
    //
    // DERIVED from `recordedInDiary` rather than carried as its own flag, so
    // the policy is structural: there is no way to record a diary treatment
    // that deducts, and a caller cannot violate the ruling by forgetting a
    // second field. The journal entry above is still written — that is the
    // JOURNAL module and the whole point of the record — and only the stock
    // arm is suppressed.
    //
    // The accepted cost, stated because it is real: a farm that uses the
    // diary as its main entry point will see stock drift ABOVE reality, since
    // the product was used and the ledger was not told.
    const recordOnly = line.recordedInDiary === true;
    if (recordOnly) note = 'diary_record_only';
    if (inventoryOn && consumed > 0 && !recordOnly) {
        const lot = await InventoryRepository.getFefoLot(db, ctx, product.id);
        // In the unit the LOT is kept in, straight from the dose, or `null`.
        // `consumed` is in the PRODUCT's unit, and posting it under the lot's
        // unit id took 20 kilograms off the store for 20 litres used.
        const drawn = lot
            ? appliedQuantityInUnit({ ...doseOverArea, doseUnit }, lot.unit.key)
            : null;
        if (!lot) {
            note = 'no_lot_available';
        } else if (drawn === null) {
            note = 'unit_mismatch';
            logger.warn('spray dose cannot be expressed in the lot unit — stock left alone', {
                component: 'usecase',
                operation: 'inventory.recordInputApplication',
                tenantId: ctx.tenantId,
                lotId: lot.id,
                operationParcelId: line.id,
                doseUnitId: line.doseUnitId,
                lotUnitId: lot.unitId,
            });
        } else if (drawn <= 0) {
            // A few grams against a lot kept in tonnes round to nothing.
            note = 'zero_quantity';
        } else {
            // ── Value the draw-down ────────────────────────────────────
            //
            // `unitCostAmount` is the lot's per-unit acquisition cost. It
            // was written at lot creation and read by NOTHING, so every
            // CONSUMPTION posted a null costAmount and the product's input
            // cost — the dominant variable cost on a real farm — reported
            // as exactly zero everywhere it was summed.
            //
            // Dimensional care: the price is per unit of the LOT, and `drawn`
            // is in the lot's unit, so the product of the two is money. (It
            // used to multiply the product-unit quantity, and had to leave the
            // draw-down unvalued whenever the two units differed.)
            const unitCost = lot.unitCostAmount == null ? null : Number(lot.unitCostAmount);
            const consumptionCost =
                unitCost != null
                    ? // StockTransaction.costAmount is Decimal(14,2).
                      Math.round(drawn * unitCost * 100) / 100
                    : null;

            const consumption: StockAppendInput = {
                lotId: lot.id,
                type: 'CONSUMPTION',
                quantityDelta: -drawn,
                unitId: lot.unitId,
                logEntryId: journalEntryId,
                actorUserId: ctx.userId ?? null,
                costAmount: consumptionCost,
                costCurrency: lot.unitCostCurrency ?? null,
                // Idempotency layer 2 (race-safe DB backstop): keyed on the
                // STABLE operationParcelId, never the per-call logEntryId, so
                // a concurrent retry can't double-deduct the lot.
                idempotencyKey: `spray:${line.id}`,
                // Intentionally NOT disallowNegative: the spray HAPPENED, so
                // the ledger records the true consumption for traceability
                // even when it exceeds tracked stock. Clamping would falsify
                // the food-safety record; splitting across lots would break
                // the single-key idempotency this path relies on. An
                // over-draw surfaces here (note + warn) and is durably
                // flagged by verifyLotBalances at reconciliation.
            };
            let res = await appendStockTransaction(db, ctx, consumption);
            // The line's key was spent by an application whose diary entry was
            // since DELETED, and that movement was given back. This is a new
            // use of the product, so it takes a new key — one derived from the
            // returned movement, so that a retry of THIS mark still dedupes.
            while (res.deduplicated && (await isConsumptionReversed(db, ctx, res.id))) {
                res = await appendStockTransaction(db, ctx, {
                    ...consumption,
                    idempotencyKey: `spray:${line.id}:after:${res.id}`,
                });
            }
            deductedFromLotId = lot.id;
            if (Number(res.quantityOnHand) < 0) {
                note = 'over_consumption';
                logger.warn('spray consumption drove lot on-hand negative', {
                    component: 'usecase',
                    operation: 'inventory.recordInputApplication',
                    tenantId: ctx.tenantId,
                    lotId: lot.id,
                    operationParcelId: line.id,
                    drawn,
                    onHand: res.quantityOnHand,
                });
            }
        }
    } else if (consumed <= 0) {
        note = 'zero_quantity';
    }

    trace.getActiveSpan()?.setAttributes({
        'ag.operationParcelId': line.id,
        'ag.parcelId': line.parcelId,
        'ag.productItemId': line.productItemId,
        'ag.doseValue': toNum(line.doseValue),
        'ag.consumed': consumed,
        'ag.deductedFromLotId': deductedFromLotId ?? '',
        ...(note ? { 'ag.note': note } : {}),
    });

    return { journalEntryId, consumed, deductedFromLotId, note };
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
     *  DERIVATION genealogy (input lots consumed on this parcel since its
     *  previous harvest). */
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
    /** The field's consumed lots in the window exceeded the cap, so some were
     *  not linked (#3504). Absent when nothing was cut. */
    derivationTruncated?: true;
    note?: 'inventory_disabled' | 'item_not_found' | 'zero_quantity';
}

/**
 * The marker a harvest lot carries in `attributesJson.derivationWindow` (A2):
 * its DERIVATION parents were chosen under the season window of #3504, and
 * `previousHarvestAt` is where that window began (`null` when the field had
 * no earlier harvest, or the harvest named no field, so no consumption could
 * be auto-linked at all). Lots minted before the marker existed do not carry
 * it and are NOT backfilled: their links are append-only, and they genuinely
 * were not season-bounded. Explicit `sourceLotIds` are the caller's choice
 * and are linked as given under either rule. Not author text — an ISO
 * instant the server computed — so it needs no sanitising, and
 * `InventoryLot.attributesJson` is not in the encrypted-fields manifest.
 */
// A type alias, not an interface: an alias is assignable to Prisma's
// `InputJsonObject` (it carries an implicit index signature), an interface is not.
export type HarvestDerivationWindow = {
    version: 1;
    previousHarvestAt: string | null;
};

export function harvestDerivationWindow(previousHarvestAt: Date | null): HarvestDerivationWindow {
    return { version: 1, previousHarvestAt: previousHarvestAt ? previousHarvestAt.toISOString() : null };
}

/** Does a lot's `attributesJson` carry a version-1 derivation-window marker? */
export function hasDerivationWindowMarker(attributesJson: unknown): boolean {
    if (!attributesJson || typeof attributesJson !== 'object' || Array.isArray(attributesJson)) return false;
    const marker = (attributesJson as { derivationWindow?: unknown }).derivationWindow;
    if (!marker || typeof marker !== 'object' || Array.isArray(marker)) return false;
    return (marker as { version?: unknown }).version === 1;
}

/**
 * Mint the inventory lot a HARVEST journal entry produces, post its
 * HARVEST_IN ledger entry, and record lot genealogy. Runs INSIDE the
 * caller's tenant transaction (`db`) — called from `journal.createLogEntry`
 * when a HARVEST entry carries a `harvest` payload. INVENTORY-module
 * gated: with inventory off the journal entry still stands, no lot is
 * minted. Genealogy: every input lot CONSUMED on `parcelId` since the
 * field's previous harvest and at or before this one (plus any explicit
 * `sourceLotIds`) becomes a DERIVATION parent of the harvest lot, so the
 * traceability walk threads seed-lot → field → harvest-lot without reaching
 * across seasons (#3504; the window is defined on
 * `InventoryRepository.findInputLotsConsumedOnParcel`). Links already written
 * before #3504 are append-only and stay as they are.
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

    const lotCode =
        sanitizePlainText((input.lotCode ?? '').trim()) ||
        `HARV-${new Date().toISOString().slice(0, 10)}-${input.logEntryId.slice(-6)}`;

    // The season window is read BEFORE the lot exists, so the lot can carry
    // the marker saying it was derived under it (A2, `derivationWindow`). The
    // read excludes this harvest's own entry, so the order changes nothing it
    // finds: this lot has no HARVEST_IN yet either way.
    const seasonWindow: { lotIds: string[]; truncated: boolean; previousHarvestAt: Date | null } = input.parcelId
        ? await InventoryRepository.findInputLotsConsumedOnParcel(db, ctx, {
              parcelId: input.parcelId,
              harvestedAt: input.harvestedAt,
              logEntryId: input.logEntryId,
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
            derivationWindow: harvestDerivationWindow(seasonWindow.previousHarvestAt),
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

    // Genealogy — input lots consumed on the field this season (since its
    // previous harvest) + any explicit sources.
    const parentIds = new Set<string>(input.sourceLotIds ?? []);
    let derivationTruncated = false;
    if (input.parcelId) {
        const consumed = seasonWindow;
        for (const id of consumed.lotIds) parentIds.add(id);
        if (consumed.truncated) {
            derivationTruncated = true;
            logger.warn('harvest genealogy cut at the parent cap — some consumed lots not linked', {
                component: 'usecase',
                operation: 'inventory.recordHarvestLot',
                tenantId: ctx.tenantId,
                lotId: lot.id,
                parcelId: input.parcelId,
                linked: consumed.lotIds.length,
            });
        }
    }
    parentIds.delete(lot.id); // never self-derive
    let derivedFrom = 0;
    for (const parentLotId of parentIds) {
        const { created } = await appendLotLink(db, ctx, {
            parentLotId,
            childLotId: lot.id,
            type: 'DERIVATION',
            logEntryId: input.logEntryId,
        });
        if (created) derivedFrom += 1;
    }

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

    return {
        lotId: lot.id,
        lotCode: lot.lotCode,
        derivedFrom,
        ...(derivationTruncated ? { derivationTruncated: true as const } : {}),
    };
}

// ─── Traceability walk (seed-lot → field → harvest-lot) ────────────

export interface TraceLotNode {
    id: string;
    lotCode: string;
    item: { id: string; name: string; category: string };
    unitSymbol: string;
    quantityOnHand: number;
    /** Fields this lot touched — consumed-on parcels + (harvest) source field. */
    fields: { id: string; name: string }[];
    /** Levels from the root at first visit, in this lot's direction (the root is 0). */
    depth: number;
    /**
     * How the walk reached this lot: ONE shortest path back to the root, read
     * off the walk's parent pointers (`walkBounded`). Present on every
     * ancestor and descendant, absent on the root. It is a witness that the
     * lot is reachable, never a claim that no other path exists.
     */
    witness?: TraceLotWitness;
}

export interface TraceWitnessStep {
    linkId: string;
    type: string;
    parentLotId: string;
    childLotId: string;
    /**
     * For a DERIVATION step: `true` when the harvest (child) lot carries the
     * `derivationWindow` marker, so its parents were limited to its season;
     * `false` when it does not (a harvest recorded before the window). `null`
     * for a MERGE or SPLIT step, where no season applies.
     */
    seasonBounded: boolean | null;
}

export interface TraceLotWitness {
    /** The root first, this lot last. */
    lotIds: string[];
    /** `steps[i]` is the link between `lotIds[i]` and `lotIds[i + 1]`. */
    steps: TraceWitnessStep[];
}

export interface TraceLotEdge {
    parentLotId: string;
    childLotId: string;
    type: string;
}

export interface TraceLotResult {
    root: TraceLotNode;
    /** Upstream input/seed lots (BFS up the genealogy graph). */
    ancestors: TraceLotNode[];
    /** Downstream harvest/output lots (BFS down). */
    descendants: TraceLotNode[];
    edges: TraceLotEdge[];
    /**
     * Whether each direction's walk read every reachable lot, or which bound
     * cut it (`DEPTH`, `WIDTH`). See `@/lib/inventory/trace-walk`.
     */
    completeness: { upstream: TraceDirectionCompleteness; downstream: TraceDirectionCompleteness };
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
): void {
    if (upstream.status !== 'TRUNCATED' && downstream.status !== 'TRUNCATED') return;
    logger.info('lot trace cut', {
        component: 'inventory',
        lotId: rootLotId,
        upstream: upstream.status === 'TRUNCATED' ? upstream.reasons.join(',') : 'COMPLETE',
        downstream: downstream.status === 'TRUNCATED' ? downstream.reasons.join(',') : 'COMPLETE',
    });
    for (const [direction, c] of [['upstream', upstream], ['downstream', downstream]] as const) {
        if (c.status !== 'TRUNCATED') continue;
        recordTraceTruncated({ direction, reason: c.reasons.join(',') });
    }
}

export async function traceLot(ctx: RequestContext, rootLotId: string): Promise<TraceLotResult> {
    assertCanRead(ctx);
    return runInTenantContext(ctx, async (db) => {
        const [root] = await InventoryRepository.getLotsByIds(db, ctx, [rootLotId]);
        if (!root) throw codedNotFound('LOT_NOT_FOUND', 'That lot was not found.');

        // BFS up (ancestors) and down (descendants), one batched query per
        // level, each direction with its own visited set. Both bounds are
        // observed and reported, never silent (`walkBounded`).
        const up = await walkBounded({
            rootId: rootLotId,
            readLevel: (frontier, take) => InventoryRepository.listParentLinks(db, ctx, frontier, take),
            neighbourOf: (l) => l.parentLotId,
            hasUnvisitedNeighbour: (frontier, visited) =>
                InventoryRepository.hasUnvisitedParent(db, ctx, frontier, visited),
        });
        const down = await walkBounded({
            rootId: rootLotId,
            readLevel: (frontier, take) => InventoryRepository.listChildLinks(db, ctx, frontier, take),
            neighbourOf: (l) => l.childLotId,
            hasUnvisitedNeighbour: (frontier, visited) =>
                InventoryRepository.hasUnvisitedChild(db, ctx, frontier, visited),
        });
        const edges: TraceLotEdge[] = [...up.links, ...down.links].map((l) => ({
            parentLotId: l.parentLotId,
            childLotId: l.childLotId,
            type: l.type,
        }));
        const ancestorIds = up.reached;
        const descendantIds = down.reached;
        reportTraceCut(rootLotId, up.completeness, down.completeness);

        const allIds = [rootLotId, ...ancestorIds, ...descendantIds];
        const lots = await InventoryRepository.getLotsByIds(db, ctx, allIds);

        // Fields per lot: consumed-on parcels + (harvest) recorded source field.
        const consumptions = await InventoryRepository.findConsumptionParcels(db, ctx, allIds);
        const fieldsByLot = new Map<string, Map<string, string>>();
        const addField = (lotId: string, id: string | undefined, name: string | undefined) => {
            if (!id || !name) return;
            if (!fieldsByLot.has(lotId)) fieldsByLot.set(lotId, new Map());
            fieldsByLot.get(lotId)!.set(id, name);
        };
        for (const c of consumptions) {
            addField(c.lotId, c.parcelId, c.parcelName);
        }
        // Harvest lots record their source field in attributesJson; resolve names in one query.
        const harvestParcelIds = new Map<string, string>(); // lotId → parcelId
        for (const l of lots) {
            const pid = (l.attributesJson as { harvestedFromParcelId?: string } | null)?.harvestedFromParcelId;
            if (pid) harvestParcelIds.set(l.id, pid);
        }
        if (harvestParcelIds.size) {
            const parcels = await db.parcel.findMany({
                where: { tenantId: ctx.tenantId, id: { in: [...new Set(harvestParcelIds.values())] } },
                select: { id: true, name: true },
            });
            const pname = new Map(parcels.map((p) => [p.id, p.name]));
            for (const [lotId, pid] of harvestParcelIds) addField(lotId, pid, pname.get(pid));
        }

        const byId = new Map(lots.map((l) => [l.id, l]));
        const withWitness = (node: TraceLotNode, witness: TraceLotWitness | undefined): TraceLotNode =>
            witness ? { ...node, witness } : node;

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
                reversed.push({
                    linkId: l.id,
                    type: l.type,
                    parentLotId: l.parentLotId,
                    childLotId: l.childLotId,
                    seasonBounded:
                        l.type === 'DERIVATION'
                            ? hasDerivationWindowMarker(byId.get(l.childLotId)?.attributesJson)
                            : null,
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
            fields: [...(fieldsByLot.get(l.id) ?? new Map()).entries()].map(([id, name]) => ({ id, name })),
            depth,
        });

        return {
            root: toNode(byId.get(rootLotId)!, 0),
            ancestors: ancestorIds
                .map((id) => byId.get(id))
                .filter(Boolean)
                .map((l) => withWitness(toNode(l!, up.depthById.get(l!.id)!), witnessOf(l!.id, up.parentLinkById, (k) => k.childLotId))),
            descendants: descendantIds
                .map((id) => byId.get(id))
                .filter(Boolean)
                .map((l) => withWitness(toNode(l!, down.depthById.get(l!.id)!), witnessOf(l!.id, down.parentLinkById, (k) => k.parentLotId))),
            edges,
            completeness: { upstream: up.completeness, downstream: down.completeness },
        };
    });
}
