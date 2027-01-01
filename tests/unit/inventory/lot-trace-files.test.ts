/**
 * The lot trace as a PDF and as a CSV, read back. Break it guards against: a
 * page or a row taken out of an incomplete trace that no longer says so.
 */
import { lotTraceRows } from '@/app-layer/reports/lot-trace/csv';
import { buildLotTraceReport, traceTexts, type LotTraceReport } from '@/app-layer/reports/lot-trace/report';
import { collectPdfBuffer } from '@/app-layer/reports/pdf/collect-buffer';
import { cellPieces, renderLotTracePdf, TRACE_PDF_ENTRIES, TRACE_PDF_LOTS } from '@/app-layer/reports/pdf/lot-trace';
import type { TraceLotResult } from '@/lib/inventory/trace-contract';
import { writeCsv } from '@/lib/reports/csv';
import { COMPLETE, cutBy, traceFixture } from '../../helpers/lot-trace-fixture';
import { flat, pdfPageTexts } from '../../helpers/pdf-text';

jest.setTimeout(60_000);

async function report(trace: TraceLotResult, limits = {}, locale: 'bg' | 'en' = 'bg') {
    return buildLotTraceReport(trace, { locale, say: await traceTexts(locale), farmName: 'ЗП Пример', madeAt: new Date('2026-12-31T10:00:00Z'), ...limits });
}
const pdf = async (trace: TraceLotResult, locale: 'bg' | 'en' = 'bg') =>
    pdfPageTexts(await collectPdfBuffer(renderLotTracePdf(await report(trace, { maxLots: TRACE_PDF_LOTS, maxEntries: TRACE_PDF_ENTRIES }, locale))));

const lotTraceCsv = (made: LotTraceReport) => writeCsv(lotTraceRows(made), made.locale);

/** A quoted cell may hold the separator, quotes and line breaks. */
function parse(csv: string, separator = ';'): string[][] {
    const rows: string[][] = [[]];
    for (const [, sep, quoted, plain] of csv.replace(/^\uFEFF/, '').matchAll(new RegExp(`(^|${separator}|\\r\\n)(?:"((?:[^"]|"")*)"|([^"${separator}\\r\\n]*))`, 'g'))) {
        if (sep === '\r\n') rows.push([]);
        rows.at(-1)!.push(quoted !== undefined ? quoted.replace(/""/g, '"') : plain);
    }
    return rows;
}
const csv = async (trace: TraceLotResult, locale: 'bg' | 'en' = 'bg') => parse(lotTraceCsv(await report(trace, {}, locale)), locale === 'bg' ? ';' : ',');

const lots = (n: number, over: (i: number) => object = () => ({})) =>
    Array.from({ length: n }, (_, i) => traceFixture.blend({ id: `d${i}`, lotCode: `ПАРТИДА-${i}`, ...over(i) }));
const CUT = traceFixture({ completeness: { upstream: COMPLETE, downstream: cutBy('WIDTH') }, descendants: lots(150) });
const CUT_LINE = 'НЕПЪЛНО ПРОСЛЕДЯВАНЕ. Не е прочетено докрай: партидите, произведени от нея. Предупреждения в началото: 1.';

