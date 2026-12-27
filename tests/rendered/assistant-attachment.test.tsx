/**
 * A file attached in the website's conversation (#3898).
 *
 * What a careless change breaks: a photo sent to be recognised before the
 * person agreed to the AI features, a guess with no way back, a file that
 * opens another farm's page, and an answer for a file already taken away.
 */
import { act, renderHook, waitFor } from '@testing-library/react';

const sendPhotoHint = jest.fn();
const downscalePhoto = jest.fn();
jest.mock('@/lib/image/downscale-photo', () => ({ downscalePhoto: (file: File) => downscalePhoto(file) }));
jest.mock('@/components/ag/photo-hint-dialog', () => ({ sendPhotoHint: (...args: unknown[]) => sendPhotoHint(...args) }));

import { linesOf, possibleForms, useAttachment } from '@/components/assistant/use-attachment';
import { leaveFile, takeFile } from '@/lib/assistant/waiting-file';
import { documentStatus, lostOn, type DocumentRow, type DocumentSettings } from '@/app/t/[tenantSlug]/(app)/documents/document-row';
import { restoreViewport, setViewport } from './viewport';

/** What of a `Response` is read here; jsdom has none. */
const answers = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body, headers: new Map() });
type Answer = ReturnType<typeof answers>;

const photo = () => new File(['x'], 'snimka.jpg', { type: 'image/jpeg' });
const ensure = jest.fn();
let kind: () => Promise<Answer>;
const calls = () => (global.fetch as jest.Mock).mock.calls.map(([url]) => String(url));

beforeEach(() => {
    setViewport('desktop');
    jest.clearAllMocks();
    ensure.mockResolvedValue(true);
    downscalePhoto.mockImplementation(async (file: File) => file);
    kind = async () => answers({ kind: 'document', opens: ['invoice', 'document'] });
    global.fetch = jest.fn(async (url: string) => {
        if (url.endsWith('/file-kind')) return kind();
        if (url.endsWith('/invoice-scan')) {
            return answers({
                invoiceFileId: 'file-1',
                lines: [{ category: 'FUEL', amount: 12.5, supplier: 'Тест', description: null, invoiceFileId: 'file-1', currency: 'EUR' }],
                warnings: [],
            });
        }
        return answers([{ id: 'loc-1', name: 'Блок 1' }]);
    }) as unknown as typeof fetch;
});

afterEach(() => restoreViewport());

const hook = () => renderHook(() => useAttachment('acme', ensure)).result;

it('knows boundaries and office files by their type, and asks nobody', async () => {
    expect(possibleForms(new File([], 'poleta.KMZ'))[0]).toBe('boundaries');
    expect(possibleForms(new File([], 'sklad.xlsx'))).toEqual(['table', 'document']);
    expect(possibleForms(new File([], 'RAZHODI.CSV', { type: 'text/csv' }))).toEqual(['table', 'document']);
    expect(possibleForms(new File([], 'sklad.xls'))).toEqual(['document']);
    const at = hook();
    await act(async () => {
        expect(await at.current.take(new File(['x'], 'poleta.kml'), '')).toBe('boundaries');
    });
    expect(at.current.attachment?.step).toEqual({ kind: 'blocks', of: 'boundaries', blocks: [{ id: 'loc-1', name: 'Блок 1' }] });
    // Fields only: a silo and a farmyard are blocks as well.
    expect(calls()).toEqual(['/api/t/acme/locations?kind=FIELD']);
});

it('answers which form, and keeps the others for a wrong guess', async () => {
    const at = hook();
    await act(async () => {
        expect(await at.current.take(photo(), 'договорът за аренда')).toBe('document');
    });
    expect(at.current.attachment?.forms).toEqual(['invoice', 'document']);
    const [, init] = (global.fetch as jest.Mock).mock.calls[0];
    expect((init.body as FormData).get('words')).toBe('договорът за аренда');
});

