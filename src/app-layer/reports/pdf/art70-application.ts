/**
 * «Заявление по чл. 70, ал. 1 от ППЗСПЗЗ» for one землище (#3636), worded and
 * laid out as the form approved with Заповед № РД 46-241/18.09.2024 г.: a
 * portrait sheet about the applicant, then Приложение 1 («желая») and/or 2
 * («не желая»), landscape. Source: docs/implementation-notes/2026-12-28-art70.md
 *
 * Nothing is guessed: what is not known is the form's own dotted line. That
 * always holds for ЕГН/ЛНЧ (owner's ruling: none anywhere). The lessors' names
 * are not on the form, so they are not on this paper.
 *
 * Returns the doc WITHOUT calling `.end()`: `collectPdfBuffer` finalises it.
 */
import { createPdfDocument, UNICODE_FONT, UNICODE_FONT_BOLD } from '@/lib/pdf/pdfKitFactory';
import { wholeYears, farmingYearLabel, type Art70Contract, type Art70Property } from '@/lib/arenda/art70';
import type { Art70Document } from '../../usecases/art70';
import { stampCampaignPageNumbers } from './campaign-diary';
import { decares, paperDate } from './rent-paper';

const BLACK = '#000000';
const PORTRAIT = { top: 40, bottom: 40, left: 50, right: 50 };
const LANDSCAPE = { top: 30, bottom: 36, left: 36, right: 36 };
const PAD = 3;

/** Columns 1 to 8 of the form's table. */
const SHARES = [0.05, 0.15, 0.09, 0.12, 0.23, 0.16, 0.11, 0.09];
const HEADERS = [
    '№ по ред',
    'Имот №\n(по КВС или КК)',
    'Площ\n(декари)',
    'Начин на трайно ползване към момента',
    'договор за наем\nдоговор за аренда\nдоговор за съвместна обработка по чл. 31, ал. 4, т. 3 от Закона за кооперациите',
    '№/дата\nна\nвписване',
    'влиза в сила\n(дата)',
    'срок\n(години)',
];

/** The contract's own number stays with the contract: column 6 asks for another one. */
function basis(contract: Art70Contract): string {
    const kind = contract.kind === 'ARENDA' ? 'договор за аренда' : 'договор за наем';
    return `${kind} № ${contract.number ?? '………………'}`;
}

/** Column 6: № and date of вписване in the property register. */
const entry = ({ entryNumber, entryDate }: Art70Contract): string =>
    [entryNumber && `№ ${entryNumber.replace(/^№\s*/, '')}`, entryDate && paperDate(entryDate)].filter(Boolean).join('\n');

/** Whole years as the column asks; otherwise the last day, which is what is known. */
function term({ startsOn, endsOn }: Art70Contract): string {
    if (!startsOn || !endsOn) return '';
    const years = wholeYears(startsOn, endsOn);
    return years == null ? `до ${paperDate(endsOn)}` : String(years);
}

/** The table's rows. A second contract for an имот is under it, on a row with no number or area. */
export function art70Rows(properties: Art70Property[]): string[][] {
    return properties.flatMap((p, i) =>
        p.contracts.map((c, n) => [
            n === 0 ? String(i + 1) : '',
            n === 0 ? p.cadastralId : '',
            n === 0 && p.areaDca != null && p.areaDca > 0 ? decares(p.areaDca) : '',
            n === 0 ? p.landUse ?? '' : '',
            basis(c),
            entry(c),
            c.startsOn ? paperDate(c.startsOn) : '',
            term(c),
        ]),
    );
}

export function generateArt70Pdf(document: Art70Document): PDFKit.PDFDocument {
    const { applicant, farmingYear, settlement } = document;
    const doc = createPdfDocument(
        {
            tenantName: applicant.name ?? '',
            reportTitle: `Заявление по чл. 70, ал. 1 от ППЗСПЗЗ, ${farmingYearLabel(farmingYear)}`,
            generatedAt: new Date().toISOString(),
            watermark: 'NONE',
            fontFamily: 'unicode',
        },
        { margins: PORTRAIT },
    );
    applicantPage(doc, document);
    const place = settlement.name;
    if (document.wish.length > 0) annex(doc, { number: 1, verb: 'ЖЕЛАЯ', place, farmingYear, properties: document.wish });
    if (document.notWish.length > 0) annex(doc, { number: 2, verb: 'НЕ ЖЕЛАЯ', place, farmingYear, properties: document.notWish });
    stampCampaignPageNumbers(doc);
    return doc;
}

type Field = { label: string; value?: string | null; share: number };