describe('the PDF', () => {
    it('says at the foot of every page of a long cut trace that it is incomplete, and loses no lot', async () => {
        const pages = await pdf(CUT);
        expect(pages.length).toBeGreaterThan(5);
        for (const [i, text] of pages.entries()) {
            expect(flat(text)).toContain(flat(CUT_LINE));
            expect(flat(text)).toContain(flat(`РЕКОЛТА-26 · стр. ${i + 1} от ${pages.length}`));
        }
        const all = pages.join('\n').split('\n');
        for (let i = 0; i < 150; i++) expect(all).toContain(`ПАРТИДА-${i}`);
        // Break: a row that ran over the foot of its page opened a page for each cell.
        expect(pages.filter((text) => !flat(text).includes('ПАРТИДА-'))).toHaveLength(1);
    });

    it('puts every warning on the first page, and the entries it had no room for at the end', async () => {
        const uses = Array.from({ length: 40 }, (_, i) => ({ lotId: 'root', field: { id: `u${i}`, name: `Горна нива ${i}` }, lastUsedAt: '2026-04-11T09:00:00.000Z', harvestedSince: true }));
        const pages = await pdf(traceFixture({
            completeness: { upstream: cutBy('DEPTH', 'WIDTH', 'DERIVATION', 'MISSING_LOT'), downstream: cutBy('DEPTH', 'WIDTH') },
            fieldsTruncated: true, unharvestedUses: uses, unharvestedUsesTruncated: true,
            ancestors: Array.from({ length: 30 }, (_, i) => traceFixture.seed({ id: `h${i}`, lotCode: `СТАРА-${i}`, harvestFieldRecorded: false, fields: [{ id: 'x', name: 'Поле', usedWithoutJournalEntry: true }] })),
            earlyHarvests: Array.from({ length: 9 }, (_, i) => ({ lotId: `h${i}`, parcel: 'Долна нива', harvestedOn: '2026-07-01', from: '2026-07-20', periodUnknown: false, because: [] })), earlyHarvestsTruncated: true,
        }));
        const first = flat(pages[0]);
        for (const text of [
            'Нагоре по веригата: прекъснато', 'Надолу по веригата: прекъснато', 'Записана връзка води към партида', 'Реколта без записано поле: СТАРА-0, СТАРА-1, СТАРА-2.',
            'Списъкът с полета е непълен', 'Реколта в партидата, прибрана преди края', 'Изброените тук реколти може да не обхващат', 'Горна нива 2,',
            'Още 37 са изброени в края на този файл.', 'Използвани, докато дневникът е бил изключен',
        ]) expect(first).toContain(flat(text));
        expect(first).not.toContain(flat('Горна нива 3,'));
        const rest = flat(pages.slice(1).join(''));
        expect(rest).toContain(flat('Списъците изцяло'));
        expect(rest).toContain(flat('Горна нива 39,'));
        expect(rest).toContain(flat('СТАРА-28, СТАРА-29.'));
    });

    it('writes a share that is not known, and «at least» under a cut', async () => {
        const text = (await pdf({ ...CUT, descendants: lots(2, (i) => ({ amount: { share: i === 0 ? null : 0.25, overHarvest: false, atLeast: true } })) })).join('\n');
        expect(text).toContain('не е известно');
        expect(text).toMatch(/поне\s25%/);
    });

    it('is incomplete when the file leaves lots out, though every link was followed', async () => {
        const pages = await pdf(traceFixture({ descendants: lots(TRACE_PDF_LOTS + 1) }));
        expect(flat(pages[0])).toContain(flat(`Този файл изброява ${TRACE_PDF_LOTS + 2} от ${TRACE_PDF_LOTS + 3} прочетени партиди. CSV файлът изброява всички прочетени.`));
        for (const text of pages) expect(flat(text)).toContain(flat('НЕПЪЛНО ПРОСЛЕДЯВАНЕ. Не е прочетено докрай: партидите в този файл.'));
    });

    it('carries a long list of fields over into rows of its own, and drops none', async () => {
        const fields = Array.from({ length: 300 }, (_, i) => ({ id: `f${i}`, name: `Нива-${i}` }));
        const text = (await pdf(traceFixture({ descendants: lots(1, () => ({ fields })) }))).join('\n');
        expect(flat(text)).toContain(flat('ПАРТИДА-0 (продължение)'));
        for (const { name } of fields) expect(flat(text)).toContain(name);
        expect(cellPieces(['a'.repeat(800), 'b'], ', ').join('').replace(/[, ]/g, '')).toBe('a'.repeat(800) + 'b');
    });

    it('does not call a followed trace incomplete, nor a list that was not stated empty', async () => {
        const [page, ...more] = await pdf(traceFixture(), 'en');
        expect(more).toEqual([]);
        expect(page).toContain('All recorded links were followed, both ways.');
        expect(page).not.toMatch(/incomplete/i);
        expect(flat(page)).toContain(flat('No documents are linked to the lots listed.'));
        const silent = { ...traceFixture({ descendants: [] }), completeness: undefined };
        const text = flat((await pdf(silent, 'en')).join(''));
        expect(text).toContain(flat('NOT KNOWN IF THE TRACE IS WHOLE.'));
        expect(text).toContain(flat('No lot is listed. This does not mean that there is none.'));
    });
});

