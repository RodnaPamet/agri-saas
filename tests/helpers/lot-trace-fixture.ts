/** A lot trace as `GET …/lots/{lotId}/trace` answers it, with nothing wrong. */
import type { TraceDocumentState, TraceLotNode, TraceLotResult } from '@/lib/inventory/trace-contract';

export const COMPLETE = { status: 'COMPLETE' as const, reasons: [] };
export const cutBy = (...reasons: string[]) => ({ status: 'TRUNCATED' as const, reasons });

const seed = (over: Partial<TraceLotNode> = {}): TraceLotNode => ({
    id: 'seed', lotCode: 'СЕМЕ-1', item: { id: 'i1', name: 'Семена ечемик', category: 'SEED' }, unitSymbol: 'кг', quantityOnHand: 0,
    fields: [{ id: 'f1', name: 'Долна нива' }], depth: 1, amount: { share: 1, overHarvest: true, atLeast: false },
    witness: { lotIds: ['root', 'seed'], steps: [{ linkId: 'l1', type: 'DERIVATION', parentLotId: 'seed', childLotId: 'root', seasonBounded: true, seasonState: 'BOUNDED', origin: 'FIELD' }] },
    ...over,
});
const blend = (over: Partial<TraceLotNode> = {}): TraceLotNode => ({
    id: 'blend', lotCode: 'СМЕС-7', item: { id: 'i2', name: 'Фуражна смес', category: 'HARVESTED_PRODUCE' }, unitSymbol: 'т', quantityOnHand: 100,
    fields: [], harvestFieldRecorded: null, depth: 1, amount: { share: 0.3, overHarvest: false, atLeast: false },
    witness: { lotIds: ['root', 'blend'], steps: [{ linkId: 'l2', type: 'MERGE', parentLotId: 'root', childLotId: 'blend', seasonBounded: null, seasonState: null, origin: null }] },
    ...over,
});

export function traceFixture(over: Partial<TraceLotResult> = {}): TraceLotResult {
    return {
        root: {
            id: 'root', lotCode: 'РЕКОЛТА-26', item: { id: 'i0', name: 'Ечемик', category: 'HARVESTED_PRODUCE' }, unitSymbol: 'т', quantityOnHand: 40.5,
            fields: [{ id: 'f1', name: 'Долна нива' }], harvestFieldRecorded: true, withdrawnAt: null, depth: 0,
        },
        ancestors: [seed()],
        descendants: [blend()],
        edges: [
            { linkId: 'l1', type: 'DERIVATION', parentLotId: 'seed', childLotId: 'root', seasonState: 'BOUNDED', origin: 'FIELD' },
            { linkId: 'l2', type: 'MERGE', parentLotId: 'root', childLotId: 'blend' },
        ],
        completeness: { upstream: COMPLETE, downstream: COMPLETE },
        fieldsTruncated: false,
        unharvestedUses: [],
        unharvestedUsesTruncated: false,
        earlyHarvests: [],
        unclearHarvests: [],
        earlyHarvestsTruncated: false,
        documents: [],
        documentsTruncated: false,
        documentsWithheld: false,
        ...over,
    };
}
/** A linked file; `deletedAt` set for one that is gone. */
traceFixture.file = (lotId: string, name: string | null, deletedAt: string | null = null, state: TraceDocumentState = 'AVAILABLE') => ({ lotId, documentId: `${name ?? lotId}`, name, deletedAt, state });
traceFixture.seed = seed;
traceFixture.blend = blend;
