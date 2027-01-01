/**
 * A lot trace on paper, for a recall or an inspector. Drawn from the same report
 * as the CSV (`reports/lot-trace/report`), so it has no words of its own.
 *
 * A page may be read apart from the others, so how much was read is at the foot
 * of EVERY page, and the warnings are on the first. A cell too long for its row
 * goes on in the next one: nothing is shortened in silence.
 *
 * Returns the document WITHOUT calling `.end()`: `collectPdfBuffer` finalises it.
 */
import type { RequestContext } from '@/app-layer/types';
import { assertCanExport } from '@/app-layer/policies/common';
import { gatherLotTraceReport, type LotTraceReport, type ReportLot, type ReportSection, type ReportStatement } from '@/app-layer/reports/lot-trace/report';
import { createPdfDocument, UNICODE_FONT, UNICODE_FONT_BOLD } from '@/lib/pdf/pdfKitFactory';
import { formatDecimal } from '@/lib/number-format';
import { drawRuledTable } from './farm-record-diary';

/**
 * Lots listed in each direction. A row costs half a millisecond of the one
 * process that serves everybody; the CSV has no such bound.
 */
export const TRACE_PDF_LOTS = 1_000;
/** Entries under one warning on the first page; the rest are at the end. */
export const TRACE_PDF_ENTRIES = 3;

/** Column widths, as parts of the whole. */
const COLUMNS = [1.5, 1.3, 0.9, 1.7, 1.4, 0.7, 1.2, 2.3, 2.2].map((weight) => ({ weight }));
const COLUMNS_TOTAL = COLUMNS.reduce((sum, { weight }) => sum + weight, 0);

const INK = '#0f172a';
const MUTED = '#64748b';
const WARNING = '#b45309';
const WARNING_BG = '#fef3c7';
const PLAIN_BG = '#f1f5f9';

/** Letters of one list cell in one row. More go on in a row of their own. */
const CELL_LETTERS = 350;

/** A list cut into pieces that each fit a row. An entry is cut only when it is longer than a row itself. */
export function cellPieces(entries: readonly string[], separator: string): string[] {
    const pieces: string[] = [];
    for (const entry of entries.flatMap((e) => (e.length <= CELL_LETTERS ? [e] : e.match(new RegExp(`[\\s\\S]{1,${CELL_LETTERS}}`, 'g'))!))) {
        const last = pieces.at(-1);
        if (last !== undefined && last.length + separator.length + entry.length <= CELL_LETTERS) pieces[pieces.length - 1] = last + separator + entry;
        else pieces.push(entry);
    }
    return pieces;
}

function rowsOf(report: LotTraceReport, lot: ReportLot): string[][] {
    const { say, locale } = report;
    const lists = [cellPieces(lot.fields, ', '), cellPieces(lot.path, '\n'), cellPieces(lot.others, '\n')];
    const [fields, path, others] = lists;
    return Array.from({ length: Math.max(1, ...lists.map((l) => l.length)) }, (_, i) => {
        const list = (pieces: string[]) => pieces[i] ?? (i === 0 ? '—' : '');
        if (i > 0) return [`${lot.code} (${say('traceFileContinued')})`, '', '', list(fields), '', '', '', list(path), list(others)];
        return [
            lot.withdrawn ? `${lot.code}\n${say('traceWithdrawnLabel')}` : lot.code,
            lot.product,
            `${formatDecimal(lot.onHand, locale, 4)} ${lot.unit}`,
            list(fields),
            [lot.share || '—', ...lot.shareNotes].join('\n'),
            lot.distance === null ? '—' : String(lot.distance),
            lot.link || '—',
            list(path),
            list(others),
        ];
    });
}

