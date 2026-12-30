/**
 * «Данни за анкетния формуляр» (#4110, part 5): what the farm has recorded, in
 * the columns of таблици 1 и 2 of приложение № 2 to Наредба № 3 от 1999 г., to be
 * copied onto the card. Not the card itself: общинската служба gives that one,
 * and its first pages are not in the text of the наредба this was made from.
 *
 * No lessor's name and no ЕГН are on the form, so neither is here.
 *
 * Returns the doc WITHOUT calling `.end()`: `collectPdfBuffer` finalises it.
 */
import { createPdfDocument, UNICODE_FONT, UNICODE_FONT_BOLD } from '@/lib/pdf/pdfKitFactory';
import { farmingYearLabel } from '@/lib/arenda/art70';
import type { FarmRegistration, RegistrationForm } from '../../usecases/farm-registration';
import { stampCampaignPageNumbers } from './campaign-diary';
import { INK, MUTED } from './rent-paper';

const MARGINS = { top: 40, bottom: 44, left: 40, right: 40 };
const PAD = 3;
const area = new Intl.NumberFormat('bg-BG', { minimumFractionDigits: 2, maximumFractionDigits: 4 });
const hectares = (v: number | null) => (v === null ? '' : area.format(v));

interface Table {
    shares: number[];
    head: string[];
    rows: string[][];
    total?: string[];
    /** Columns whose text starts at the left. */
    left: number[];
}

export function landTable({ properties }: RegistrationForm): Table {
    const known = properties.flatMap((p) => (p.areaHa === null ? [] : [p.areaHa]));
    return {
        shares: [0.07, 0.15, 0.19, 0.12, 0.09, 0.09, 0.075, 0.115, 0.1],
        head: ['№ по ред', 'Номер на имота', 'Начин на трайно ползване', 'Собствена', 'Под аренда', 'Под наем', 'Други', 'Обща площ (ха)', 'Поливна (ха)'],
        rows: properties.map((p, i) => [
            String(1001 + i), p.cadastralId, p.landUse ?? '', '',
            p.kinds.includes('ARENDA') ? 'Х' : '', p.kinds.includes('NAEM') ? 'Х' : '', '', hectares(p.areaHa), '',
        ]),
        total: ['1999', 'ОБЩО', '', '', '', '', '', hectares(known.reduce((a, b) => a + b, 0)), ''],
        left: [1, 2],
    };
}

export function cropTable({ crops }: RegistrationForm): Table {
    return {
        shares: [0.17, 0.35, 0.12, 0.12, 0.12, 0.12],
        head: ['Код', 'Видове култури', 'Засети: основни (ха)', 'Засети: втори и междинни (ха)', 'Намерения: основни (ха)', 'Намерения: втори и междинни (ха)'],
        rows: crops.map((c) => [c.codes.join(' или '), c.name, c.intended ? '' : hectares(c.areaHa), '', c.intended ? hectares(c.areaHa) : '', '']),
        left: [1],
    };
}

/** What to look at before copying. */
export function formNotes(form: RegistrationForm): string[] {
    const notes: string[] = [];
    const without = form.properties.filter((p) => p.kinds.length === 0).length;
    if (without > 0) notes.push(`Имоти без договор в Агрент за тази година: ${without}. Отбележете дали са собствени.`);
    if (form.properties.some((p) => p.areaHa === null)) notes.push('Имот без записана площ не влиза в общата сума.');
    if (form.properties.some((p) => p.landUse === null)) notes.push('Където начинът на трайно ползване липсва, вижте го в скицата или в КАИС.');
    // A field keeps last season's crop until somebody writes the new one.
    if (form.crops.length > 0) notes.push('Културите са тези, които са записани на парцелите. Проверете дали са за тази стопанска година.');
    if (form.crops.some((c) => c.codes.length > 1)) notes.push('Където са дадени няколко кода, изберете верния.');
    if (form.crops.some((c) => c.codes.length === 0)) notes.push('Култура без код не е намерена в списъка на формуляра. Изберете реда ѝ сами.');
    if (form.crops.some((c) => c.intended)) notes.push('До 31 март пролетните култури са в „Намерения“. Преместете тези, които вече са засети.');
    if (form.parcelsWithoutCrop > 0) notes.push(`Парцели без записана култура: ${form.parcelsWithoutCrop}. Не са в таблица 2.`);
    if (form.parcelsWithoutArea > 0) notes.push(`Парцели без записана площ: ${form.parcelsWithoutArea}. Не са в сумите.`);
    return notes;
}

