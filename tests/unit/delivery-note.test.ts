/**
 * A delivery note into filled deliveries (#3899).
 *
 * What is held: packs become the kilograms they are, a price in another
 * currency is never written as euro, nothing is stored, and the paper is
 * scanned and stripped before the AI sees it.
 */
const reader = jest.fn();
const available = { note: true };
jest.mock('@/app-layer/ai/delivery-note-reader', () => ({
    readDeliveryNote: (...a: unknown[]) => reader(...a),
    deliveryNoteReaderAvailable: () => available.note,
}));
const ready = jest.fn();
jest.mock('@/app-layer/ai/attached-file', () => ({
    ...jest.requireActual('@/app-layer/ai/attached-file'),
    readyForReading: (...a: unknown[]) => ready(...a),
}));
const budget = jest.fn();
jest.mock('@/app-layer/ai/budget-reservation', () => ({ withAiBudget: (...a: unknown[]) => budget(...a) }));
const ledger = jest.fn();
jest.mock('@/app-layer/ai/usage', () => ({ recordAiUsage: (...a: unknown[]) => ledger(...a) }));

const recorded = jest.fn();
jest.mock('@/app-layer/usecases/already-in-costs', () => ({ alreadyInCosts: (...a: unknown[]) => recorded(...a) }));

import type { DeliveryNoteLine, DeliveryNoteRead } from '@/app-layer/ai/delivery-note-reader';
import { PROPOSAL_SCHEMAS } from '@/app-layer/ai/assistant/propose';
import { DELIVERY_NOTE_MAX_LINES, proposedDeliveries, scanDeliveryNote } from '@/app-layer/usecases/delivery-note';
import { readDailyForm } from '@/lib/assistant/daily-forms';
import { makeRequestContext } from '../helpers/make-context';

const line = (over: Partial<DeliveryNoteLine> = {}): DeliveryNoteLine => ({
    productName: 'Амониева селитра', category: 'FERTILIZER', quantity: 500, unit: 'kg',
    packSize: null, packUnit: null, unitPrice: null, lineTotal: null, ...over,
});
const note = (lines: DeliveryNoteLine[], over: Partial<DeliveryNoteRead> = {}): DeliveryNoteRead => ({
    isDeliveryNote: true, supplier: 'Тест ООД', receivedOn: '2026-12-20', currency: 'EUR', lines, unreadableLineCount: 0, ...over,
});
const first = (over: Partial<DeliveryNoteLine>, of: Partial<DeliveryNoteRead> = {}) => proposedDeliveries(note([line(over)], of)).lines[0];

describe('what a line becomes', () => {
    it.each([
        ['a plain quantity', {}, { quantity: 500, unitLabel: 'kg' }],
        ['bags of a printed size', { quantity: 20, unit: 'pack', packSize: 25, packUnit: 'kg' }, { quantity: 500, unitLabel: 'kg' }],
        ['canisters', { quantity: 3, unit: 'pack', packSize: 0.1, packUnit: 'l' }, { quantity: 0.3, unitLabel: 'l' }],
        ['packs of no printed size', { quantity: 4, unit: 'pack' }, { quantity: 4, unitLabel: 'each' }],
    ] as const)('%s', (_name, over, expected) => {
        expect(first(over)).toMatchObject(expected);
    });

    it.each([
        ['the total of the line wins', { unitPrice: 0.8, lineTotal: 400 }, { totalCostAmount: 400 }],
        ['a price per kilogram', { unitPrice: 0.8 }, { unitCostAmount: 0.8 }],
        ['a price per bag is the whole line', { quantity: 20, unit: 'pack', packSize: 25, packUnit: 'kg', unitPrice: 19.99 }, { totalCostAmount: 399.8 }],
    ] as const)('%s', (_name, over, expected) => {
        const made = first(over);
        expect(made).toMatchObject(expected);
        // One or the other, never both: the form refuses that.
        expect('unitCostAmount' in made! && 'totalCostAmount' in made!).toBe(false);
    });

    it.each(['BGN', 'лв', null])('a price in «%s» is not written as euro', (currency) => {
        const result = proposedDeliveries(note([line({ lineTotal: 780 })], { currency }));
        expect(result.lines[0]).not.toHaveProperty('totalCostAmount');
        expect(result.warnings).toEqual([{ code: 'DELIVERY_NOTE_PRICES_NOT_IN_EURO', params: { count: 1 } }]);
    });

    it('leaves out a day that is none, and markup in a name', () => {
        const made = first({ productName: '<b>Карбамид</b>' }, { receivedOn: '32.13.2026', supplier: null });
        expect(made).toMatchObject({ productName: 'Карбамид' });
        expect(made).not.toHaveProperty('receivedAt');
        expect(made).not.toHaveProperty('supplier');
    });

    it('opens with the form both clients have', () => {
        const made = first({ quantity: 20, unit: 'pack', packSize: 25, packUnit: 'kg', lineTotal: 400 });
        expect(PROPOSAL_SCHEMAS.stock_receipt.safeParse(made).success).toBe(true);
        expect(readDailyForm('stock_receipt', made)).toEqual(made);
    });
});

