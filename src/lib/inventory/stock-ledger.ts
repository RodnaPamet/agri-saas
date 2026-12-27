/**
 * Stock ledger writer + verifier.
 *
 * This is the ONLY module that may INSERT into StockTransaction. Every
 * append flows through `appendStockTransactions` (or `appendStockTransaction`,
 * a batch of one) so that, within one advisory-locked step:
 *   1. the per-tenant hash chain (previousHash → entryHash) is extended,
 *   2. the rows are inserted, and
 *   3. the denormalised `InventoryLot.quantityOnHand` cache is recomputed
 *      from the ledger sum.
 *
 * It runs inside the CALLER's `runInTenantContext` transaction (the `db`
 * handle) so the append is atomic with whatever drove it — a lot
 * receipt, an adjustment, or the spray-completion CONSUMPTION. The
 * StockTransaction table is append-only (DB trigger blocks UPDATE/DELETE);
 * nothing is ever edited. A count correction is an ADJUSTMENT; the movement
 * of a diary record that was deleted is taken back by a row of the SAME type
 * with the opposite sign (`usecases/stock-consumption.ts`), because the cost
 * rollups sum by type and must net to zero.
 *
 * Direct `db.stockTransaction.create/update/delete` from usecases is
 * banned by `tests/guardrails/no-direct-stock-writes.test.ts`.
 *
 * @module inventory/stock-ledger
 */
import type { PrismaTx } from '@/lib/db-context';
import type { RequestContext } from '@/app-layer/types';
import { badRequest } from '@/lib/errors/types';
import {
    computeStockEntryHash,
    decimalToCanonical,
    toCanonicalTimestamp,
} from './stock-hash';

/** Hash-chain version for stock entries. */
export const STOCK_HASH_VERSION = 1;

const QUANTITY_SCALE = 4; // DECIMAL(16,4)
const COST_SCALE = 2; // DECIMAL(14,2)

export interface StockAppendInput {
    lotId: string;
    type:
        | 'RECEIPT'
        | 'CONSUMPTION'
        | 'HARVEST_IN'
        | 'TRANSFER'
        | 'ADJUSTMENT'
        | 'SALE_OUT'
        | 'DISPOSAL';
    /** Signed delta: positive = stock in, negative = stock out. */
    quantityDelta: number;
    unitId: string;
    occurredAt?: Date;
    logEntryId?: string | null;
    reason?: string | null;
    costAmount?: number | null;
    costCurrency?: string | null;
    actorUserId?: string | null;
    /**
     * Optional dedup key. When set, a second append with the SAME
     * `(tenantId, idempotencyKey)` is a no-op that returns the original
     * row (no second movement, no double-deduct) — backed by a partial
     * unique index, and race-free because the whole append runs under the
     * per-tenant advisory lock. Use a STABLE source key (e.g.
     * `spray:<operationParcelId>`), never the per-call `logEntryId`.
     */
    idempotencyKey?: string | null;
    /**
     * Conservation guard (opt-in). When true, the append is REJECTED
     * (`badRequest('negative_on_hand')`) if it would drive the lot's
     * on-hand below zero. The check runs under the per-tenant advisory
     * lock, so the read-then-write is race-free. Used by the manual
     * `adjustStock` correction path; the operational spray CONSUMPTION
     * deliberately leaves this UNSET — it records the true consumption
     * even when it exceeds tracked stock (clamping would falsify the
     * food-safety record) and lets `verifyLotBalances` flag any negative.
     */
    disallowNegative?: boolean;
}

export interface StockAppendResult {
    id: string;
    entryHash: string;
    previousHash: string | null;
    quantityOnHand: string;
    /** True when the append was deduplicated against an existing row. */
    deduplicated?: boolean;
}

