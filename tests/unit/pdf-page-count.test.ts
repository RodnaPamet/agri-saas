/**
 * The page count is read in a child process, under the bounds of the rewrite.
 */
import zlib from 'node:zlib';

import { PDFDocument } from 'pdf-lib';

import { pdfPageCount } from '@/lib/files/pdf-page-count';
import * as isolation from '@/lib/isolation/run-isolated';

jest.mock('@/lib/observability/logger', () => ({
    logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

async function pdfOf(pages: number): Promise<Buffer> {
    const doc = await PDFDocument.create();
    for (let i = 0; i < pages; i += 1) doc.addPage();
    return Buffer.from(await doc.save());
}

afterEach(() => jest.restoreAllMocks());

it('counts the pages, and answers null for what is not a PDF or has none', async () => {
    await expect(pdfPageCount(await pdfOf(7))).resolves.toBe(7);
    await expect(pdfPageCount(Buffer.from('not a pdf'))).resolves.toBeNull();
});

it('gives up on a document that unpacks past the bound, while this process keeps running', async () => {
    const structure = Buffer.alloc(64 * 1024 * 1024, 0x20);
    structure.write('9 0 null', 0);
    const packed = zlib.deflateSync(structure, { level: 9 });
    const bytes = Buffer.concat([
        Buffer.from('%PDF-1.5\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R>>endobj\n'),
        ...Array.from({ length: 4 }, (_, i) => Buffer.concat([
            Buffer.from(`${10 + i} 0 obj<</Type/ObjStm/N 1/First 4/Filter/FlateDecode/Length ${packed.length}>>stream\n`),
            packed,
            Buffer.from('\nendstream endobj\n'),
        ])),
        Buffer.from('trailer<</Root 1 0 R/Size 20>>\n%%EOF\n'),
    ]);
    let last = performance.now();
    let stall = 0;
    const timer = setInterval(() => {
        stall = Math.max(stall, performance.now() - last);
        last = performance.now();
    }, 10);
    const pages = await pdfPageCount(bytes);
    await new Promise((r) => setTimeout(r, 30));
    clearInterval(timer);
    expect(pages).toBeNull();
    expect(stall).toBeLessThan(500);
}, 40_000);

it('a fault of ours is not reported as an unreadable document', async () => {
    jest.spyOn(isolation, 'runIsolated').mockRejectedValue(new isolation.IsolatedRunError('no such module'));
    await expect(pdfPageCount(await pdfOf(1))).rejects.toThrow('no such module');
});
