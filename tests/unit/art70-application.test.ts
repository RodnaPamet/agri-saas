/**
 * «Заявление по чл. 70, ал. 1 от ППЗСПЗЗ» (#3636): the farming year, what is
 * named as missing, and the paper against the form approved with Заповед
 * № РД 46-241/18.09.2024. Synthetic names and numbers only.
 */
import PDFDocument from 'pdfkit';
import {
    art70Gaps, contractNumber, distinctContracts, upcomingFarmingYear, wholeYears,
    type Art70Contract, type Art70Property,
} from '@/lib/arenda/art70';
import { art70Rows, generateArt70Pdf } from '@/app-layer/reports/pdf/art70-application';
import { collectPdfBuffer } from '@/app-layer/reports/pdf/collect-buffer';
import type { Art70Document } from '@/app-layer/usecases/art70';

const contract = (over: Partial<Art70Contract> = {}): Art70Contract => ({
    leaseId: 'l1', lessorName: 'Синт Наемодател', kind: 'ARENDA', number: '12/2024', startsOn: '2024-10-01', endsOn: '2034-09-30',
    registered: true, entryNumber: '55, том 1', entryDate: '2024-10-08', ...over,
});
const property = (over: Partial<Art70Property> = {}): Art70Property => ({
    propertyId: 'p1', cadastralId: '99871.1.1', areaDca: 12.5, landUse: 'Нива', contracts: [contract()], gaps: [], ...over,
});
const reasons = (p: Art70Property) => art70Gaps(p, 2027).map((g) => g.reason);

describe('the farming year', () => {
    it.each([
        ['2027-07-31', 2027],
        ['2027-09-30', 2027],
        ['2027-10-01', 2028],
        ['2026-12-28', 2027],
    ])('on %s an application is for the year that begins in %i', (today, year) => {
        expect(upcomingFarmingYear(today)).toBe(year);
    });
});

describe('a contract', () => {
    it.each([
        ['2024-10-01', '2034-09-30', 10],
        ['2024-10-01', '2034-10-01', 10],
        ['2026-10-01', '2027-09-30', 1],
        ['2025-10-01', '2028-03-15', null],
        ['2025-10-01', '2025-12-31', null],
        ['2024-02-29', '2025-02-28', 1],
    ])('from %s to %s runs %p whole years', (from, to, years) => {
        expect(wholeYears(from, to)).toBe(years);
    });

    it('has the number written with or without its word', () => {
        expect(contractNumber('Договор №123/2024')).toBe('123/2024');
        expect(contractNumber(' № 7 ')).toBe('7');
        expect(contractNumber('А-15')).toBe('А-15');
        expect(contractNumber('Договор № ')).toBeNull();
        expect(contractNumber(null)).toBeNull();
    });
});

describe('an имот on several contracts', () => {
    it('has one contract once, and two that only look alike twice', () => {
        const other = [{ lessorName: 'Синт Друг' }, { number: '13' }, { kind: 'NAEM' as const }, { endsOn: '2030-09-30' }];
        expect(distinctContracts([contract(), contract({ leaseId: 'l2' })])).toEqual([contract()]);
        for (const o of other) expect(distinctContracts([contract(), contract({ leaseId: 'l2', ...o })])).toHaveLength(2);
        // Without a number nothing says they are one.
        expect(distinctContracts([contract({ number: null }), contract({ leaseId: 'l2', number: null })])).toHaveLength(2);
    });
});