it('reads a recognised invoice into expenses, with the invoice on each', async () => {
    kind = async () => answers({ kind: 'invoice', opens: ['invoice', 'document'] });
    const at = hook();
    await act(async () => void (await at.current.take(photo(), '')));
    // Reading keeps the file on the farm: nothing is sent before the person says so.
    expect(at.current.attachment?.step).toEqual({ kind: 'known', taken: 'invoice' });
    expect(calls().some((url) => url.endsWith('/invoice-scan'))).toBe(false);
    await act(async () => at.current.choose('invoice'));
    expect(at.current.attachment?.step).toEqual({
        kind: 'lines',
        lines: [{ category: 'FUEL', amount: 12.5, supplier: 'Тест', invoiceFileId: 'file-1' }],
        leftOut: false,
        warnings: [],
    });
    // Pressed again, the same lines are there: a second reading keeps a second file.
    await act(async () => at.current.choose('invoice'));
    expect(calls().filter((url) => url.endsWith('/invoice-scan'))).toHaveLength(1);
});

it('reads a delivery note into goods, with what the paper is missing', async () => {
    kind = async () => answers({ kind: 'delivery', opens: ['invoice', 'delivery', 'document'] });
    const goods = { productName: 'Селитра', quantity: 500, unitLabel: 'kg', totalCostAmount: 400 };
    const warnings = [{ code: 'DELIVERY_NOTE_LINES_UNREADABLE', params: { count: 1 } }];
    const others = global.fetch;
    global.fetch = jest.fn(async (url: string) =>
        url.endsWith('/inventory/note-scan')
            ? answers({ lines: [{ productName: 'Нещо', quantity: 'много' }, goods], inCosts: [1], warnings })
            : others(url),
    ) as unknown as typeof fetch;
    const at = hook();
    await act(async () => void (await at.current.take(photo(), '')));
    expect(at.current.attachment?.step).toEqual({ kind: 'goods', goods: [{ ...goods, inCosts: true }], warnings });
    // Another form and back: the goods are not read again, and what was opened stays marked.
    act(() => at.current.markOpened('delivery:0'));
    await act(async () => at.current.choose('invoice'));
    await act(async () => at.current.choose('delivery'));
    expect(at.current.attachment).toMatchObject({ step: { kind: 'goods', goods: [{ ...goods, inCosts: true }] }, opened: ['delivery:0'] });
    expect(calls().filter((url) => url.endsWith('/note-scan'))).toHaveLength(1);
});

it('a soil report goes to a parcel the person names, and is not read here', async () => {
    kind = async () => answers({ kind: 'soil', opens: ['invoice', 'soil', 'document'] });
    const others = global.fetch;
    global.fetch = jest.fn(async (url: string) =>
        url.includes('/parcels?')
            ? answers({ parcels: [{ id: 'p-1', name: '101', displayName: 'До реката' }, { id: 'p-2', name: '102', displayName: null }] })
            : others(url),
    ) as unknown as typeof fetch;
    const at = hook();
    await act(async () => void expect(await at.current.take(photo(), '')).toBe('soil'));
    expect(at.current.attachment?.step).toEqual({ kind: 'blocks', of: 'soil', blocks: [{ id: 'loc-1', name: 'Блок 1' }] });
    await act(async () => at.current.parcelsOf('loc-1'));
    expect(at.current.attachment?.step).toEqual({
        kind: 'parcels', parcels: [{ id: 'p-1', name: 'До реката' }, { id: 'p-2', name: '102' }],
    });
    expect(calls().some((url) => url.includes('soil-report-scan'))).toBe(false);
});

it.each([
    ['is not sure', async () => answers({ kind: 'unsure', opens: ['invoice', 'document'] })],
    ['refuses', async () => answers({}, 429)],
    ['does not answer', () => Promise.reject(new Error('offline'))],
])('asks the person when the server %s', async (_name, answer) => {
    kind = answer as () => Promise<Answer>;
    const at = hook();
    await act(async () => {
        expect(await at.current.take(photo(), '')).toBeNull();
    });
    expect(at.current.attachment?.step).toEqual({ kind: 'known', taken: null });
    expect(at.current.attachment?.forms).toContain('document');
});

it('sends no photo before the person agrees', async () => {
    ensure.mockResolvedValue(false);
    const at = hook();
    await act(async () => void (await at.current.take(photo(), '')));
    await act(async () => at.current.choose('plant'));
    expect(global.fetch).not.toHaveBeenCalled();
    expect(sendPhotoHint).not.toHaveBeenCalled();
});