describe('the CSV', () => {
    it('says on every row how much was read, and holds every lot', async () => {
        const [header, ...rows] = await csv(CUT);
        expect(header[0]).toBe('Каква част е прочетена');
        expect(rows.length).toBeGreaterThan(150);
        for (const row of rows) {
            expect(row).toHaveLength(header.length);
            expect(row[0]).toBe(CUT_LINE);
        }
        expect(rows[0][1]).toBe('Предупреждение');
        expect(rows.filter((r) => r[2].startsWith('ПАРТИДА-'))).toHaveLength(150);
    });

    it('writes shares in words and quantities as numbers', async () => {
        const [header, ...rows] = await csv(traceFixture({
            completeness: { upstream: COMPLETE, downstream: cutBy('DEPTH') },
            descendants: lots(2, (i) => ({ amount: { share: i === 0 ? null : 0.255, overHarvest: false, atLeast: true } })),
        }), 'en');
        const lot = (code: string) => Object.fromEntries(rows.find((r) => r[2] === code)!.map((v, i) => [header[i], v]));
        expect(lot('ПАРТИДА-0')).toMatchObject({ 'Share with the traced lot': 'not known', 'On hand': '100', Unit: 'т' });
        expect(lot('ПАРТИДА-1')).toMatchObject({ 'Share with the traced lot': 'at least 25.5%', 'How it got here': 'РЕКОЛТА-26 ↓ lot record not found (Blend)' });
        expect(lot('РЕКОЛТА-26')).toMatchObject({ Row: 'This lot', 'On hand': '40.5', Fields: 'Долна нива' });
    });

    it('disarms a formula in every column a person can type into', async () => {
        const evil = '=HYPERLINK("https://evil.example","x")';
        const raw = lotTraceCsv(await report(traceFixture({
            descendants: lots(1, () => ({ lotCode: evil, item: { id: 'i', name: '+1+1', category: 'SEED' }, unitSymbol: '@SUM(1)', fields: [{ id: 'f', name: '-2+3' }], quantityOnHand: -5 })),
        })));
        const cells = parse(raw).flat();
        expect(cells).toEqual(expect.arrayContaining([`'${evil}`, '="+1+1"', "'@SUM(1)", '="-2+3"', '-5']));
        // `="+1+1"` answers the text +1+1. Nothing but digits and signs can be in one.
        expect(cells.filter((c) => (/^[=+@]/.test(c) && !/^="[\d+-]+"$/.test(c)) || /^-(?!\d+$)/.test(c))).toEqual([]);
    });
});

describe('linked documents, in both files', () => {
    const { file } = traceFixture;
    const documents = [file('root', '=Договор Иванов.pdf'), file('root', 'Анализ; втори.pdf'), file('blend', null, '2026-12-01T00:00:00Z')];
    const both = async (over: Partial<TraceLotResult>, limits = {}) => {
        const made = await report(traceFixture(over), limits);
        return [flat(lotTraceCsv(made)), flat((await pdfPageTexts(await collectPdfBuffer(renderLotTracePdf(made)))).join(''))];
    };

    it('are counted, and no name is in the file, unless the person asked for names', async () => {
        for (const text of await both({ documents })) {
            expect(text).toContain(flat('РЕКОЛТА-26 — документи: 2'));
            expect(text).not.toContain('Иванов');
            expect(text).toContain(flat('Изтрити файлове, свързани с партидите: 1.'));
            expect(text).toContain(flat('СМЕС-7 — изтрити файлове: 1'));
        }
        for (const text of await both({ documents }, { documentNames: true })) {
            expect(text).toContain(flat('РЕКОЛТА-26: =Договор Иванов.pdf; Анализ; втори.pdf'));
            expect(text).toContain(flat('СМЕС-7 — изтрити файлове: 1'));
        }
    });

    it('a cut list makes the file incomplete, and one nobody may see is said to be so', async () => {
        for (const text of await both({ documents, documentsTruncated: true })) {
            expect(text).toContain(flat('НЕПЪЛНО ПРОСЛЕДЯВАНЕ. Не е прочетено докрай: документите.'));
            expect(text).toContain(flat('РЕКОЛТА-26 — документи: поне 2'));
            expect(text).toContain(flat('Изтрити файлове, свързани с партидите: поне 1.'));
        }
        // Asked for or not, there is nothing to name.
        for (const text of await both({ documents: undefined, documentsWithheld: true }, { documentNames: true })) {
            expect(text).toContain(flat('Документите не са проверени: този, който отвори проследяването, няма достъп до тях.'));
            expect(text).not.toContain(flat('не са свързани документи'));
        }
    });
});