export function generateFarmRegistrationPdf(data: FarmRegistration): PDFKit.PDFDocument {
    const { applicant, farmingYear, forms } = data;
    const doc = createPdfDocument(
        {
            tenantName: applicant.name ?? '',
            reportTitle: `Данни за анкетния формуляр, ${farmingYearLabel(farmingYear)}`,
            generatedAt: new Date().toISOString(),
            watermark: 'NONE',
            fontFamily: 'unicode',
        },
        { margins: MARGINS },
    );
    const x0 = MARGINS.left;
    const width = doc.page.width - MARGINS.left - MARGINS.right;
    const font = (bold: boolean, size: number, colour = INK) => doc.font(bold ? UNICODE_FONT_BOLD : UNICODE_FONT).fontSize(size).fillColor(colour);
    const bottom = () => doc.page.height - MARGINS.bottom;

    const draw = ({ shares, head, rows, total, left }: Table) => {
        const widths = shares.map((s) => s * width);
        let y = doc.y;
        const row = (cells: string[], bold: boolean) => {
            font(bold, 8);
            const height = Math.max(16, ...cells.map((c, i) => (c ? doc.heightOfString(c, { width: widths[i] - 2 * PAD }) + 2 * PAD : 0)));
            if (y + height > bottom()) {
                doc.addPage({ margins: MARGINS });
                y = MARGINS.top;
                if (!bold) row(head, true);
                font(bold, 8);
            }
            cells.reduce((x, c, i) => {
                doc.rect(x, y, widths[i], height).lineWidth(0.5).strokeColor(INK).stroke();
                if (c) doc.text(c, x + PAD, y + PAD, { width: widths[i] - 2 * PAD, align: left.includes(i) && !bold ? 'left' : 'center' });
                return x + widths[i];
            }, x0);
            y += height;
        };
        row(head, true);
        for (const r of rows) row(r, false);
        if (total) row(total, true);
        doc.x = x0;
        doc.y = y + 10;
    };
    const heading = (text: string) => {
        if (doc.y + 70 > bottom()) doc.addPage({ margins: MARGINS });
        font(true, 10).text(text, x0, doc.y + 6, { width });
        doc.y += 4;
    };

    const page = (form: RegistrationForm | null) => {
        font(true, 13).text('Данни за анкетния формуляр', x0, MARGINS.top, { width });
        font(false, 9).text(
            `Таблици 1 и 2 от приложение № 2 към Наредба № 3 от 1999 г., стопанска година ${farmingYearLabel(farmingYear)}. `
            + 'Извадени са от записаното в Агрент. Пренесете ги в анкетната карта, която дава общинската служба по земеделие, и ги проверете.',
            x0, doc.y + 4, { width },
        );
        const farm = [applicant.name, applicant.eik && `ЕИК ${applicant.eik}`].filter(Boolean).join(', ');
        if (farm) font(true, 9.5).text(farm, x0, doc.y + 8, { width });
        if (!form) return;
        const where = form.ekatte === null
            ? 'Парцели, за които не е записано землище'
            : `Землище ${form.settlement ?? '………………………………'}, ЕКАТТЕ ${form.ekatte}`;
        font(true, 9.5).text(where, x0, doc.y + 4, { width });
        if (form.properties.length > 0) {
            heading('Таблица 1. Използвана земеделска земя');
            draw(landTable(form));
        }
        if (form.crops.length > 0) {
            heading('Таблица 2. Растениевъдство');
            draw(cropTable(form));
        }
        for (const note of formNotes(form)) font(false, 8.5, MUTED).text(`• ${note}`, x0, doc.y + 2, { width });
        if (data.truncated) font(true, 8.5).text('Записаното е повече, отколкото се побира тук. Списъците не са пълни.', x0, doc.y + 4, { width });
    };

    if (forms.length === 0) {
        page(null);
        font(false, 10).text('В Агрент още няма записани имоти и парцели.', x0, doc.y + 16, { width });
    }
    forms.forEach((form, i) => {
        if (i > 0) doc.addPage({ margins: MARGINS });
        page(form);
    });
    stampCampaignPageNumbers(doc);
    return doc;
}