/**
 * Serialise this transaction against every other writer of the farm's ledger,
 * until it commits. A distinct lock namespace from the audit chain's
 * `hashtext(tenantId)`.
 *
 * `appendStockTransaction` takes it itself; taking it twice in one transaction
 * is free. A caller takes it early in two cases: the QUANTITY it is about to
 * append depends on a balance it reads first, or it writes an audit row before
 * the movement.
 *
 * ## The lock order
 *
 *     operation lines → their tasks → journal entries → STOCK → AUDIT
 *
 * The audit chain has a farm-wide lock of its own, held to the end of the
 * transaction as this one is. Taken in both orders, a delete and a mark on two
 * unrelated tasks wait for each other until both fail (2026-12-24: 5 rounds of
 * 12). Stock comes first because every inventory write already ends with its
 * audit row, and because a large delete would otherwise hold up every audited
 * write of the farm, not only the stock ones.
 *
 * Rows come before both: a line, a task or an entry is updated and then
 * audited everywhere else. `lockTreatmentRows` (usecases/stock-consumption.ts)
 * takes them for a delete.
 */
export async function lockStockLedger(db: PrismaTx, ctx: RequestContext): Promise<void> {
    await db.$executeRawUnsafe(
        'SELECT pg_advisory_xact_lock(hashtext($1))',
        `stock:${ctx.tenantId}`,
    );
}

/** What `appendStockTransactions` takes: everything but the balance guard, which reads one lot. */
export type StockBatchInput = Omit<StockAppendInput, 'disallowNegative'>;

export interface StockBatchResult {
    /** One per input, in the order they were given. */
    rows: Array<{ id: string; entryHash: string; previousHash: string | null; deduplicated: boolean }>;
    /** Every lot the batch named, after it. In the lot's own unit. */
    onHand: Map<string, string>;
}

/** Rows per INSERT. 16 columns each; Postgres takes 65,535 parameters. */
const INSERT_CHUNK = 1_000;
/** Keys per lookup, under the same limit. */
const KEY_CHUNK = 10_000;

const canonicalQuantity = (value: unknown) =>
    decimalToCanonical((value ?? 0) as { toFixed(n: number): string }, QUANTITY_SCALE)!;

/**
 * Append one row to the tenant's stock ledger and refresh the lot cache.
 * MUST be called inside a `runInTenantContext` transaction.
 *
 * A batch of one, so there is a single place where a row is hashed and linked.
 */
export async function appendStockTransaction(
    db: PrismaTx,
    ctx: RequestContext,
    input: StockAppendInput,
): Promise<StockAppendResult> {
    const { disallowNegative, ...row } = input;
    // Conservation guard (opt-in; see StockAppendInput.disallowNegative). The
    // lock comes first, so no concurrent append can slip between this read and
    // the insert and turn a green check into a negative balance. A retry is
    // answered with the original row, whatever the balance is by now.
    if (disallowNegative) {
        await lockStockLedger(db, ctx);
        const retried =
            row.idempotencyKey != null &&
            (await db.stockTransaction.findFirst({
                where: { tenantId: ctx.tenantId, idempotencyKey: row.idempotencyKey },
                select: { id: true },
            })) !== null;
        if (!retried) await assertStaysAboveZero(db, ctx, row);
    }

    const { rows, onHand } = await appendStockTransactions(db, ctx, [row]);
    const [appended] = rows;
    // A deduplicated row may sit on another lot than the one named now.
    const quantityOnHand = [...onHand.values()][0]!;
    return {
        id: appended.id,
        entryHash: appended.entryHash,
        previousHash: appended.previousHash,
        quantityOnHand,
        ...(appended.deduplicated ? { deduplicated: true } : {}),
    };
}

async function assertStaysAboveZero(db: PrismaTx, ctx: RequestContext, input: StockBatchInput): Promise<void> {
    const guardAgg = await db.stockTransaction.aggregate({
        where: { tenantId: ctx.tenantId, lotId: input.lotId },
        _sum: { quantityDelta: true },
    });
    const current = Number(guardAgg._sum.quantityDelta ?? 0);
    const resulting = Math.round((current + input.quantityDelta) * 10 ** QUANTITY_SCALE) / 10 ** QUANTITY_SCALE;
    if (resulting < 0) {
        throw badRequest(
            'negative_on_hand',
            `Movement would drive lot on-hand to ${resulting} (below zero).`,
        );
    }
}

