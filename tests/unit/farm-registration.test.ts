/** The yearly анкетен формуляр (#4110): crop codes and the paper. Synthetic data only. */
import PDFDocument from 'pdfkit';
import { registrationCrop } from '@/lib/arenda/registration-crops';
import { collectPdfBuffer } from '@/app-layer/reports/pdf/collect-buffer';
import { cropTable, formNotes, generateFarmRegistrationPdf, landTable } from '@/app-layer/reports/pdf/farm-registration';
import { farmingYearOn, type FarmRegistration, type RegistrationForm } from '@/app-layer/usecases/farm-registration';

it.each([
    ['2026-09-30', 2025], ['2026-10-01', 2026], ['2026-12-30', 2026], ['2027-05-31', 2026],
])('%s is in the farming year that began in %i', (today, year) => expect(farmingYearOn(today)).toBe(year));

it.each([
    ['Пшеница', ['3001'], false], ['Wheat', ['3001'], false], ['Твърда пшеница', ['3002'], false],
    ['Ечемик', ['30031', '30032'], false], ['Зимен ечемик', ['30031'], false], ['Ечемик пролетен', ['30032'], true],
    ['Царевица', ['3007'], true], ['Царевица за силаж', ['3037'], true], ['Сладка царевица', ['3061'], true],
    ['Слънчоглед', ['3018'], true], ['Sunflower', ['3018'], true], ['Рапица', ['3019'], false],
    ['Грах', ['3033'], true], ['Зелен грах', ['3054'], true], ['Лозя', ['3089', '3090'], false], ['Винено грозде', ['3090'], false],
    ['Вишни', ['3069'], false], ['Череши', ['3068'], false], ['Круши', ['3075'], false], ['Дини', ['3059'], true], ['Угар', ['3097'], false],
])('%s is %j', (name, codes, spring) => expect(registrationCrop(name)).toMatchObject({ codes, spring }));

it.each(['Ръжда', 'Градина', 'Друго', 'Зелена маса', 'Камера'])('has no code for %s', (name) => expect(registrationCrop(name)).toBeNull());

const form = (over: Partial<RegistrationForm> = {}): RegistrationForm => ({
    ekatte: '99871', settlement: 'с. Синтово', parcelsWithoutCrop: 0, parcelsWithoutArea: 0,
    properties: [
        { cadastralId: '99871.1.1', landUse: 'Нива', kinds: ['ARENDA'], areaHa: 1.25 },
        { cadastralId: '99871.1.2', landUse: 'Нива', kinds: ['NAEM'], areaHa: 0.5 },
    ],
    crops: [
        { codes: ['3001'], name: 'Обикновена (мека) пшеница', areaHa: 12.3456, intended: false },
        { codes: ['3018'], name: 'Слънчоглед', areaHa: 4, intended: true },
    ],
    ...over,
});

it('puts each имот under its own form of use, and adds up only known areas', () => {
    expect(landTable(form()).rows).toEqual([
        ['1001', '99871.1.1', 'Нива', '', 'Х', '', '', '1,25', ''],
        ['1002', '99871.1.2', 'Нива', '', '', 'Х', '', '0,50', ''],
    ]);
    const unknown = form({ properties: [...form().properties, { cadastralId: '99871.1.3', landUse: null, kinds: [], areaHa: null }] });
    expect(landTable(unknown).rows[2]).toEqual(['1003', '99871.1.3', '', '', '', '', '', '', '']);
    expect(landTable(unknown).total![7]).toBe('1,75');
    expect(formNotes(unknown)).toHaveLength(5);
});

it('keeps sown areas and intentions in their own columns', () => {
    expect(cropTable(form()).rows).toEqual([
        ['3001', 'Обикновена (мека) пшеница', '12,3456', '', '', ''],
        ['3018', 'Слънчоглед', '', '', '4,00', ''],
    ]);
    expect(formNotes(form())).toEqual([expect.stringContaining('за тази стопанска година'), expect.stringContaining('„Намерения“')]);
    expect(formNotes(form({ crops: [], parcelsWithoutCrop: 2 }))).toEqual([expect.stringContaining('без записана култура: 2')]);
});

describe('the paper', () => {
    const data = (forms: RegistrationForm[]): FarmRegistration => ({
        farmingYear: 2026, forms, truncated: false,
        applicant: { name: 'Синт Стопанство ЕООД', eik: '111111113', street: null, settlement: null, municipality: null, oblast: null, egnWithheld: false },
    });
    async function drawn(d: FarmRegistration) {
        const spy = jest.spyOn(PDFDocument.prototype as unknown as { text: (s: string) => unknown }, 'text');
        try {
            const pdf = (await collectPdfBuffer(generateFarmRegistrationPdf(d))).toString('latin1');
            expect(pdf.startsWith('%PDF')).toBe(true);
            return { all: spy.mock.calls.map((c) => String(c[0])).join('\n'), pages: (pdf.match(/\/Type \/Page\b(?!s)/g) ?? []).length };
        } finally {
            spy.mockRestore();
        }
    }

    it('has a page for each землище, and one for fields that name none', async () => {
        const { all, pages } = await drawn(data([form(), form({ ekatte: null, settlement: null, properties: [] })]));
        expect(pages).toBe(2);
        expect(all).toContain('стопанска година 2026/2027');
        expect(all).toContain('Землище с. Синтово, ЕКАТТЕ 99871');
        expect(all).toContain('Парцели, за които не е записано землище');
        expect(all.match(/Таблица 1\./g)).toHaveLength(1);
        expect(all.match(/Таблица 2\./g)).toHaveLength(2);
    });

    it('repeats the head of a table that runs over the page', async () => {
        const many = Array.from({ length: 90 }, (_, i) => ({ ...form().properties[0], cadastralId: `99871.1.${i + 1}` }));
        const { all, pages } = await drawn(data([form({ properties: many, crops: [] })]));
        expect(pages).toBeGreaterThan(1);
        expect(all.match(/Номер на имота/g)).toHaveLength(pages);
        expect(all).toContain('1090');
    });

    it('says so when there is nothing recorded', async () => {
        expect((await drawn(data([]))).all).toContain('още няма записани имоти и парцели');
    });
});