it('drops the answer for a file already taken away', async () => {
    let answer: (response: Answer) => void = () => undefined;
    kind = () => new Promise((resolve) => (answer = resolve));
    const at = hook();
    let taken: Promise<unknown> = Promise.resolve();
    act(() => void (taken = at.current.take(photo(), '')));
    await waitFor(() => expect(global.fetch).toHaveBeenCalled());
    act(() => at.current.remove());
    await act(async () => {
        answer(answers({ kind: 'invoice', opens: ['invoice'] }));
        expect(await taken).toBeNull();
    });
    expect(at.current.attachment).toBeNull();
    expect(calls()).toHaveLength(1);
});

it('leaves out an invoice line it cannot read', () => {
    expect(linesOf({ lines: [{ category: 'FUEL', amount: 'много' }, { category: 'FUEL', amount: '3.20' }] })).toEqual([
        { category: 'FUEL', amount: 3.2 },
    ]);
    expect(linesOf(null)).toEqual([]);
});

it('hands a file over once, on the page it was left for, to its own form', () => {
    const file = photo();
    const on = (page: string) => window.history.replaceState(null, '', page);
    // From one block to another: the first is still on the screen, and listens.
    on('/t/acme/locations/a');
    leaveFile('boundaries', '/t/acme/locations/b', file);
    expect(takeFile('boundaries')).toBeNull();
    on('/t/acme/locations/b');
    expect(takeFile('document')).toBeNull();
    expect(takeFile('boundaries')).toBe(file);
    expect(takeFile('boundaries')).toBeNull();
});

const invoice = (body: unknown, status = 200) => {
    global.fetch = jest.fn(async () => answers(body, status)) as unknown as typeof fetch;
};
const line = { category: 'FUEL', amount: 12.5 };

it.each([
    ['the server left out', { lines: [line], warnings: [{ code: 'INVOICE_LINE_FOREIGN_CURRENCY' }] }],
    ['cannot be read here', { lines: [line, { category: 'FUEL', amount: 'много' }], warnings: [] }],
])('says when the invoice has a line that %s', async (_name, body) => {
    const at = hook();
    kind = async () => answers({ kind: 'unsure', opens: ['invoice', 'document'] });
    await act(async () => void (await at.current.take(photo(), '')));
    invoice(body);
    await act(async () => at.current.choose('invoice'));
    expect(at.current.attachment?.step).toEqual({ kind: 'lines', lines: [line], leftOut: true, warnings: [] });
});

it('says that an expense may be there already, and not that a line is missing', async () => {
    const at = hook();
    kind = async () => answers({ kind: 'unsure', opens: ['invoice', 'document'] });
    await act(async () => void (await at.current.take(photo(), '')));
    const warnings = [{ code: 'INVOICE_LINES_ALREADY_RECORDED', params: { count: 1 } }];
    invoice({ lines: [line], warnings });
    await act(async () => at.current.choose('invoice'));
    expect(at.current.attachment?.step).toEqual({ kind: 'lines', lines: [line], leftOut: false, warnings });
});

it('reads the copy the farm has when an invoice did not read the first time', async () => {
    const at = hook();
    kind = async () => answers({ kind: 'unsure', opens: ['invoice', 'document'] });
    await act(async () => void (await at.current.take(photo(), '')));
    invoice({ error: { code: 'INVOICE_UNREADABLE', params: { invoiceFileId: 'file-9' } } }, 422);
    await act(async () => at.current.choose('invoice'));
    expect(at.current.attachment?.step).toMatchObject({ kind: 'failed', refused: { status: 422 } });
    await act(async () => at.current.choose('invoice'));
    const [first, second] = (global.fetch as jest.Mock).mock.calls.map(([, init]) => init.body as FormData);
    expect([first.has('file'), first.has('fileId')]).toEqual([true, false]);
    expect([second.has('file'), second.get('fileId')]).toEqual([false, 'file-9']);
});

it('reads a large photo made smaller, and keeps it as it was taken', async () => {
    const small = new File(['s'], 'malka.jpg', { type: 'image/jpeg' });
    downscalePhoto.mockResolvedValue(small);
    const at = hook();
    const large = photo();
    await act(async () => void (await at.current.take(large, '')));
    const [, init] = (global.fetch as jest.Mock).mock.calls[0];
    expect(((init.body as FormData).get('file') as File).name).toBe('malka.jpg');
    expect(at.current.attachment?.file).toBe(large);
});

