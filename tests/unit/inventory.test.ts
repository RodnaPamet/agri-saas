/* eslint-disable @typescript-eslint/no-explicit-any -- standard test-mock pattern. */

/**
 * Unit tests for `src/app-layer/usecases/inventory.ts`.
 *
 * Mocks the repositories + the ledger writer + db-context + audit, and
 * uses the REAL `resolveEnabledModules` so the WP-2 gating in
 * `recordInputApplication` is exercised for real. Covers lot CRUD, the
 * RECEIPT/ADJUSTMENT ledger paths, and what completing a spray line writes
 * and answers (modules off / journal-only / dose math / the stock note). Which
 * lots a use comes off, in what unit and at what cost is proved against the
 * real ledger in `tests/integration/stock-use-sync.test.ts`.
 */

const mockDb = {
    parcel: { findFirst: jest.fn() },
    item: { findFirst: jest.fn() },
    unit: { findMany: jest.fn() },
    // recordInputApplication's idempotency guard checks for an existing
    // INPUT_APPLICATION journal entry; default to "none" so the happy
    // paths proceed (a dedicated test overrides this for the retry case).
    logEntry: { findFirst: jest.fn().mockResolvedValue(null) },
    // The line's own TREATED area (#2284). `null` is the whole parcel, which
    // is what every case below assumes — the operator path through Задачи
    // never sets one. The partial-area case overrides it.
    operationParcel: { findFirst: jest.fn().mockResolvedValue({ treatedAreaHa: null }) },
} as any;

jest.mock('@/lib/db-context', () => ({
    runInTenantContext: jest.fn(async (_ctx: any, fn: (db: any) => any) => fn(mockDb)),
}));

jest.mock('@/app-layer/repositories/InventoryRepository', () => ({
    InventoryRepository: {
        listLots: jest.fn(),
        getLot: jest.fn(),
        lotLedger: jest.fn(),
        getItem: jest.fn(),
        createLot: jest.fn(),
    },
}));

jest.mock('@/app-layer/repositories/JournalRepository', () => ({
    JournalRepository: { createLogEntry: jest.fn() },
}));

jest.mock('@/app-layer/repositories/ModuleSettingsRepository', () => ({
    ModuleSettingsRepository: { get: jest.fn() },
}));

jest.mock('@/lib/inventory/stock-ledger', () => ({
    appendStockTransaction: jest.fn(),
    lockStockLedger: jest.fn(),
}));

jest.mock('@/app-layer/usecases/stock-use-sync', () => ({
    ...jest.requireActual('@/app-layer/usecases/stock-use-sync'),
    syncInputConsumption: jest.fn(),
    // No use is waiting for these deliveries.
    settleWaitingUses: jest.fn(async () => ({
        lines: new Map(),
        used: { movements: 0, lots: [] },
        returned: { movements: 0, lots: [] },
    })),
}));

// Re-reading the harvests on the field is its own subject
// (tests/integration/harvest-lineage-corrections.test.ts).
jest.mock('@/app-layer/usecases/harvest-lineage', () => ({
    relinkFieldHarvests: jest.fn().mockResolvedValue({ lots: 0, linksAdded: 0 }),
}));

jest.mock('@/app-layer/events/audit', () => ({ logEvent: jest.fn() }));

jest.mock('@/lib/security/sanitize', () => ({
    sanitizePlainText: jest.fn((s: string) => s),
}));

import { InventoryRepository } from '@/app-layer/repositories/InventoryRepository';
import { JournalRepository } from '@/app-layer/repositories/JournalRepository';
import { ModuleSettingsRepository } from '@/app-layer/repositories/ModuleSettingsRepository';
import { appendStockTransaction } from '@/lib/inventory/stock-ledger';
import { syncInputConsumption, type LineStock } from '@/app-layer/usecases/stock-use-sync';
import { logEvent } from '@/app-layer/events/audit';
import {
    listLots,
    createLot,
    receiveStock,
    adjustStock,
    recordInputApplication,
} from '@/app-layer/usecases/inventory';
import { makeRequestContext } from '../helpers/make-context';