/**
 * Append many rows, in the order given, as one step of the chain: one lock, one
 * read of the tail, one check for keys already used, and one sum per lot. The
 * rows are the ones that many calls of `appendStockTransaction` would write
 * (`stock-ledger-batch.test.ts` holds the two to each other).
 *
 * Each row is hashed onto the one before it in memory; nobody else can append
 * in between, because the lock is held until the transaction ends.
 *
 * A key the ledger already has, or one repeated inside the batch, is a retry:
 * no second row, and the original comes back marked `deduplicated`.
 */
export async function appendStockTransactions(
    db: PrismaTx,
    ctx: RequestContext,
    inputs: readonly StockBatchInput[],
): Promise<StockBatchResult> {
    if (inputs.length === 0) return { rows: [], onHand: new Map() };

    // 1 — serialise appends for this tenant's chain.
    await lockStockLedger(db, ctx);

    // 2 — idempotency. The check-then-insert is race-free because the lock is
    //     already held; the partial unique index is the DB backstop.
    const keys = [...new Set(inputs.flatMap((i) => (i.idempotencyKey ? [i.idempotencyKey] : [])))];
    const used = [];
    for (let i = 0; i < keys.length; i += KEY_CHUNK) {
        used.push(
            ...(await db.stockTransaction.findMany({
                where: { tenantId: ctx.tenantId, idempotencyKey: { in: keys.slice(i, i + KEY_CHUNK) } },
                select: { id: true, entryHash: true, previousHash: true, lotId: true, idempotencyKey: true },
                // guardrail-allow: unbounded — at most one row per key of this batch.
            })),
        );
    }
    const byKey = new Map(used.map((u) => [u.idempotencyKey!, u]));

    // 3 — the tail of the chain (deterministic total order), with its
    //     createdAt: every timestamp below is clamped strictly above it.
    const last = await db.stockTransaction.findFirst({
        where: { tenantId: ctx.tenantId },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: { entryHash: true, createdAt: true },
    });

    // Stamp `createdAt` HERE — AFTER the advisory lock — so the ledger's
    // physical order matches the lock-serialized CHAIN order. Mirrors the
    // AuditLog writer (audit-writer.ts: `now` captured post-lock, inserted
    // as createdAt). The buggy default was CURRENT_TIMESTAMP = the
    // transaction's START time, captured BEFORE the lock (migration) — so
    // under concurrent appends with staggered pre-lock work, createdAt
    // order could disagree with the actual link order and fake a "DRIFT"
    // fork. We additionally step the timestamp strictly above the row before
    // (+1ms) so the order is monotonic even for two appends in the same
    // millisecond: createdAt is the sole ordering key the writer tail-pick
    // and verifyStockChain agree on, and the cuid `id` tiebreak is not
    // time-ordered. A batch of 10,000 therefore ends 10 s ahead of the clock.
    // Safe to nudge — createdAt is NOT part of the entry hash (only
    // occurredAt is).
    let at = Math.max(Date.now(), (last?.createdAt.getTime() ?? 0) + 1);
    let previousHash = last?.entryHash ?? null;
    const planned: ReturnType<typeof chainRow>[] = [];
    /** Per input: the hash of the row it became, or the row it repeats. */
    const outcome = inputs.map((input) => {
        const known = input.idempotencyKey ? byKey.get(input.idempotencyKey) : undefined;
        if (known) return { entryHash: known.entryHash, deduplicated: true };
        const row = chainRow(ctx, input, previousHash, new Date(at));
        planned.push(row);
        previousHash = row.entryHash;
        at += 1;
        // `id` is the database's; it is read back below by the hash.
        if (input.idempotencyKey) byKey.set(input.idempotencyKey, { ...row, id: '' });
        return { entryHash: row.entryHash, deduplicated: false };
    });

    // 4 — append (INSERT is permitted; only UPDATE/DELETE are blocked).
    const byHash = new Map(used.map((u) => [u.entryHash, { id: u.id, previousHash: u.previousHash }]));
    for (let i = 0; i < planned.length; i += INSERT_CHUNK) {
        const created = await db.stockTransaction.createManyAndReturn({
            data: planned.slice(i, i + INSERT_CHUNK),
            select: { id: true, entryHash: true, previousHash: true },
        });
        for (const c of created) byHash.set(c.entryHash, { id: c.id, previousHash: c.previousHash });
    }

    return {
        rows: outcome.map((o) => ({ ...o, ...byHash.get(o.entryHash)! })),
        onHand: await refreshOnHand(db, ctx, planned.map((r) => r.lotId), used.map((u) => u.lotId)),
    };
}