describe('what is named before the download', () => {
    it('is nothing for a parcel the register knows in full', () => {
        expect(reasons(property())).toEqual([]);
    });

    it('is each thing the form would leave empty', () => {
        expect(reasons(property({ areaDca: null, landUse: null, contracts: [contract({ number: null, startsOn: null, endsOn: null, registered: false, entryNumber: null })] })))
            .toEqual(['NO_AREA', 'NO_LAND_USE', 'NOT_REGISTERED', 'NO_CONTRACT_NUMBER', 'NO_ENTRY', 'NO_START', 'NO_END']);
    });

    it('is a pasture or meadow, which cannot take part', () => {
        for (const landUse of ['Пасище', 'Ливада', 'Изоставена ливада']) expect(reasons(property({ landUse }))).toEqual(['PASTURE']);
        for (const landUse of ['Нива', 'Лозе', 'Друг вид земеделска земя']) expect(reasons(property({ landUse }))).toEqual([]);
    });

    it('asks for the entry number only of a contract that has to be entered', () => {
        const without = (over: Partial<Art70Contract>) => reasons(property({ contracts: [contract({ entryNumber: null, startsOn: '2027-10-01', ...over })] }));
        // Наем of up to one year, to either way of writing its last day, is not entered.
        expect(without({ kind: 'NAEM', endsOn: '2028-09-30' })).toEqual([]);
        expect(without({ kind: 'NAEM', endsOn: '2028-10-01' })).toEqual([]);
        expect(without({ kind: 'NAEM', endsOn: '2028-10-02' })).toEqual(['NO_ENTRY']);
        expect(without({ kind: 'ARENDA', endsOn: '2028-09-30' })).toEqual(['NO_ENTRY']);
    });

    it('takes what was said on either copy of one contract', () => {
        const [one, ...rest] = distinctContracts([
            contract({ registered: false, entryNumber: null, entryDate: null }),
            contract({ leaseId: 'l2' }),
        ]);
        expect(rest).toEqual([]);
        expect(one).toMatchObject({ leaseId: 'l1', registered: true, entryNumber: '55, том 1', entryDate: '2024-10-08' });
        expect(distinctContracts([contract({ number: null }), contract({ leaseId: 'l2', number: null })])).toHaveLength(2);
    });

    it('is a contract that starts late or ends early, and a parcel on two of them', () => {
        expect(reasons(property({ contracts: [contract({ startsOn: '2027-10-02' })] }))).toEqual(['PART_OF_YEAR']);
        expect(reasons(property({ contracts: [contract({ endsOn: '2028-09-29' })] }))).toEqual(['PART_OF_YEAR']);
        expect(reasons(property({ contracts: [contract({ startsOn: '2027-10-01', endsOn: '2028-09-30' })] }))).toEqual([]);
        expect(reasons(property({ contracts: [contract(), contract({ leaseId: 'l2' })] }))).toEqual(['SEVERAL_CONTRACTS']);
    });
});