const editorCtx = makeRequestContext('EDITOR', { userId: 'user-1' });
const readerCtx = makeRequestContext('READER');

beforeEach(() => {
    jest.clearAllMocks();
    (appendStockTransaction as jest.Mock).mockResolvedValue({
        id: 'tx-1',
        entryHash: 'h',
        previousHash: null,
        quantityOnHand: '5.0000',
    });
});

// ─── listLots ──────────────────────────────────────────────────────

describe('listLots', () => {
    it('maps rows and computes lowStock against the item reorder level', async () => {
        (InventoryRepository.listLots as jest.Mock).mockResolvedValue([
            {
                id: 'lot-1', lotCode: 'A', quantityOnHand: 3, expiresAt: null, receivedAt: null,
                item: { id: 'i1', name: 'Gly', category: 'PESTICIDE', reorderLevel: 5 },
                unit: { id: 'u-l', symbol: 'L' }, location: null,
            },
            {
                id: 'lot-2', lotCode: 'B', quantityOnHand: 20, expiresAt: null, receivedAt: null,
                item: { id: 'i2', name: 'N', category: 'FERTILIZER', reorderLevel: null },
                unit: { id: 'u-kg', symbol: 'kg' }, location: null,
            },
        ]);
        const out = await listLots(readerCtx);
        expect(out[0].lowStock).toBe(true); // 3 < 5
        expect(out[1].lowStock).toBe(false); // no reorder level
    });
});

// ─── createLot ─────────────────────────────────────────────────────

describe('createLot', () => {
    it('validates item, creates the lot, posts an opening RECEIPT, audits', async () => {
        (InventoryRepository.getItem as jest.Mock).mockResolvedValue({ id: 'i1', name: 'Gly', defaultUnitId: 'u-l', defaultUnit: { key: 'l' } });
        (InventoryRepository.createLot as jest.Mock).mockResolvedValue({ id: 'lot-9', lotCode: 'BATCH-1', unitId: 'u-l' });

        const res = await createLot(editorCtx, { itemId: 'i1', lotCode: 'BATCH-1', initialQuantity: 10 });

        expect(res).toEqual({ id: 'lot-9', lotCode: 'BATCH-1' });
        expect(appendStockTransaction).toHaveBeenCalledWith(
            mockDb,
            editorCtx,
            expect.objectContaining({ lotId: 'lot-9', type: 'RECEIPT', quantityDelta: 10 }),
        );
        expect(logEvent).toHaveBeenCalledTimes(1);
    });

    it('does NOT post a RECEIPT when no initial quantity', async () => {
        (InventoryRepository.getItem as jest.Mock).mockResolvedValue({ id: 'i1', name: 'Gly', defaultUnitId: 'u-l' });
        (InventoryRepository.createLot as jest.Mock).mockResolvedValue({ id: 'lot-9', lotCode: 'B', unitId: 'u-l' });
        await createLot(editorCtx, { itemId: 'i1', lotCode: 'B' });
        expect(appendStockTransaction).not.toHaveBeenCalled();
    });

    it('rejects an unknown item', async () => {
        (InventoryRepository.getItem as jest.Mock).mockResolvedValue(null);
        await expect(createLot(editorCtx, { itemId: 'nope', lotCode: 'B' })).rejects.toThrow(/Item not found/);
    });

    it('READER cannot create a lot', async () => {
        await expect(createLot(readerCtx, { itemId: 'i1', lotCode: 'B' })).rejects.toThrow(/permission/i);
    });
});

// ─── receiveStock / adjustStock ────────────────────────────────────

describe('receiveStock', () => {
    it('appends a positive RECEIPT and audits', async () => {
        (InventoryRepository.getLot as jest.Mock).mockResolvedValue({ id: 'lot-1', lotCode: 'A', unit: { id: 'u-l', symbol: 'L' } });
        await receiveStock(editorCtx, 'lot-1', 4);
        expect(appendStockTransaction).toHaveBeenCalledWith(
            mockDb, editorCtx,
            expect.objectContaining({ lotId: 'lot-1', type: 'RECEIPT', quantityDelta: 4 }),
        );
    });
    it('rejects a non-positive quantity', async () => {
        await expect(receiveStock(editorCtx, 'lot-1', 0)).rejects.toThrow(/positive/);
    });
});