function applicantPage(doc: PDFKit.PDFDocument, { applicant, farmingYear }: Art70Document): void {
    const left = PORTRAIT.left;
    const width = doc.page.width - PORTRAIT.left - PORTRAIT.right;
    const font = (bold: boolean, size: number) => doc.font(bold ? UNICODE_FONT_BOLD : UNICODE_FONT).fontSize(size).fillColor(BLACK);

    /** One line of the form: each label, then its value over a dotted rule. */
    const line = (y: number, fields: Field[], x0 = left, lineWidth = width, bold = false): number => {
        let height = 14;
        let x = x0;
        for (const f of fields) {
            const w = f.share * lineWidth;
            font(bold, 9.5);
            const labelWidth = doc.widthOfString(`${f.label} `);
            doc.text(f.label, x, y, { lineBreak: false });
            const at = x + labelWidth;
            const room = w - labelWidth - 6;
            if (f.value) {
                font(false, 9.5);
                const tall = doc.heightOfString(f.value, { width: room });
                doc.text(f.value, at, y, { width: room });
                height = Math.max(height, tall);
            }
            rule(doc, at, y + (f.value ? doc.heightOfString(f.value, { width: room }) + 1.5 : 12), room);
            x += w;
        }
        return y + height + 12;
    };
    const hint = (y: number, text: string) => {
        font(false, 7.5).text(text, left + 60, y - 8, { width: width - 60, lineBreak: false });
        return y + 6;
    };

    font(true, 7.5).text('ОБРАЗЕЦ', left, PORTRAIT.top, { width, align: 'right' });
    font(true, 8.5).text('Утвърден със Заповед № РД 46-241/18.09.2024 г.', left, doc.y, { width, align: 'right' });
    font(false, 9.5).text('Входящ № ………/…………г.', left, doc.y + 18);

    const to = left + width * 0.5;
    font(true, 10).text('ДО', to, doc.y + 26);
    doc.text('ОБЩИНСКА СЛУЖБА ПО ЗЕМЕДЕЛИЕ', to, doc.y + 8, { width: width * 0.5 });
    let y = line(doc.y + 10, [{ label: 'ГР.', share: 1 }], to, width * 0.5, true);
    y = line(y, [{ label: 'ОБЛАСТ', share: 1 }], to, width * 0.5, true);

    font(true, 12).text('З А Я В Л Е Н И Е', left, y + 40, { width, align: 'center' });
    font(false, 10).text(
        `по чл. 70, ал. 1 от ППЗСПЗЗ за стопанската ${farmingYearLabel(farmingYear)} година`,
        left, doc.y + 8, { width, align: 'center' },
    );

    // A company goes on its own line; the first is then for whoever signs for it.
    const company = applicant.eik != null;
    y = line(doc.y + 34, [
        { label: 'от', value: company ? null : applicant.name, share: 0.62 },
        { label: 'ЕГН/ЛНЧ/ЕИК', share: 0.38 },
    ]);
    y = hint(y, '(трите имена на ползвателя)');
    y = line(y, [
        { label: '', value: company ? applicant.name : null, share: 0.62 },
        { label: 'ЕИК', value: applicant.eik, share: 0.38 },
    ]);
    y = hint(y, '(за ЕТ, юридически лица)');
    y = line(y, [
        { label: 'адрес: гр.(с.)', value: applicant.settlement, share: 0.4 },
        { label: 'община', value: applicant.municipality, share: 0.3 },
        { label: 'област', value: applicant.oblast, share: 0.3 },
    ]);
    y = line(y, [{ label: 'ул./ж.к.', value: applicant.street, share: 1 }]);
    y = line(y, [{ label: 'телефон', share: 0.45 }, { label: 'e-mail', share: 0.55 }]);
    y = line(y, [{ label: 'чрез', share: 0.62 }, { label: 'ЕГН/ЛНЧ/ЕИК', share: 0.38 }]);
    y = hint(y, '(трите имена на пълномощник)');
    y = line(y, [{ label: 'адрес: гр. (с.)', share: 0.4 }, { label: 'община', share: 0.3 }, { label: 'област', share: 0.3 }]);
    y = line(y, [{ label: 'ул./ж.к.', share: 1 }]);
    y = line(y, [{ label: 'пълномощно №', share: 0.36 }, { label: ', заверено на', share: 0.32 }, { label: 'от', share: 0.32 }]);
    y = hint(y, '(попълва се само в случай на упълномощаване)');

    font(true, 8.5).text('Забележка. ', left, y + 24, { width, continued: true });
    doc.font(UNICODE_FONT).text(
        'Общинската служба по земеделие поставя входящ номер и дата при представянето на заявлението и на всяка страница от Приложението, което е неразделна част от заявлението.',
    );
}

/** The dotted line of a paper form. */
function rule(doc: PDFKit.PDFDocument, x: number, y: number, width: number): void {
    doc.moveTo(x, y).lineTo(x + width, y).dash(1, { space: 2 }).lineWidth(0.6).strokeColor(BLACK).stroke().undash();
}

