/**
 * «Ведомост» — «Рента за година» on paper (#3636; owner, 2026-12-22): a row
 * per person with what they are owed, what they were paid, what is left to
 * give them and room to sign for it. It follows the page's filters and says
 * which. No ЕГН. Returns the doc WITHOUT calling `.end()`: the route's
 * `collectPdfBuffer` finalises it.
 */
import { createPdfDocument, UNICODE_FONT, UNICODE_FONT_BOLD } from '@/lib/pdf/pdfKitFactory';
import { farmToday } from '@/lib/calendar-day-key';
import { inEur, money, kg, type OwnerRentFilters, type OwnerRentRoll } from '../../usecases/land-rent';
import type { RentPayer } from '../../usecases/rent-payouts';
import { stampCampaignPageNumbers } from './campaign-diary';
import { decares, eur, INK, kilograms, MUTED, paperDate, payerLine, RULE } from './rent-paper';

const MARGIN = 36;
const PAD = 4;

const COLUMNS: ReadonlyArray<{ header: string; share: number; align?: 'right' }> = [
    { header: '№', share: 0.05, align: 'right' },
    { header: 'Име', share: 0.26 },
    { header: 'Площ (дка)', share: 0.09, align: 'right' },
    { header: 'Рента', share: 0.13, align: 'right' },
    { header: 'Платено', share: 0.13, align: 'right' },
    { header: 'За получаване', share: 0.15, align: 'right' },
    { header: 'Подпис', share: 0.19 },
];

/** Money and produce on their own lines; never added together. */
function both(amountEur: number, amountKg: number, kgInEur: number | null = null): string {
    const parts: string[] = [];
    if (amountEur > 0) parts.push(eur(amountEur));
    if (amountKg > 0) parts.push(kgInEur != null ? `${kilograms(amountKg)}\n(${eur(kgInEur)})` : kilograms(amountKg));
    return parts.join('\n') || '—';
}

/** The table's rows and its totals row, as printed. */
export function rentStatementRows(roll: OwnerRentRoll): { rows: string[][]; total: string[] } {
    const price = roll.producePricePerTonneEur;
    // To HAND OUT: somebody already overpaid does not lower what the rest get.
    const toPay = roll.owners.map((o) => ({ eur: Math.max(o.dueEur, 0), kg: Math.max(o.dueKg, 0) }));
    const rows = roll.owners.map((o, i) => [
        String(i + 1),
        o.deceased ? `${o.fullName} (починал собственик)` : o.fullName,
        decares(o.areaDca),
        both(o.rentEur, o.rentKg),
        both(o.paidEur, o.paidKg),
        both(toPay[i].eur, toPay[i].kg, inEur(toPay[i].kg, price)),
        '',
    ]);
    const dueEur = money(toPay.reduce((s, p) => s + p.eur, 0));
    const dueKg = kg(toPay.reduce((s, p) => s + p.kg, 0));
    const t = roll.totals;
    return {
        rows,
        total: ['', 'Общо', decares(t.areaDca), both(t.rentEur, t.rentKg), both(t.paidEur, t.paidKg), both(dueEur, dueKg, inEur(dueKg, price)), ''],
    };
}

/** What the statement covers, and what it could not count. */
export function rentStatementNotes(roll: OwnerRentRoll, filters: OwnerRentFilters): string[] {
    const notes: string[] = [];
    const lessor = roll.options.leases.find((l) => l.id === filters.leaseId)?.lessorName;
    const only = [
        filters.leaseId && (lessor ? `договор с ${lessor}` : `договор, който не е от сезон ${roll.seasonYear}`),
        filters.locality && `местност ${filters.locality}`,
        filters.landCategory && `категория ${filters.landCategory}`,
    ].filter(Boolean);
    if (only.length > 0) notes.push(`Само за: ${only.join('; ')}.`);
    if (roll.producePricePerTonneEur != null) {
        notes.push(`Рентата в натура е по ${eur(roll.producePricePerTonneEur)} на тон.`);
    }
    if (roll.unresolved.length > 0) {
        notes.push('Ведомостта не е пълна: част от рентата не може да се сметне. Причините са в «Рента за година».');
    }
    if (roll.truncated) notes.push(`Сметнати са първите ${roll.leaseCap} договора.`);
    return notes;
}

export function generateRentStatementPdf({
    roll,
    payer,
    filters,
}: {
    roll: OwnerRentRoll;
    payer: RentPayer;
    filters: OwnerRentFilters;
}): PDFKit.PDFDocument {
    const title = `Ведомост за рента за ${roll.seasonYear} г.`;
    const doc = createPdfDocument(
        {
            tenantName: payer.name,
            reportTitle: title,
            generatedAt: new Date().toISOString(),
            watermark: 'NONE',
            fontFamily: 'unicode',
        },
        { layout: 'landscape', margins: { top: MARGIN, bottom: MARGIN, left: MARGIN, right: MARGIN } },
    );
    const width = doc.page.width - 2 * MARGIN;
    const bottom = doc.page.height - MARGIN;
    const widths = COLUMNS.map((c) => c.share * width);

    doc.font(UNICODE_FONT_BOLD).fontSize(15).fillColor(INK).text(title, MARGIN, MARGIN, { width });
    doc.font(UNICODE_FONT).fontSize(9).fillColor(MUTED);
    doc.text(`${payerLine(payer)} · ${paperDate(farmToday())}`, MARGIN, doc.y + 2, { width });
    for (const note of rentStatementNotes(roll, filters)) doc.text(note, MARGIN, doc.y + 2, { width });
    let y = doc.y + 10;

    const heightOf = (cells: string[], bold: boolean) => {
        doc.font(bold ? UNICODE_FONT_BOLD : UNICODE_FONT).fontSize(9);
        return Math.max(...cells.map((c, i) => doc.heightOfString(c || ' ', { width: widths[i] - 2 * PAD }))) + 2 * PAD;
    };
    const draw = (cells: string[], bold: boolean, minHeight = 0) => {
        const height = Math.max(heightOf(cells, bold), minHeight);
        doc.font(bold ? UNICODE_FONT_BOLD : UNICODE_FONT).fontSize(9).fillColor(INK);
        let x = MARGIN;
        cells.forEach((cell, i) => {
            if (cell) doc.text(cell, x + PAD, y + PAD, { width: widths[i] - 2 * PAD, align: COLUMNS[i].align ?? 'left' });
            doc.rect(x, y, widths[i], height).strokeColor(RULE).lineWidth(0.5).stroke();
            x += widths[i];
        });
        y += height;
    };
    const header = () => draw(COLUMNS.map((c) => c.header), true);
    const row = (cells: string[], bold: boolean) => {
        // 26 pt is room for a signature.
        if (y + Math.max(heightOf(cells, bold), 26) > bottom) {
            doc.addPage();
            y = MARGIN;
            header();
        }
        draw(cells, bold, 26);
    };

    const { rows, total } = rentStatementRows(roll);
    header();
    rows.forEach((cells) => row(cells, false));
    row(total, true);

    stampCampaignPageNumbers(doc);
    return doc;
}