describe('adjustStock', () => {
    it('requires a reason', async () => {
        await expect(adjustStock(editorCtx, 'lot-1', -2, '   ')).rejects.toThrow(/reason/i);
    });
    it('rejects a zero delta', async () => {
        await expect(adjustStock(editorCtx, 'lot-1', 0, 'x')).rejects.toThrow(/non-zero/);
    });
    it('appends a signed ADJUSTMENT carrying the reason', async () => {
        (InventoryRepository.getLot as jest.Mock).mockResolvedValue({ id: 'lot-1', lotCode: 'A', unit: { id: 'u-l', symbol: 'L' } });
        await adjustStock(editorCtx, 'lot-1', -2.5, 'count correction');
        expect(appendStockTransaction).toHaveBeenCalledWith(
            mockDb, editorCtx,
            expect.objectContaining({ type: 'ADJUSTMENT', quantityDelta: -2.5, reason: 'count correction' }),
        );
    });
});

// ─── recordInputApplication (the spray-completion bridge) ──────────

const line = { id: 'op-1', parcelId: 'p-1', productItemId: 'i1', doseValue: 2, doseUnitId: 'u-rate' };

function primeParcelProductUnits(measure = 'RATE') {
    (mockDb.parcel.findFirst as jest.Mock).mockResolvedValue({ name: 'North 40', areaHa: 10 });
    (mockDb.item.findFirst as jest.Mock).mockResolvedValue({ id: 'i1', name: 'Gly', defaultUnitId: 'u-l' });
    (mockDb.unit.findMany as jest.Mock).mockResolvedValue([
        // `key` is on every real Unit row (it is the catalogue's identity) and
        // it is what the conversion reads — a fixture without one is a unit
        // nothing can convert, and stock is not moved on a guess.
        { id: 'u-rate', measure, symbol: 'L/ha', key: measure === 'RATE' ? 'l-per-ha' : 'l' },
        { id: 'u-l', measure: 'VOLUME', symbol: 'L', key: 'l' },
    ]);
}

/** What the engine answers for the line. */
function primeStock(stock: Partial<LineStock>) {
    jest.mocked(syncInputConsumption).mockResolvedValue({
        lines: new Map([[line.id, { note: null, posted: [], overdrawn: false, ...stock }]]),
        used: { movements: 0, lots: [] },
        returned: { movements: 0, lots: [] },
    });
}

const twentyLitres = [{ lotId: 'lot-7', quantity: 20, unitKey: 'l' }];

