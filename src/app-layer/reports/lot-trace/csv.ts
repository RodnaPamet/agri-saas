/**
 * A lot trace as a CSV: what is said about the trace, the warnings first, then
 * a row a lot. The first column says on every row how much was read, so a row
 * copied, sorted or filtered out of the sheet still says it.
 */
import { escapeCSV } from '@/lib/reports/csv-escape';
import type { LotTraceReport } from './report';

/** Text goes through `escapeCSV`, which disarms a formula. A number cannot hold one, and would be spoilt by it. */
const cell = (v: string | number | null) => (typeof v === 'number' ? String(v) : escapeCSV(v));

const LIST = '; ';

export function lotTraceCsv(report: LotTraceReport): string {
    const { say, status } = report;
    const columns = [
        'traceFileColStatus', 'traceFileColRow', 'colLot', 'product', 'colOnHand', 'traceFileColUnit', 'colTraceFields',
        'colTraceShareUp', 'colTraceShareDown', 'traceFileColShare', 'colTraceDistance', 'colTraceLink', 'traceShowPath', 'colTraceOtherLinks',
        'traceFileColWithdrawn', 'traceFileColText',
    ] as const;
    const said = (kind: string, text: string) => [status, kind, ...columns.slice(3).map(() => ''), text];
    const rows: (string | number | null)[][] = [
        columns.map((key) => say(key)),
        ...report.statements.flatMap((s) => {
            const kind = say(s.tone === 'warning' ? 'traceFileRowWarning' : 'traceFileRowNote');
            return [s.text, ...s.items].map((text) => said(kind, text));
        }),
        ...report.sections.flatMap((section) => [
            ...(section.note ? [said(section.title, section.note)] : []),
            ...(section.lots.length === 0 ? [said(section.title, section.empty)] : []),
            ...section.lots.map((lot) => [
                status, section.title, lot.code, lot.product, lot.onHand, lot.unit, lot.fields.join(LIST),
                section.id === 'upstream' ? lot.share : '', section.id === 'downstream' ? lot.share : '', lot.shareNotes.join(LIST),
                lot.distance, lot.link, lot.path.join(' '), lot.others.join(LIST),
                lot.withdrawn ? say('traceWithdrawnLabel') : '', '',
            ]),
        ]),
    ];
    // The mark tells Excel the text is UTF-8.
    return '\uFEFF' + rows.map((row) => row.map(cell).join(',')).join('\n');
}