describe('the paper', () => {
    const document = (over: Partial<Art70Document> = {}): Art70Document => ({
        farmingYear: 2027,
        applicant: {
            name: 'Синт Стопанство ЕООД', eik: '111111113', street: 'ул. Синтетична 1', settlement: 'с. Синтово',
            municipality: 'Синт', oblast: 'Синтска', egnWithheld: false,
        },
        settlement: { ekatte: '99871', name: 'с. Синтово' },
        wish: [property()],
        notWish: [],
        ...over,
    });
    /** Every string drawn, in order, and the page count. */
    async function drawn(d: Art70Document): Promise<{ texts: string[]; pages: number }> {
        const spy = jest.spyOn(PDFDocument.prototype as unknown as { text: (s: string) => unknown }, 'text');
        try {
            const pdf = (await collectPdfBuffer(generateArt70Pdf(d))).toString('latin1');
            expect(pdf.startsWith('%PDF')).toBe(true);
            return { texts: spy.mock.calls.map((c) => String(c[0])), pages: (pdf.match(/\/Type \/Page\b(?!s)/g) ?? []).length };
        } finally {
            spy.mockRestore();
        }
    }

    it('fills all eight columns', () => {
        expect(art70Rows([property()])).toEqual([
            ['1', '99871.1.1', '12,500', 'Нива', 'договор за аренда № 12/2024', '№ 55, том 1\n08.10.2024 г.', '01.10.2024 г.', '10'],
        ]);
    });

    it('leaves an unknown value empty, and never turns a part of a year into years', () => {
        expect(art70Rows([property({ areaDca: null, landUse: null, contracts: [contract({ kind: 'NAEM', number: null, startsOn: null, entryNumber: null, entryDate: null })] })])[0])
            .toEqual(['1', '99871.1.1', '', '', 'договор за наем № ………………', '', '', '']);
        expect(art70Rows([property({ contracts: [contract({ startsOn: '2025-10-01', endsOn: '2028-03-15' })] })])[0][7])
            .toBe('до 15.03.2028 г.');
    });

    it('lists a second contract under the parcel, without counting its area twice', () => {
        const rows = art70Rows([property({ contracts: [contract(), contract({ leaseId: 'l2', number: '31' })] }), property({ cadastralId: '99871.1.2' })]);
        expect(rows.map((r) => r.slice(0, 3))).toEqual([['1', '99871.1.1', '12,500'], ['', '', ''], ['2', '99871.1.2', '12,500']]);
        expect(rows[1][4]).toBe('договор за аренда № 31');
    });

    it('is the approved form: its order, its year, its wording, and no lessor', async () => {
        const { texts, pages } = await drawn(document());
        const all = texts.join('\n');
        expect(all).toContain('Утвърден със Заповед № РД 46-241/18.09.2024 г.');
        expect(all).toContain('по чл. 70, ал. 1 от ППЗСПЗЗ за стопанската 2027/2028 година');
        expect(all).toContain('Правно основание за ползване на имота през стопанската 2027/2028 година');
        expect(all).toContain('в землището на с. Синтово, община');
        expect(all).toContain('Известно ми е, че за неверни данни нося отговорност по чл. 313 от Наказателния кодекс.');
        expect(all).not.toContain('Синт Наемодател');
        expect(pages).toBe(2);
    });

    it('puts a company on its own line and leaves the signing person\'s ЕГН and name empty', async () => {
        const { texts } = await drawn(document());
        const at = texts.indexOf('от');
        // «от» and «ЕГН/ЛНЧ/ЕИК» have nothing drawn between or after them.
        expect(texts.slice(at, at + 3)).toEqual(['от', 'ЕГН/ЛНЧ/ЕИК', '(трите имена на ползвателя)']);
        expect(texts.slice(at + 3, at + 7)).toEqual(['', 'Синт Стопанство ЕООД', 'ЕИК', '111111113']);
    });

    it('puts a farm with no ЕИК on the person\'s line, with no number beside it', async () => {
        const { texts } = await drawn(document({ applicant: { ...document().applicant, name: 'Синт Земеделец', eik: null } }));
        const at = texts.indexOf('от');
        expect(texts.slice(at, at + 4)).toEqual(['от', 'Синт Земеделец', 'ЕГН/ЛНЧ/ЕИК', '(трите имена на ползвателя)']);
    });

    it('separates «желая» from «не желая», each with its own statement and signature', async () => {
        const { texts, pages } = await drawn(document({ notWish: [property({ propertyId: 'p2' })] }));
        const annexes = texts.filter((t) => /^ПРИЛОЖЕНИЕ|^(НЕ )?ЖЕЛАЯ$|^ЗАЯВИТЕЛ/.test(t));
        expect(annexes).toEqual(['ПРИЛОЖЕНИЕ 1', 'ЖЕЛАЯ', 'ЗАЯВИТЕЛ', 'ПРИЛОЖЕНИЕ 2', 'НЕ ЖЕЛАЯ', 'ЗАЯВИТЕЛ']);
        expect(pages).toBe(3);
    });

    it('repeats the office\'s number and the header on every page of a long list', async () => {
        const { texts, pages } = await drawn(document({ wish: Array.from({ length: 60 }, (_, i) => property({ cadastralId: `99871.1.${i + 1}` })) }));
        expect(pages).toBeGreaterThan(3);
        const annexPages = pages - 1;
        expect(texts.filter((t) => t === 'ПРИЛОЖЕНИЕ 1')).toHaveLength(annexPages);
        expect(texts.filter((t) => t.startsWith('Входящ №'))).toHaveLength(pages);
        expect(texts.filter((t) => t === 'ЗАЯВИТЕЛ')).toHaveLength(1);
        for (let i = 1; i <= 60; i++) expect(texts).toContain(`99871.1.${i}`);
    });
});
