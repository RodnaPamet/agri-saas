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

export async function pdfPageTexts(file: Uint8Array): Promise<string[]> {
    const pdf = await PDFDocument.load(file);
    return pdf.getPages().map(({ node }) => {
        const fonts = new Map<string, Map<number, string>>();
        const dict = node.Resources()?.lookupMaybe(PDFName.of('Font'), PDFDict);
        for (const [name, ref] of dict?.entries() ?? []) {
            const font = pdf.context.lookup(ref, PDFDict);
            fonts.set(name.asString().slice(1), glyphMap(inflate(pdf.context.lookup(font.get(PDFName.of('ToUnicode'))))));
        }
        const contents = node.Contents();
        const streams = contents instanceof PDFArray ? contents.asArray().map((ref) => pdf.context.lookup(ref)) : [contents];
        let font = new Map<number, string>();
        const lines: string[] = [];
        for (const m of streams.map(inflate).join('\n').matchAll(/\/(\w+)\s+[\d.]+\s+Tf|\[([^\]]*)\]\s*TJ/g)) {
            if (m[1]) font = fonts.get(m[1]) ?? new Map();
            else lines.push([...m[2].matchAll(/<(\w+)>/g)].map(([, run]) => (run.match(/.{4}/g) ?? []).map((g) => font.get(hex(g)) ?? '\uFFFD').join('')).join(''));
        }
        return lines.join('\n');
    });
}

/** Without any white space: where a line wrapped is the layout's business. */
export const flat = (text: string) => text.replace(/\s+/g, '');
