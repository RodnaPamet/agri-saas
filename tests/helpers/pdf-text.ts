/**
 * The text of each page of a PDF, read back through every font's own ToUnicode
 * map, so Cyrillic drawn with a subset font can be asserted on. Glyphs are
 * joined in drawing order and lines by a newline; `flat` undoes the wrapping.
 */
import zlib from 'node:zlib';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFRawStream, type PDFObject } from 'pdf-lib';

const hex = (s: string) => parseInt(s, 16);
const utf16 = (s: string) => String.fromCharCode(...(s.match(/.{4}/g) ?? []).map(hex));

function inflate(stream: PDFObject | undefined): string {
    if (!(stream instanceof PDFRawStream)) return '';
    const bytes = Buffer.from(stream.contents);
    return (stream.dict.has(PDFName.of('Filter')) ? zlib.inflateSync(bytes) : bytes).toString('latin1');
}

function glyphMap(cmap: string): Map<number, string> {
    const map = new Map<number, string>();
    for (const [, block] of cmap.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
        for (const [, from, , list] of block.matchAll(/<(\w+)>\s*<(\w+)>\s*\[([^\]]*)\]/g)) {
            [...list.matchAll(/<([\w\s]*)>/g)].forEach(([, to], i) => map.set(hex(from) + i, utf16(to.replace(/\s/g, ''))));
        }
        for (const [, from, to, first] of block.replace(/\[[^\]]*\]/g, '').matchAll(/<(\w+)>\s*<(\w+)>\s*<(\w+)>/g)) {
            for (let g = hex(from); g <= hex(to); g++) map.set(g, String.fromCharCode(hex(first) + g - hex(from)));
        }
    }
    for (const [, block] of cmap.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
        for (const [, from, to] of block.matchAll(/<(\w+)>\s*<(\w+)>/g)) map.set(hex(from), utf16(to));
    }
    return map;
}

/** One drawn piece of text. `top` is how far down the page its baseline is, in points. */
export interface PdfTextRun { text: string; font: string; top: number }

export async function pdfTextRuns(file: Uint8Array): Promise<PdfTextRun[][]> {
    const pdf = await PDFDocument.load(file);
    return pdf.getPages().map(({ node }) => {
        const fonts = new Map<string, { name: string; map: Map<number, string> }>();
        const dict = node.Resources()?.lookupMaybe(PDFName.of('Font'), PDFDict);
        for (const [name, ref] of dict?.entries() ?? []) {
            const font = pdf.context.lookup(ref, PDFDict);
            fonts.set(name.asString().slice(1), {
                name: String(font.get(PDFName.of('BaseFont'))),
                map: glyphMap(inflate(pdf.context.lookup(font.get(PDFName.of('ToUnicode'))))),
            });
        }
        const contents = node.Contents();
        const streams = contents instanceof PDFArray ? contents.asArray().map((ref) => pdf.context.lookup(ref)) : [contents];
        let font = { name: '', map: new Map<number, string>() };
        let top = 0;
        const runs: PdfTextRun[] = [];
        for (const m of streams.map(inflate).join('\n').matchAll(/\/(\w+)\s+[\d.]+\s+Tf|\[([^\]]*)\]\s*TJ|([-\d.]+)\s+Tm/g)) {
            if (m[1]) font = fonts.get(m[1]) ?? { name: '', map: new Map() };
            else if (m[3]) top = node.MediaBox().asRectangle().height - Number(m[3]);
            else runs.push({ font: font.name, top, text: [...m[2].matchAll(/<(\w+)>/g)].map(([, run]) => (run.match(/.{4}/g) ?? []).map((g) => font.map.get(hex(g)) ?? '\uFFFD').join('')).join('') });
        }
        return runs;
    });
}

export async function pdfPageTexts(file: Uint8Array): Promise<string[]> {
    return (await pdfTextRuns(file)).map((runs) => runs.map((run) => run.text).join('\n'));
}

/** Without any white space: where a line wrapped is the layout's business. */
export const flat = (text: string) => text.replace(/\s+/g, '');