export function renderLotTracePdf(report: LotTraceReport): PDFKit.PDFDocument {
    const { say, root } = report;
    const title = say('traceEvidenceTitle', { code: report.lotCode });
    const doc = createPdfDocument(
        { tenantName: report.farmName, reportTitle: title, generatedAt: new Date().toISOString(), watermark: 'NONE', fontFamily: 'unicode' },
        { layout: 'landscape' },
    );
    const { left, right, bottom } = doc.page.margins;
    const width = doc.page.width - left - right;
    const end = doc.page.height - bottom;
    const write = (text: string, { size = 8.5, bold = false, color = INK, indent = 0 } = {}) =>
        doc.font(bold ? UNICODE_FONT_BOLD : UNICODE_FONT).fontSize(size).fillColor(color).text(text, left + indent, doc.y, { width: width - indent });
    /** A heading never stands alone at the foot of a page. */
    const heading = (text: string, room: number) => {
        if (doc.y + room > end) doc.addPage();
        else doc.y += 8;
        write(text, { size: 11, bold: true });
        doc.y += 3;
    };
    const statement = (s: ReportStatement) => {
        const color = { warning: WARNING, plain: INK, note: MUTED }[s.tone];
        write(s.text, { color });
        for (const item of s.items) write(`• ${item}`, { color, indent: 10 });
        doc.y += 3;
    };

    write(title, { size: 16, bold: true });
    write([report.farmName, say('traceFileMade', { date: report.madeAt })].filter(Boolean).join(' · '), { size: 9, color: MUTED });
    write(`${say('product')}: ${root.product} · ${say('colOnHand')}: ${formatDecimal(root.onHand, report.locale, 4)} ${root.unit}`, { size: 9 });
    doc.y += 6;
    const followed = report.state === 'followed';
    doc.font(UNICODE_FONT_BOLD).fontSize(9.5);
    const boxHeight = doc.heightOfString(report.status, { width: width - 12 }) + 10;
    const boxTop = doc.y;
    doc.rect(left, boxTop, width, boxHeight).fill(followed ? PLAIN_BG : WARNING_BG);
    doc.fillColor(followed ? INK : WARNING).text(report.status, left + 6, boxTop + 5, { width: width - 12 });
    doc.y = boxTop + boxHeight;

    const warnings = report.statements.filter((s) => s.tone === 'warning');
    if (warnings.length > 0) heading(say('traceFileWarnings'), 0);
    warnings.forEach(statement);
    heading(say('traceEvidenceCompleteness'), 60);
    report.statements.filter((s) => s.tone !== 'warning').forEach(statement);

    for (const section of report.sections) drawSection(section);
    if (report.inFull.length > 0) {
        heading(say('traceFileAllEntries'), 60);
        report.inFull.forEach(statement);
    }

    function drawSection(section: ReportSection) {
        const rows = section.lots.flatMap((lot) => rowsOf(report, lot));
        doc.font(UNICODE_FONT).fontSize(7);
        const firstRow = Math.max(0, ...(rows[0] ?? []).map((text, i) => doc.heightOfString(text, { width: (COLUMNS[i].weight / COLUMNS_TOTAL) * width - 6 })));
        heading(section.title, 70 + firstRow);
        if (section.note) write(section.note, { color: WARNING });
        if (rows.length === 0) {
            write(section.empty, { color: followed ? MUTED : WARNING });
            return;
        }
        const headers = [
            'colLot', 'product', 'colOnHand', 'colTraceFields', section.id === 'downstream' ? 'colTraceShareDown' : 'colTraceShareUp',
            'colTraceDistance', 'colTraceLink', 'traceShowPath', 'colTraceOtherLinks',
        ] as const;
        const at = drawRuledTable(doc, doc.y + 4, headers.map((key) => say(key)), COLUMNS, rows, 0);
        doc.x = left;
        doc.y = at + 6;
    }

    const pages = doc.bufferedPageRange();
    for (let i = 0; i < pages.count; i++) {
        doc.switchToPage(pages.start + i);
        // Below the text area, where a line would otherwise open a new page.
        doc.page.margins.bottom = 0;
        const y = doc.page.height - bottom + 12;
        const number = say('traceFilePage', { page: String(i + 1), pages: String(pages.count) });
        doc.font(UNICODE_FONT).fontSize(7.5).fillColor(MUTED).text(`${report.lotCode} · ${number}`, left, y, { width, align: 'right', height: 10, ellipsis: true });
        doc.font(UNICODE_FONT_BOLD).fillColor(followed ? INK : WARNING).text(report.status, left, y + 10, { width, height: 20, ellipsis: true });
    }
    return doc;
}

export async function generateLotTracePdf(
    ctx: RequestContext,
    lotId: string,
    options: { documentNames?: boolean } = {},
): Promise<{ doc: PDFKit.PDFDocument; report: LotTraceReport }> {
    assertCanExport(ctx);
    const report = await gatherLotTraceReport(ctx, lotId, { maxLots: TRACE_PDF_LOTS, maxEntries: TRACE_PDF_ENTRIES, ...options });
    return { doc: renderLotTracePdf(report), report };
}
