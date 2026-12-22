/**
 * A PDF that unpacks to far more than its size is refused, quickly, while this
 * process keeps serving.
 *
 * The shapes differ in how a separate scan of the bytes could misread them:
 * a filter chain, an indirect `Length`, a stream added by a later revision.
 * The bound sits inside the parser's own decoder, so all of them meet it.
 */
import zlib from 'node:zlib';

import { PDFDocument } from 'pdf-lib';

import { stripPdfMetadata } from '@/lib/files/strip-pdf-metadata';

jest.mock('@/lib/observability/logger', () => ({
    logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const HEAD =
    '%PDF-1.5\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[]/Count 0>>endobj\n';
const TAIL = 'trailer<</Root 1 0 R/Size 5>>\n%%EOF\n';

/** The payload of one object stream: a null object, then padding. */
function payload(mb: number, deflates: number): Buffer {
    let bytes: Buffer = Buffer.alloc(mb * 1024 * 1024, 0x20);
    bytes.write('9 0 null', 0);
    for (let i = 0; i < deflates; i++) bytes = zlib.deflateSync(bytes, { level: 9 });
    return bytes;
}

function objectStream(n: number, filter: string, length: string, data: Buffer): Buffer {
    return Buffer.concat([
        Buffer.from(`${n} 0 obj<</Type/ObjStm/N 1/First 4/Filter${filter}/Length ${length}>>stream\n`),
        data,
        Buffer.from('\nendstream endobj\n'),
    ]);
}

const pdf = (...parts: Buffer[]) => Buffer.concat([Buffer.from(HEAD), ...parts, Buffer.from(TAIL)]);

const once = payload(64, 1);
const twice = payload(64, 2);
const CHAIN = '[/FlateDecode/FlateDecode]';

const OVERSIZED: Array<[string, () => Buffer]> = [
    ['many object streams with a filter chain', () =>
        pdf(...Array.from({ length: 40 }, (_, i) => objectStream(10 + i, CHAIN, String(twice.length), twice)))],
    ['an indirect Length', () =>
        pdf(...Array.from({ length: 3 }, (_, i) => objectStream(10 + i, '/FlateDecode', '99 0 R', once)),
            Buffer.from(`99 0 obj ${once.length} endobj\n`))],
    ['streams added by a later revision', () =>
        Buffer.concat([
            pdf(),
            ...Array.from({ length: 3 }, (_, i) => objectStream(10 + i, '/FlateDecode', String(once.length), once)),
            Buffer.from(TAIL),
        ])],
    ['a run-length stage behind a deflate stage', () => {
        const rle = Buffer.alloc(2 * 1024 * 1024);
        for (let i = 0; i < rle.length; i += 2) { rle[i] = 129; rle[i + 1] = 0x20; }
        const data = zlib.deflateSync(rle);
        return pdf(objectStream(10, '[/FlateDecode/RunLengthDecode]', String(data.length), data));
    }],
    ['a very long filter chain', () =>
        pdf(objectStream(10, `[${'/ASCIIHexDecode'.repeat(5000)}]`, '2', Buffer.from('20')))],
];

describe('stripPdfMetadata bounds what a PDF may unpack to', () => {
    it.each(OVERSIZED)('refuses %s, and the event loop keeps running', async (_name, build) => {
        const bytes = build();
        // The control on the fixture: this is an ordinary-sized upload.
        expect(bytes.length).toBeLessThan(2 * 1024 * 1024);

        let last = performance.now();
        let stall = 0;
        const timer = setInterval(() => {
            const now = performance.now();
            stall = Math.max(stall, now - last);
            last = now;
        }, 10);
        const started = performance.now();
        await expect(stripPdfMetadata(bytes, 'application/pdf', { component: 'test' }))
            .rejects.toMatchObject({ code: 'PDF_TOO_COMPLEX', status: 400 });
        clearInterval(timer);

        expect(performance.now() - started).toBeLessThan(15_000);
        expect(stall).toBeLessThan(500);
    }, 40_000);

    it('control: one 20 MB object stream, and an ordinary object-stream document, still pass', async () => {
        const single = payload(20, 1);
        const roomy = await stripPdfMetadata(
            pdf(objectStream(10, '/FlateDecode', String(single.length), single)),
            'application/pdf',
            { component: 'test' },
        );
        expect(roomy.stripped).toBe(true);

        const doc = await PDFDocument.create();
        doc.setAuthor('Ivan Petrov');
        for (let i = 0; i < 30; i++) doc.addPage().drawText(`Page ${i}`);
        const ordinary = Buffer.from(await doc.save({ useObjectStreams: true }));
        // It really does use the feature the bound is on.
        expect(ordinary.includes('/ObjStm')).toBe(true);

        const { bytes } = await stripPdfMetadata(ordinary, 'application/pdf', { component: 'test' });
        const back = await PDFDocument.load(bytes, { updateMetadata: false });
        expect(back.getPageCount()).toBe(30);
        expect(back.getAuthor() ?? '').toBe('');
    }, 40_000);
});
