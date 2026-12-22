/**
 * «Разписка» — what one person was given for a season's rent (#3636; owner,
 * 2026-12-22): who paid, who received, for which парцели, how much and when,
 * and two places to sign. A5 landscape, half an A4 sheet.
 *
 * The figures are the ones saved with the payout, price per tonne included,
 * so a receipt printed again next year says what it said the first time.
 * No ЕГН, by the owner's standing decision. Returns the doc WITHOUT calling
 * `.end()`: the route's `collectPdfBuffer` finalises it.
 */
import { createPdfDocument, UNICODE_FONT, UNICODE_FONT_BOLD } from '@/lib/pdf/pdfKitFactory';
import type { RentPayer, RentPayout } from '../../usecases/rent-payouts';
import { eur, INK, kilograms, MUTED, paperDate, payerLine, RULE } from './rent-paper';

const LABEL_WIDTH = 120;

/** The receipt's lines, label and value, in the order they are printed. */
export function rentReceiptLines({
    payout,
    ownerName,
    payer,
}: {
    payout: RentPayout;
    ownerName: string;
    payer: RentPayer;
}): Array<[label: string, value: string]> {
    const lines: Array<[string, string]> = [
        ['Платец', payerLine(payer)],
        ['Получател', payout.receivedBy ?? ownerName],
    ];
    if (payout.receivedBy) lines.push(['Вместо собственика', ownerName]);
    lines.push(['Основание', `Рента за ${payout.seasonYear} г.`]);
    if (payout.cadastralIds.length > 0) lines.push(['Парцели', payout.cadastralIds.join(', ')]);
    if (payout.amountKg > 0) lines.push(['Рента в натура', kilograms(payout.amountKg)]);
    if (payout.amountEur > 0) lines.push(['Рента в пари', eur(payout.amountEur)]);
    if (payout.convertedKg > 0 && payout.pricePerTonneEur != null) {
        lines.push([
            'Вместо натура',
            `${eur(payout.convertedEur)} за ${kilograms(payout.convertedKg)} по ${eur(payout.pricePerTonneEur)}/т`,
        ]);
    }
    const inMoney = payout.amountEur + payout.convertedEur;
    if (inMoney > 0) {
        const how = payout.method === 'BANK' ? 'по банков път' : 'в брой';
        lines.push(['Всичко в пари', `${eur(inMoney)}, ${how}`]);
    }
    lines.push(['Дата', paperDate(payout.paidAt)]);
    if (payout.note) lines.push(['Бележка', payout.note]);
    return lines;
}

export function generateRentReceiptPdf(input: {
    payout: RentPayout;
    ownerName: string;
    payer: RentPayer;
}): PDFKit.PDFDocument {
    const { payout, payer } = input;
    const title = `Разписка № ${payout.number}`;
    const margin = 36;
    const doc = createPdfDocument(
        {
            tenantName: payer.name,
            reportTitle: title,
            generatedAt: new Date().toISOString(),
            watermark: 'NONE',
            fontFamily: 'unicode',
        },
        { size: 'A5', layout: 'landscape', margins: { top: margin, bottom: margin, left: margin, right: margin } },
    );
    const width = doc.page.width - 2 * margin;
    const bottom = doc.page.height - margin;

    doc.font(UNICODE_FONT_BOLD).fontSize(15).fillColor(INK).text(title, margin, margin, { width, align: 'center' });
    let y = doc.y + 12;
    for (const [label, value] of rentReceiptLines(input)) {
        doc.font(UNICODE_FONT).fontSize(10);
        const height = doc.heightOfString(value, { width: width - LABEL_WIDTH });
        // A page is taller than anything but a very long list of парцели, which
        // flows on by itself; anything else moves whole.
        if (y + height > bottom && y > margin) {
            doc.addPage();
            y = margin;
        }
        doc.fillColor(MUTED).text(label, margin, y, { width: LABEL_WIDTH - 8 });
        doc.fillColor(INK).text(value, margin + LABEL_WIDTH, y, { width: width - LABEL_WIDTH });
        y = doc.y + 5;
    }

    // Предал / Получил, never apart from each other or cut by the page end.
    const signatureHeight = 44;
    if (y + signatureHeight > bottom) {
        doc.addPage();
        y = margin;
    }
    y = Math.max(y + 24, bottom - 24);
    const half = width / 2;
    doc.font(UNICODE_FONT).fontSize(10).fillColor(INK);
    ['Предал:', 'Получил:'].forEach((label, i) => {
        const x = margin + i * half;
        doc.text(label, x, y, { width: 60, lineBreak: false });
        doc.moveTo(x + 58, y + 12).lineTo(x + half - 16, y + 12).strokeColor(RULE).lineWidth(0.8).stroke();
    });
    return doc;
}