it('says what is not shown', () => {
    const many = Array.from({ length: DELIVERY_NOTE_MAX_LINES + 3 }, (_, i) => line({ productName: `Продукт ${i}` }));
    const result = proposedDeliveries(note([...many.slice(0, 2), line({ productName: ' ' }), ...many.slice(2)], { unreadableLineCount: 2 }));
    expect(result.lines).toHaveLength(DELIVERY_NOTE_MAX_LINES - 1);
    expect(result.warnings).toEqual([
        { code: 'DELIVERY_NOTE_LINES_TRUNCATED', params: { found: many.length + 1, proposed: DELIVERY_NOTE_MAX_LINES } },
        { code: 'DELIVERY_NOTE_LINES_UNREADABLE', params: { count: 3 } },
    ]);
});

describe('reading one', () => {
    const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64)]);
    const owner = makeRequestContext('OWNER');
    const usage = { model: 'claude-sonnet-4-6', promptTokens: 2000, completionTokens: 300, totalTokens: 2300 };

    beforeEach(() => {
        jest.clearAllMocks();
        available.note = true;
        recorded.mockResolvedValue([]);
        ready.mockResolvedValue({ bytes: Buffer.from('stripped'), pages: 1 });
        budget.mockImplementation(async (_ctx: unknown, _n: unknown, run: () => unknown) => run());
        reader.mockResolvedValue({ read: note([line()]), usage });
    });

    it('shows the AI the stripped copy, and writes down what it cost', async () => {
        expect((await scanDeliveryNote(owner, JPEG)).lines).toHaveLength(1);
        expect(reader).toHaveBeenCalledWith({ bytes: Buffer.from('stripped'), mimeType: 'image/jpeg' });
        expect(ledger).toHaveBeenCalledWith(owner, expect.objectContaining({ task: 'delivery-note', totalTokens: 2300 }));
    });

    it('asks for each line whether its purchase is recorded, by the whole of it', async () => {
        reader.mockResolvedValue({ read: note([line({ lineTotal: 400 }), line({ quantity: 10, unitPrice: 0.8 }), line()]), usage });
        recorded.mockResolvedValue([1]);
        expect((await scanDeliveryNote(owner, JPEG)).inCosts).toEqual([1]);
        expect(recorded).toHaveBeenCalledWith(owner, [
            { day: '2026-12-20', total: 400 },
            { day: '2026-12-20', total: 8 },
            { day: '2026-12-20', total: undefined },
        ]);
    });

    it.each([
        ['nothing usable', null],
        ['some other paper', note([line()], { isDeliveryNote: false })],
        ['no goods on it', note([])],
    ])('%s is not recognised, and still paid for', async (_name, read) => {
        reader.mockResolvedValue({ read, usage });
        await expect(scanDeliveryNote(owner, JPEG)).rejects.toMatchObject({ code: 'DELIVERY_NOTE_NOT_RECOGNISED' });
        expect(ledger).toHaveBeenCalledTimes(1);
    });

    it('spends nothing on a reader, a long PDF, or a file that is neither', async () => {
        await expect(scanDeliveryNote(makeRequestContext('READER'), JPEG)).rejects.toMatchObject({ code: 'WRITE_FORBIDDEN_FOR_ROLE' });
        await expect(scanDeliveryNote(owner, Buffer.from('plain text'))).rejects.toMatchObject({ code: 'FILE_TYPE_NOT_ALLOWED' });
        ready.mockResolvedValue(null);
        await expect(scanDeliveryNote(owner, Buffer.from('%PDF-1.7 x'))).rejects.toMatchObject({ code: 'DELIVERY_NOTE_TOO_MANY_PAGES' });
        available.note = false;
        await expect(scanDeliveryNote(owner, JPEG)).rejects.toMatchObject({ code: 'DELIVERY_NOTE_UNAVAILABLE' });
        expect(budget).not.toHaveBeenCalled();
    });
});