/** One row of the chain: its columns, and the hash that seals them to the row before. */
function chainRow(ctx: RequestContext, input: StockBatchInput, previousHash: string | null, createdAt: Date) {
    const occurredAt = input.occurredAt ?? createdAt;
    const row = {
        tenantId: ctx.tenantId,
        lotId: input.lotId,
        type: input.type,
        unitId: input.unitId,
        logEntryId: input.logEntryId ?? null,
        reason: input.reason ?? null,
        costCurrency: input.costCurrency ?? null,
        actorUserId: input.actorUserId ?? ctx.userId ?? null,
        previousHash,
    };
    return {
        ...row,
        quantityDelta: input.quantityDelta,
        costAmount: input.costAmount ?? null,
        occurredAt,
        createdAt,
        idempotencyKey: input.idempotencyKey ?? null,
        entryHash: computeStockEntryHash({
            ...row,
            quantityDelta: decimalToCanonical(input.quantityDelta, QUANTITY_SCALE)!,
            costAmount: decimalToCanonical(input.costAmount ?? null, COST_SCALE),
            occurredAt: toCanonicalTimestamp(occurredAt),
            version: STOCK_HASH_VERSION,
        }),
    };
}

/**
 * Refresh the denormalised on-hand cache of the lots that moved from the ledger
 * sum, and read it for the ones that did not.
 */
async function refreshOnHand(
    db: PrismaTx,
    ctx: RequestContext,
    moved: string[],
    unmoved: string[],
): Promise<Map<string, string>> {
    const onHand = new Map<string, string>();
    const movedIds = [...new Set(moved)];
    if (movedIds.length > 0) {
        const sums = await db.stockTransaction.groupBy({
            by: ['lotId'],
            where: { tenantId: ctx.tenantId, lotId: { in: movedIds } },
            _sum: { quantityDelta: true },
        });
        for (const s of sums) {
            const quantity = s._sum.quantityDelta ?? 0;
            await db.inventoryLot.update({
                where: { id_tenantId: { id: s.lotId, tenantId: ctx.tenantId } },
                data: { quantityOnHand: quantity },
            });
            onHand.set(s.lotId, canonicalQuantity(quantity));
        }
    }
    const restIds = [...new Set(unmoved)].filter((id) => !onHand.has(id));
    if (restIds.length > 0) {
        const lots = await db.inventoryLot.findMany({
            where: { tenantId: ctx.tenantId, id: { in: restIds } },
            select: { id: true, quantityOnHand: true },
            // guardrail-allow: unbounded — the lots of the retried keys.
        });
        for (const id of restIds) {
            onHand.set(id, canonicalQuantity(lots.find((l) => l.id === id)?.quantityOnHand));
        }
    }
    return onHand;
}

// ─── Lot genealogy (append-only provenance graph) ───────────────────

export interface LotLinkInput {
    /** The source/consumed lot (e.g. a seed or fertiliser lot). */
    parentLotId: string;
    /** The produced lot (e.g. the HARVEST_IN lot). */
    childLotId: string;
    type?: 'DERIVATION' | 'SPLIT' | 'MERGE';
    /** How much of the source went over it: a MERGE's only. */
    quantity?: number | null;
    /** The HARVEST journal entry that recorded this derivation. */
    logEntryId?: string | null;
    note?: string | null;
    actorUserId?: string | null;
}