function annex(
    doc: PDFKit.PDFDocument,
    { number, verb, place, farmingYear, properties }: {
        number: 1 | 2; verb: string; place: string | null; farmingYear: number; properties: Art70Property[];
    },
): void {
    const x0 = LANDSCAPE.left;
    let y = 0;
    let width = 0;
    let widths: number[] = [];
    const font = (bold: boolean, size: number) => doc.font(bold ? UNICODE_FONT_BOLD : UNICODE_FONT).fontSize(size).fillColor(BLACK);
    const cell = (text: string, x: number, w: number, h: number, bold: boolean, size: number, align: 'left' | 'center' = 'center') => {
        doc.rect(x, y, w, h).lineWidth(0.6).strokeColor(BLACK).stroke();
        if (text) font(bold, size).text(text, x + PAD, y + PAD, { width: w - 2 * PAD, align });
    };

    const page = () => {
        doc.addPage({ size: 'A4', layout: 'landscape', margins: LANDSCAPE });
        width = doc.page.width - LANDSCAPE.left - LANDSCAPE.right;
        widths = SHARES.map((s) => s * width);
        // The office stamps its number and date on EVERY page of a приложение.
        font(false, 9.5).text('Входящ № ………/…………г.', x0, LANDSCAPE.top, { lineBreak: false });
        font(true, 10).text(`ПРИЛОЖЕНИЕ ${number}`, x0, LANDSCAPE.top, { width, align: 'right' });
        y = LANDSCAPE.top + 24;
    };
    const tableHead = () => {
        const x5 = x0 + widths.slice(0, 4).reduce((a, b) => a + b, 0);
        const group = 16;
        const low = 58;
        widths.slice(0, 4).reduce((x, w, i) => (cell(HEADERS[i], x, w, group + low, true, 7.5), x + w), x0);
        cell(`Правно основание за ползване на имота през стопанската ${farmingYearLabel(farmingYear)} година`,
            x5, x0 + width - x5, group, true, 7.5);
        y += group;
        widths.slice(4).reduce((x, w, i) => (cell(HEADERS[i + 4], x, w, low, true, 7.5), x + w), x5);
        y += low;
        widths.reduce((x, w, i) => (cell(String(i + 1), x, w, 14, true, 7.5), x + w), x0);
        y += 14;
    };
    const bottom = () => doc.page.height - LANDSCAPE.bottom;

    page();
    font(true, 10.5).text('ЗАЯВЯВАМ,', x0, y, { width, align: 'center' });
    font(false, 9.5);
    // Known, the settlement carries its own «гр.» or «с.».
    const where = place ? (/^(гр|с)\./i.test(place) ? place : `гр./с. ${place}`) : 'гр./с. ………………………………';
    const before = 'че ';
    const after = ` да участвам в масиви за ползване по чл. 37в от ЗСПЗЗ в землището на ${where}, община ……………………………`;
    const plain = doc.widthOfString(before) + doc.widthOfString(after);
    font(true, 9.5);
    const start = x0 + Math.max(0, (width - plain - doc.widthOfString(verb)) / 2);
    font(false, 9.5).text(before, start, y + 22, { continued: true, width: x0 + width - start });
    doc.font(UNICODE_FONT_BOLD).text(verb, { continued: true });
    doc.font(UNICODE_FONT).text(after);
    doc.text('с описаните имоти:', x0, doc.y + 2, { width, align: 'center' });
    y = doc.y + 8;
    tableHead();

    for (const cells of art70Rows(properties)) {
        font(false, 8.5);
        const height = Math.max(22, ...cells.map((c, i) => (c ? doc.heightOfString(c, { width: widths[i] - 2 * PAD }) + 2 * PAD : 0)));
        if (y + height > bottom()) {
            page();
            tableHead();
        }
        cells.reduce((x, c, i) => (cell(c, x, widths[i], height, false, 8.5, i === 4 ? 'left' : 'center'), x + widths[i]), x0);
        y += height;
    }

    // What is signed for stays with the signature.
    if (y + 74 > bottom()) page();
    font(false, 9.5).text('Известно ми е, че за неверни данни нося отговорност по чл. 313 от Наказателния кодекс.', x0 + 40, y + 12, { width: width - 40 });
    const sign = doc.y + 16;
    doc.text('дата ……… /……… г.', x0, sign, { lineBreak: false });
    doc.text('гр./с. ………………………..', x0, sign + 16, { lineBreak: false });
    const at = x0 + width * 0.66;
    font(true, 9.5).text('ЗАЯВИТЕЛ', at, sign, { continued: true, width: width * 0.34 });
    doc.font(UNICODE_FONT).text(': ………………………');
    font(false, 7).text('(подпис)', at + 90, sign + 14, { lineBreak: false });
}
