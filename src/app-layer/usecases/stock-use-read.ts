/**
 * What the store did for a diary record, read back (#3887).
 *
 * `stock-use-sync.ts` writes; this answers "how much, from which lot, and if
 * nothing was taken, why". The movements are the record of what was taken, the
 * line's `stockNote` of why something was not. No money: what a use cost is the
 * calculator's to say.
 */
import type { PrismaTx } from '@/lib/db-context';
import { RECORD_STOCK_STATUSES, type RecordStock } from '@/lib/inventory/record-stock';
import { convert } from '@/lib/units/unit-conversion';
import { InventoryRepository } from '../repositories/InventoryRepository';
import type { RequestContext } from '../types';
import { movementsOfUse } from './stock-consumption';

const round = (n: number) => Math.round(n * 1e4) / 1e4;

/** Null when there is nothing to say: no product, not done, or from before the store knew of it. */
export async function stockOfRecord(
    db: PrismaTx,
    ctx: RequestContext,
    of: { taskIds: string[] } | { lineId: string },
): Promise<RecordStock | null> {
    const lines = await db.operationParcel.findMany({
        where: {
            tenantId: ctx.tenantId,
            ...('lineId' in of ? { id: of.lineId } : { taskId: { in: of.taskIds } }),
            status: 'DONE',
            productItemId: { not: null },
        },
        select: { id: true, productItemId: true, stockNote: true },
        // guardrail-allow: unbounded — one treatment's lines; a cut would
        // report less used than was.
    });
    if (lines.length === 0) return null;

    const open = (await movementsOfUse(db, ctx, { logEntryIds: [], lineIds: lines.map((l) => l.id) })).filter(
        (m) => !m.reversed,
    );
    const found = new Set<string>(lines.flatMap((l) => (l.stockNote ? [l.stockNote] : [])));

    const rows = await db.inventoryLot.findMany({
        where: { tenantId: ctx.tenantId, id: { in: [...new Set(open.map((m) => m.lotId))] } },
        select: {
            id: true,
            lotCode: true,
            itemId: true,
            unitCostAmount: true,
            unit: { select: { key: true, symbol: true } },
        },
        orderBy: [{ receivedAt: 'asc' }, { id: 'asc' }],
        // guardrail-allow: unbounded — the lots this record drew on.
    });
    const taken = new Map<string, number>();
    for (const m of open) taken.set(m.lotId, (taken.get(m.lotId) ?? 0) - Number(m.quantityDelta));
    const lots = rows.map((lot) => ({
        lotId: lot.id,
        lotCode: lot.lotCode,
        quantity: round(taken.get(lot.id) ?? 0),
        unit: lot.unit,
        priced: lot.unitCostAmount !== null,
    }));

    let used: RecordStock['used'] = null;
    let shortBy: number | null = null;
    if (rows.length > 0) {
        const { unit, itemId } = rows[0];
        used = { quantity: round(lots.reduce((sum, l) => sum + convert(l.quantity, l.unit.key, unit.key), 0)), unit };
        const onHand = (await InventoryRepository.onHandByUnit(db, ctx, itemId)).reduce(
            (sum, u) => sum + convert(Number(u.quantity), u.unitKey, unit.key),
            0,
        );
        if (round(onHand) < 0) shortBy = round(-onHand);
        found.add(shortBy === null ? 'DEDUCTED' : 'SHORT');
    }

    const status = RECORD_STOCK_STATUSES.find((s) => found.has(s));
    return status ? { status, used, lots, shortBy } : null;
}