describe('recordInputApplication', () => {
    beforeEach(() => primeStock({ note: 'NO_STOCK' }));

    it('is a no-op when both JOURNAL and INVENTORY are disabled', async () => {
        (ModuleSettingsRepository.get as jest.Mock).mockResolvedValue({ enabledModules: ['CERTIFICATION'] });
        const res = await recordInputApplication(mockDb, editorCtx, line as any);
        expect(res).toEqual({ journalEntryId: null, consumed: 0, deductedFromLotId: null, note: 'inventory_disabled' });
        expect(JournalRepository.createLogEntry).not.toHaveBeenCalled();
        expect(syncInputConsumption).not.toHaveBeenCalled();
    });

    it('JOURNAL-only: writes the LogEntry and answers with no stock note', async () => {
        (ModuleSettingsRepository.get as jest.Mock).mockResolvedValue({ enabledModules: ['JOURNAL'] });
        primeParcelProductUnits('RATE');
        primeStock({ note: 'MODULE_OFF' });
        (JournalRepository.createLogEntry as jest.Mock).mockResolvedValue({ id: 'log-1' });
        const res = await recordInputApplication(mockDb, editorCtx, line as any);
        expect(JournalRepository.createLogEntry).toHaveBeenCalledTimes(1);
        // 2 (RATE) × 10 ha
        expect(res).toEqual({ journalEntryId: 'log-1', consumed: 20, deductedFromLotId: null, note: undefined });
    });

    // The auto-generated entry is freely editable/deletable, so the hash chain
    // is the accountability layer — it must start with a CREATE like the manual
    // path, tagged with its origin.
    it('writes a LogEntry CREATE audit event for the auto-generated entry', async () => {
        (ModuleSettingsRepository.get as jest.Mock).mockResolvedValue({ enabledModules: ['JOURNAL'] });
        primeParcelProductUnits('RATE');
        (JournalRepository.createLogEntry as jest.Mock).mockResolvedValue({
            id: 'log-1', type: 'INPUT_APPLICATION', title: 'Applied P to Parcel', status: 'DONE',
        });

        await recordInputApplication(mockDb, editorCtx, line as any);

        expect(logEvent).toHaveBeenCalledWith(
            expect.anything(),
            editorCtx,
            expect.objectContaining({
                action: 'CREATE',
                entityType: 'LogEntry',
                entityId: 'log-1',
                detailsJson: expect.objectContaining({
                    category: 'entity_lifecycle',
                    entityName: 'LogEntry',
                    operation: 'created',
                    origin: 'field_operation',
                }),
            }),
        );
    });

    it('writes no LogEntry CREATE when JOURNAL is disabled', async () => {
        (ModuleSettingsRepository.get as jest.Mock).mockResolvedValue({ enabledModules: ['INVENTORY'] });
        primeParcelProductUnits('RATE');

        await recordInputApplication(mockDb, editorCtx, line as any);

        expect(logEvent).not.toHaveBeenCalledWith(
            expect.anything(),
            expect.anything(),
            expect.objectContaining({ entityType: 'LogEntry', action: 'CREATE' }),
        );
    });

    it('hands the line to the stock engine and answers with the lot it came off', async () => {
        (ModuleSettingsRepository.get as jest.Mock).mockResolvedValue(null); // all modules
        primeParcelProductUnits('RATE');
        primeStock({ posted: twentyLitres });
        (JournalRepository.createLogEntry as jest.Mock).mockResolvedValue({ id: 'log-1' });

        const res = await recordInputApplication(mockDb, editorCtx, line);

        expect(syncInputConsumption).toHaveBeenCalledWith(
            mockDb, editorCtx, [line.id], expect.objectContaining({ recordComesFirst: false }),
        );
        expect(res).toEqual({ journalEntryId: 'log-1', consumed: 20, deductedFromLotId: 'lot-7', note: undefined });
    });

    it('a diary record is saved whatever the ledger does', async () => {
        (ModuleSettingsRepository.get as jest.Mock).mockResolvedValue(null);
        primeParcelProductUnits('RATE');
        (JournalRepository.createLogEntry as jest.Mock).mockResolvedValue({ id: 'log-1' });
        await recordInputApplication(mockDb, editorCtx, { ...line, recordedInDiary: true });
        expect(syncInputConsumption).toHaveBeenCalledWith(
            mockDb, editorCtx, [line.id], expect.objectContaining({ recordComesFirst: true }),
        );
    });

    it.each<[string, Partial<LineStock>, string]>([
        ['no lot of the product', { note: 'NO_STOCK' }, 'no_lot_available'],
        ['a unit the lot is not kept in', { note: 'UNIT_MISMATCH' }, 'unit_mismatch'],
        ['no area to work it out from', { note: 'NO_QUANTITY' }, 'zero_quantity'],
        ['a diary the stock does not follow', { note: 'DIARY_OFF' }, 'diary_record_only'],
        ['a day before the opening count', { note: 'BEFORE_START' }, 'before_start'],
        ['a ledger that refused', { note: 'FAILED' }, 'stock_failed'],
        ['more than there was', { posted: twentyLitres, overdrawn: true }, 'over_consumption'],
    ])('says why: %s', async (_why, stock, note) => {
        (ModuleSettingsRepository.get as jest.Mock).mockResolvedValue(null);
        primeParcelProductUnits('RATE');
        primeStock(stock);
        (JournalRepository.createLogEntry as jest.Mock).mockResolvedValue({ id: 'log-1' });

        const res = await recordInputApplication(mockDb, editorCtx, line);

        expect(res.note).toBe(note);
        expect(res.deductedFromLotId).toBe(stock.posted ? 'lot-7' : null);
        expect(res.journalEntryId).toBe('log-1'); // the record stands either way
    });

    it('a flat (non-RATE) dose is taken as-is (not multiplied by area)', async () => {
        (ModuleSettingsRepository.get as jest.Mock).mockResolvedValue(null);
        primeParcelProductUnits('VOLUME'); // dose unit measure not RATE
        (JournalRepository.createLogEntry as jest.Mock).mockResolvedValue({ id: 'log-1' });

        const res = await recordInputApplication(mockDb, editorCtx, line as any);
        expect(res.consumed).toBe(2); // flat dose, no area multiply
    });

    it('a PARTIAL treated area is counted over the treated area, not the parcel (#2284)', async () => {
        // The sibling of the `dose × area` case above, which answers 20 for the
        // same dose over the whole 10 ha. Here the line says 4 ha were treated,
        // so 8 is the honest amount — and it is also what the journal entry
        // records, which is the half of #2284 an inspector reads.
        //
        // This case is also what keeps the `operationParcel.findFirst` stub
        // from being inert: every other test in this file leaves it `null`, so
        // without this one the mock would assert nothing about the new read.
        (ModuleSettingsRepository.get as jest.Mock).mockResolvedValue(null);
        primeParcelProductUnits();
        (mockDb.operationParcel.findFirst as jest.Mock).mockResolvedValue({ treatedAreaHa: 4 });
        (JournalRepository.createLogEntry as jest.Mock).mockResolvedValue({ id: 'log-1' });

        // No `as any` on `line`, unlike its siblings above: the literal already
        // satisfies `InputApplicationLine`, and the cast would spend the last
        // unit of the lint ceiling's suppressed-findings headroom (1584 of
        // 1584) on nothing.
        const res = await recordInputApplication(mockDb, editorCtx, line);
        expect(res.consumed).toBe(8);
    });

    // ── The unit the stock is kept in ──────────────────────────────────

    /** A 2 l/ha dose of a product kept in kilograms, over the 10 ha parcel. */
    function primeKilogramProduct() {
        (ModuleSettingsRepository.get as jest.Mock).mockResolvedValue(null);
        (mockDb.parcel.findFirst as jest.Mock).mockResolvedValue({ name: 'Поле 1', areaHa: 10 });
        (mockDb.operationParcel.findFirst as jest.Mock).mockResolvedValue({ treatedAreaHa: null });
        (mockDb.item.findFirst as jest.Mock).mockResolvedValue({ id: 'i1', name: 'Препарат', defaultUnitId: 'u-kg' });
        (mockDb.unit.findMany as jest.Mock).mockResolvedValue([
            { id: 'u-rate', measure: 'RATE', symbol: 'л/ха', key: 'l-per-ha' },
            { id: 'u-kg', measure: 'WEIGHT', symbol: 'kg', key: 'kg' },
            { id: 'u-l', measure: 'VOLUME', symbol: 'L', key: 'l' },
        ]);
        (JournalRepository.createLogEntry as jest.Mock).mockResolvedValue({ id: 'log-1' });
    }

    it('records a dose the product\'s unit cannot hold in the unit the farmer used', async () => {
        primeKilogramProduct();
        await recordInputApplication(mockDb, editorCtx, line);

        // 2 l/ha over 10 ha is 20 LITRES. The entry said «20 kg».
        const written = (JournalRepository.createLogEntry as jest.Mock).mock.calls[0][2];
        expect(written.quantities).toEqual([
            expect.objectContaining({ measure: 'VOLUME', value: 20, unitId: 'u-l' }),
        ]);
    });
});
