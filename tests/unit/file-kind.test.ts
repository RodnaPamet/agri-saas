/**
 * A file attached in the conversation (#3898): which form it belongs to.
 *
 * What is held: nothing of it is kept, it is scanned and stripped before the
 * AI sees it, a doubt is a question to the person, and no form is named that
 * this person does not have.
 */
const reader = jest.fn();
const available = { invoice: true, plant: true, kind: true, note: true, soil: true };
jest.mock('@/app-layer/ai/delivery-note-reader', () => ({ deliveryNoteReaderAvailable: () => available.note }));
jest.mock('@/app-layer/ai/file-kind-reader', () => ({
    ...jest.requireActual('@/app-layer/ai/file-kind-reader'),
    readFileKind: (...a: unknown[]) => reader(...a),
    fileKindReaderAvailable: () => available.kind,
}));
jest.mock('@/app-layer/ai/soil-report-reader', () => ({ soilReportReaderAvailable: () => available.soil }));
jest.mock('@/app-layer/ai/invoice-reader', () => ({ invoiceReaderAvailable: () => available.invoice }));
jest.mock('@/app-layer/ai/photo-hint-availability', () => ({ photoHintReaderAvailable: () => available.plant }));

const order: string[] = [];
const scan = jest.fn();
jest.mock('@/lib/upload/ingest', () => ({ scanOrRefuse: (...a: unknown[]) => scan(...a) }));
const pages = jest.fn();
jest.mock('@/lib/files/pdf-page-count', () => ({ pdfPageCount: (...a: unknown[]) => pages(...a) }));
const strip = jest.fn();
jest.mock('@/lib/images/strip-metadata', () => ({ stripImageMetadata: (...a: unknown[]) => strip(...a) }));
const stripPdf = jest.fn();
jest.mock('@/lib/files/strip-pdf-metadata', () => ({ stripPdfMetadata: (...a: unknown[]) => stripPdf(...a) }));

const budget = jest.fn();
jest.mock('@/app-layer/ai/budget-reservation', () => ({ withAiBudget: (...a: unknown[]) => budget(...a) }));
const ledger = jest.fn();
jest.mock('@/app-layer/ai/usage', () => ({ recordAiUsage: (...a: unknown[]) => ledger(...a) }));
const module_ = jest.fn();
jest.mock('@/app-layer/usecases/modules', () => ({ isModuleAvailable: (...a: unknown[]) => module_(...a) }));
const flag = jest.fn();
jest.mock('@/lib/feature-flags', () => ({ isFeatureEnabled: (...a: unknown[]) => flag(...a) }));

import { FILE_KIND_MAX_BYTES, FILE_KIND_MAX_WORDS, recogniseFile } from '@/app-layer/usecases/file-kind';
import { makeRequestContext } from '../helpers/make-context';

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64)]);
const PDF = Buffer.from('%PDF-1.7 synthetic');
const owner = makeRequestContext('OWNER');
const ask = (bytes = JPEG, words = '', ctx = owner) => recogniseFile(ctx, { bytes, words });

beforeEach(() => {
    jest.resetAllMocks();
    order.length = 0;
    Object.assign(available, { invoice: true, plant: true, kind: true, note: true, soil: true });
    module_.mockResolvedValue(true);
    flag.mockResolvedValue(true);
    scan.mockImplementation(async () => void order.push('scan'));
    pages.mockImplementation(async () => { order.push('pages'); return 1; });
    strip.mockImplementation(async () => { order.push('strip'); return { bytes: Buffer.from('stripped') }; });
    stripPdf.mockImplementation(async () => { order.push('strip'); return { bytes: Buffer.from('stripped pdf') }; });
    budget.mockImplementation(async (_ctx: unknown, _n: unknown, run: () => unknown) => { order.push('budget'); return run(); });
    reader.mockImplementation(async () => {
        order.push('read');
        return { kind: 'invoice', usage: { model: 'claude-haiku-4-5', promptTokens: 900, completionTokens: 20, totalTokens: 920 } };
    });
});
const answers = (kind: string | null) =>
    reader.mockResolvedValue({ kind, usage: { model: 'claude-haiku-4-5', promptTokens: 1, completionTokens: 1, totalTokens: 2 } });