it('does not send what the server would refuse for its size', async () => {
    const large = new File([new Uint8Array(11 * 1024 * 1024)], 'faktura.pdf', { type: 'application/pdf' });
    const at = hook();
    await act(async () => void (await at.current.take(large, '')));
    await act(async () => at.current.choose('invoice'));
    expect(at.current.attachment?.step).toEqual({ kind: 'too-large' });
    expect(global.fetch).not.toHaveBeenCalled();
});

it('knows an iPhone photo by its name, and says when the browser cannot open it', async () => {
    const heic = new File(['x'], 'IMG_1.HEIC');
    const at = hook();
    await act(async () => void (await at.current.take(heic, '')));
    expect(at.current.attachment).toMatchObject({ step: { kind: 'unreadable' }, forms: [] });
    downscalePhoto.mockResolvedValue(photo());
    await act(async () => void (await at.current.take(heic, '')));
    expect(at.current.attachment?.forms).toEqual(['invoice', 'document']);
    expect(at.current.attachment?.file.name).toBe('snimka.jpg');
});

it('offers only what this person and «Документи» take', async () => {
    expect(possibleForms(new File([], 'poleta.kml'))).toEqual(['boundaries']);
    const reader = renderHook(() => useAttachment('acme', ensure, (form) => form === 'plant')).result;
    await act(async () => void (await reader.current.take(new File(['x'], 'sklad.xlsx'), '')));
    expect(reader.current.attachment).toMatchObject({ step: { kind: 'known', taken: null }, forms: [] });
    // The server looks at the farm and not at «Документи», which a role can have switched off.
    kind = async () => answers({ kind: 'document', opens: ['plant', 'document'] });
    await act(async () => void expect(await reader.current.take(photo(), '')).toBeNull());
    expect(reader.current.attachment).toMatchObject({ step: { kind: 'known', taken: null }, forms: ['plant'] });
    kind = async () => answers({ kind: 'unsure', opens: [] });
    const at = hook();
    await act(async () => void (await at.current.take(photo(), '')));
    expect(at.current.attachment).toMatchObject({ step: { kind: 'known', taken: null }, forms: [] });
});

describe('a document\'s row', () => {
    const row = (over: Partial<DocumentRow>): DocumentRow => ({
        id: 'd1',
        name: 'Договор',
        contentType: 'application/pdf',
        sizeBytes: 1,
        uploadedAt: '2026-01-01T00:00:00Z',
        uploadedBy: { id: 'u1', name: null },
        expiresOn: '2027-01-01',
        purgedAt: null,
        purgeReason: null,
        purgedBy: null,
        mayDelete: true,
        drive: { state: 'OFF' },
        ...over,
    });

    it('says until when, or what became of it', () => {
        expect(documentStatus(row({}))).toEqual({ key: 'expires', day: '2027-01-01' });
        expect(documentStatus(row({ expiresOn: null }))).toEqual({ key: 'noExpiry' });
        const gone = { purgedAt: '2027-01-01T00:00:00Z' };
        expect(documentStatus(row({ ...gone, purgeReason: 'EXPIRED', drive: { state: 'COPIED' } }))).toEqual({ key: 'onlyInDrive' });
        expect(documentStatus(row({ ...gone, purgeReason: 'EXPIRED' })).key).toBe('expired');
        expect(documentStatus(row({ ...gone, purgeReason: 'DELETED', purgedBy: { id: 'u', name: 'Тест' } }))).toMatchObject({ key: 'deletedBy', who: 'Тест' });
    });

    it('warns of a document that would be lost, and only of one', () => {
        const settings = (over: Partial<DocumentSettings>): DocumentSettings => ({
            retention: 'P3M', driveSync: false, usedBytes: 0, limitBytes: 1, mayEdit: true, google: { connected: false }, ...over,
        });
        expect(lostOn(settings({}), new Date(2026, 7, 31))?.toISOString().slice(0, 10)).toBe('2026-11-30');
        expect(lostOn(settings({ retention: 'NONE' }), new Date())).toBeNull();
        expect(lostOn(settings({ driveSync: true, google: { connected: true } }), new Date())).toBeNull();
        // Switched on and connected to nothing copies nothing.
        expect(lostOn(settings({ driveSync: true }), new Date())).not.toBeNull();
    });
});