/**
 * Append one lot-genealogy edge. Like the ledger, LotLink is append-only
 * (a DB trigger blocks UPDATE/DELETE) and is the SECOND table written
 * only here, so `no-direct-stock-writes` can cover both. The write is
 * idempotent on the `(tenantId, parentLotId, childLotId)` unique edge
 * (`skipDuplicates`), and a self-edge (`parent === child`) is rejected
 * outright — a lot can never be its own ancestor. MUST run inside a
 * `runInTenantContext` transaction.
 */
export async function appendLotLink(
    db: PrismaTx,
    ctx: RequestContext,
    input: LotLinkInput,
): Promise<{ created: boolean }> {
    const { created } = await appendLotLinks(db, ctx, [input]);
    return { created: created > 0 };
}

/** Edges per INSERT: far under the driver's 65,535 bind parameters. */
const LOT_LINK_CHUNK = 1_000;

/** `appendLotLink` for many edges at once, under the same rules. */
export async function appendLotLinks(
    db: PrismaTx,
    ctx: RequestContext,
    inputs: LotLinkInput[],
): Promise<{ created: number }> {
    const edges = inputs.filter((input) => input.parentLotId !== input.childLotId);
    let created = 0;
    for (let i = 0; i < edges.length; i += LOT_LINK_CHUNK) {
        const res = await db.lotLink.createMany({
            data: edges.slice(i, i + LOT_LINK_CHUNK).map((input) => ({
                tenantId: ctx.tenantId,
                parentLotId: input.parentLotId,
                childLotId: input.childLotId,
                type: input.type ?? 'DERIVATION',
                quantity: input.quantity ?? null,
                logEntryId: input.logEntryId ?? null,
                note: input.note ?? null,
                actorUserId: input.actorUserId ?? ctx.userId ?? null,
            })),
            skipDuplicates: true,
        });
        created += res.count;
    }
    return { created };
}

export interface StockChainVerification {
    tenantId: string;
    totalEntries: number;
    valid: boolean;
    firstBreakAt?: number;
    firstBreakId?: string;
}

/**
 * Recompute the tenant's stock chain from scratch and report integrity.
 * Walks in the same total order the writer uses (createdAt ASC, id ASC).
 */
export async function verifyStockChain(
    db: PrismaTx,
    tenantId: string,
): Promise<StockChainVerification> {
    const rows = await db.stockTransaction.findMany({
        where: { tenantId },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: {
            id: true,
            lotId: true,
            type: true,
            quantityDelta: true,
            unitId: true,
            occurredAt: true,
            logEntryId: true,
            reason: true,
            costAmount: true,
            costCurrency: true,
            actorUserId: true,
            previousHash: true,
            entryHash: true,
        },
        // guardrail-allow: unbounded — integrity sweep must read the full chain.
    });

    let valid = true;
    let expectedPrev: string | null = null;
    let firstBreakAt: number | undefined;
    let firstBreakId: string | undefined;

    for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        if (r.previousHash !== expectedPrev && !(i === 0 && r.previousHash === null)) {
            valid = false;
            firstBreakAt = i;
            firstBreakId = r.id;
            break;
        }
        const recomputed = computeStockEntryHash({
            tenantId,
            lotId: r.lotId,
            type: r.type,
            quantityDelta: decimalToCanonical(r.quantityDelta as unknown as { toFixed(n: number): string }, QUANTITY_SCALE)!,
            unitId: r.unitId,
            occurredAt: toCanonicalTimestamp(r.occurredAt),
            logEntryId: r.logEntryId,
            reason: r.reason,
            costAmount: decimalToCanonical(
                (r.costAmount as unknown as { toFixed(n: number): string } | null),
                COST_SCALE,
            ),
            costCurrency: r.costCurrency,
            actorUserId: r.actorUserId,
            previousHash: r.previousHash,
            version: STOCK_HASH_VERSION,
        });
        if (recomputed !== r.entryHash) {
            valid = false;
            firstBreakAt = i;
            firstBreakId = r.id;
            break;
        }
        expectedPrev = r.entryHash;
    }

    return { tenantId, totalEntries: rows.length, valid, firstBreakAt, firstBreakId };
}