describe('what it is', () => {
    it.each(['invoice', 'delivery', 'soil', 'plant', 'document'])('%s is the form it opens', async (kind) => {
        answers(kind);
        expect(await ask()).toEqual({ kind, opens: ['invoice', 'delivery', 'soil', 'plant', 'document'] });
    });

    it.each([['the AI is not sure', 'unsure'], ['the AI gave no usable answer', null]])('%s: the person is asked', async (_w, kind) => {
        answers(kind);
        expect(await ask()).toEqual({ kind: 'unsure', opens: ['invoice', 'delivery', 'soil', 'plant', 'document'] });
    });

    it('a PDF is never a sick plant', async () => {
        answers('plant');
        expect(await ask(PDF)).toEqual({ kind: 'unsure', opens: ['invoice', 'delivery', 'soil', 'document'] });
        expect(reader.mock.calls[0][0]).toMatchObject({ mimeType: 'application/pdf' });
    });

    it('a form this person does not have is neither offered nor named', async () => {
        module_.mockResolvedValue(false);
        flag.mockResolvedValue(true);
        answers('invoice');
        // A soil report needs no module: it belongs to a parcel.
        expect(await ask()).toEqual({ kind: 'unsure', opens: ['soil', 'plant', 'document'] });
        flag.mockResolvedValue(false);
        available.soil = false;
        reader.mockClear();
        // One form left: nothing to ask the AI about.
        expect(await ask()).toEqual({ kind: 'document', opens: ['document'] });
        available.soil = true;
        expect(reader).not.toHaveBeenCalled();
    });

    it('somebody who may only look can still ask about a plant, and save nothing', async () => {
        expect(await ask(JPEG, '', makeRequestContext('READER'))).toEqual({ kind: 'plant', opens: ['plant'] });
        expect(await ask(PDF, '', makeRequestContext('READER'))).toEqual({ kind: 'unsure', opens: [] });
    });

    it('with no AI here, or a PDF longer than any invoice, the person is asked', async () => {
        available.kind = false;
        expect(await ask()).toMatchObject({ kind: 'unsure' });
        available.kind = true;
        for (const count of [6, null]) {
            pages.mockResolvedValue(count);
            expect(await ask(PDF)).toMatchObject({ kind: 'unsure' });
        }
        expect(reader).not.toHaveBeenCalled();
        expect(budget).not.toHaveBeenCalled();
    });
});

describe('what happens to the file', () => {
    it('is scanned, then stripped, then shown to the AI once, and the spend is written down', async () => {
        await ask(PDF);
        expect(order).toEqual(['scan', 'pages', 'strip', 'budget', 'read']);
        expect(reader.mock.calls[0][0].bytes.toString()).toBe('stripped pdf');
        expect(ledger).toHaveBeenCalledTimes(1);
        expect(ledger.mock.calls[0][1]).toMatchObject({ task: 'file-kind', totalTokens: 920 });
        // Nothing in the ledger can be matched with a file.
        await ask(PDF);
        expect(ledger.mock.calls[0][1].promptHash).not.toBe(ledger.mock.calls[1][1].promptHash);
    });

    it('an infected one is refused before anything opens it', async () => {
        scan.mockRejectedValue(Object.assign(new Error('infected'), { code: 'FILE_INFECTED' }));
        await expect(ask(PDF)).rejects.toMatchObject({ code: 'FILE_INFECTED' });
        expect(order).toEqual([]);
    });

    it.each([
        ['nothing', Buffer.alloc(0), 'FILE_EMPTY'],
        ['too much', Buffer.concat([JPEG, Buffer.alloc(FILE_KIND_MAX_BYTES)]), 'FILE_TOO_LARGE'],
        ['a program with a photo\'s name', Buffer.from('MZ not a photo at all'), 'FILE_TYPE_NOT_ALLOWED'],
    ])('%s is refused', async (_what, bytes, code) => {
        await expect(ask(bytes)).rejects.toMatchObject({ code });
        expect(scan).not.toHaveBeenCalled();
    });

    it('the farmer\'s words go along as data, short and without markup', async () => {
        await ask(JPEG, `<b>фактура</b> за торове ${'х'.repeat(2000)}`);
        const { words } = reader.mock.calls[0][0] as { words: string };
        expect(words.startsWith('фактура за торове')).toBe(true);
        expect(words.length).toBeLessThanOrEqual(FILE_KIND_MAX_WORDS);
    });
});