export interface LotBalanceDrift {
    lotId: string;
    lotCode: string;
    /** The denormalised `InventoryLot.quantityOnHand` cache (canonical 4dp). */
    cached: string;
    /** `SUM(StockTransaction.quantityDelta)` for the lot (canonical 4dp). */
    computed: string;
}

export interface LotNegativeBalance {
    lotId: string;
    lotCode: string;
    /** The ledger-derived on-hand that is below zero (canonical 4dp). */
    onHand: string;
}

export interface LotBalanceVerification {
    tenantId: string;
    lotsChecked: number;
    /** True when every lot's cache equals its ledger sum (cache consistency). */
    balanced: boolean;
    /** Lots whose cache disagrees with the ledger sum (empty when balanced). */
    drift: LotBalanceDrift[];
    /**
     * Lots whose AUTHORITATIVE ledger sum is below zero: more consumed than
     * ever received, usually a delivery nobody entered yet. Distinct from
     * `drift`: the cache can faithfully mirror a negative sum, so the
     * reconciliation reports it apart — and pages nobody for it, because the
     * ledger itself is right.
     */
    negative: LotNegativeBalance[];
    /**
     * Balanced AND no negatives: what an admin is shown. NOT what the drift
     * alert keys on — that is `balanced` (with the chain).
     */
    healthy: boolean;
}

/**
 * The full on-demand reconciliation result — BOTH integrity halves.
 * "Verified intact" can no longer hide a drifted or negative cache: the
 * admin reconcile returns the chain verification EXTENDED with the balance
 * verification (`healthy` folds cache-drift + negative on-hand together).
 */
export interface StockLedgerReconciliation extends StockChainVerification {
    balances: LotBalanceVerification;
}

/**
 * Reconcile every lot's denormalised `quantityOnHand` cache against the
 * AUTHORITATIVE ledger sum (`SUM(quantityDelta)`). The cache is refreshed
 * on every append, but a bug, a partial write, or an out-of-band edit
 * could drift it — this is the financial-integrity check the daily
 * reconciliation job runs alongside the hash-chain verification.
 * Canonical 4dp string comparison avoids Decimal/float equality noise.
 */
export async function verifyLotBalances(
    db: PrismaTx,
    tenantId: string,
): Promise<LotBalanceVerification> {
    const lots = await db.inventoryLot.findMany({
        where: { tenantId },
        select: { id: true, lotCode: true, quantityOnHand: true },
        // guardrail-allow: unbounded — reconciliation must read every lot.
    });
    const sums = await db.stockTransaction.groupBy({
        by: ['lotId'],
        where: { tenantId },
        _sum: { quantityDelta: true },
    });
    const sumByLot = new Map<string, unknown>(sums.map((s) => [s.lotId, s._sum.quantityDelta ?? 0]));

    const drift: LotBalanceDrift[] = [];
    const negative: LotNegativeBalance[] = [];
    for (const lot of lots) {
        const rawSum = sumByLot.get(lot.id) ?? 0;
        const cached = decimalToCanonical(
            lot.quantityOnHand as unknown as { toFixed(n: number): string },
            QUANTITY_SCALE,
        )!;
        const computed = decimalToCanonical(
            rawSum as { toFixed(n: number): string },
            QUANTITY_SCALE,
        )!;
        if (cached !== computed) {
            drift.push({ lotId: lot.id, lotCode: lot.lotCode, cached, computed });
        }
        // Conservation: a negative AUTHORITATIVE sum means more was
        // consumed than ever received (over-consumption / untracked stock).
        // Report it even when the cache faithfully mirrors it, so a
        // "balanced" cache can't hide an impossible on-hand.
        if (Number(rawSum) < 0) {
            negative.push({ lotId: lot.id, lotCode: lot.lotCode, onHand: computed });
        }
    }
    const balanced = drift.length === 0;
    return {
        tenantId,
        lotsChecked: lots.length,
        balanced,
        drift,
        negative,
        healthy: balanced && negative.length === 0,
    };
}
