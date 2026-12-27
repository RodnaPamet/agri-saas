/**
 * A spraying beside the БАБХ register (#4037). The rows are made up; their shapes
 * are the real export's, read on 2026-12-27.
 */
import { checkAgainstRegister, registerRate, registrationNumber, type RegisterUse, type SprayToCheck } from '@/lib/agro/register-check';
import { cropsOfUse, registerCrop } from '@/lib/agro/register-crops';
import { parsePppRegisterText } from '@/lib/agro/ppp-register-parse';

const use = (over: Partial<RegisterUse> = {}): RegisterUse => ({
    productName: 'ПРОБА 100 ЕК', pppRegistrationNo: '01234-ПРЗ-1/01.02.2020 г.', crop: 'Пшеница, ечемик\nСрещу ръжди', crops: ['пшеница', 'ечемик'],
    doseMin: 50, doseMax: 100, doseUnit: 'мл продукт/ дка', quarantinePeriodDays: 28, withdrawn: false, ...over,
});
const spray = (over: Partial<SprayToCheck> = {}): SprayToCheck => ({
    productName: 'Проба 100 ек', pppRegistrationNo: null, crop: 'Wheat', dose: { value: 80, unit: 'ml-per-dca' }, periodDays: 28, ...over,
});
const codes = (s: SprayToCheck, uses: RegisterUse[]) => checkAgainstRegister(s, uses).findings.map((f) => f.code);

it('says nothing when all agrees', () => {
    expect(checkAgainstRegister(spray(), [use()])).toEqual({ findings: [], unclear: [] });
});

it('a dose over or under what is authorised is said in the unit it was typed in', () => {
    expect(checkAgainstRegister(spray({ dose: { value: 2, unit: 'l-per-ha' } }), [use()]).findings).toEqual([{ code: 'DOSE_ABOVE', limit: 1, unit: 'l-per-ha' }]);
    expect(checkAgainstRegister(spray({ dose: { value: 10, unit: 'ml-per-dca' } }), [use()]).findings).toEqual([{ code: 'DOSE_BELOW', limit: 50, unit: 'ml-per-dca' }]);
    // Several uses on the crop: inside any of them is inside.
    expect(codes(spray({ dose: { value: 180, unit: 'ml-per-dca' } }), [use(), use({ doseMin: 150, doseMax: 200 })])).toEqual([]);
    // «до 100»: no least dose.
    expect(codes(spray({ dose: { value: 1, unit: 'ml-per-dca' } }), [use({ doseMin: null })])).toEqual([]);
});

it.each([
    ['another kind of amount', { dose: { value: 500, unit: 'g-per-dca' } }, {}],
    ['a dose per tree or mix', { dose: { value: 500, unit: 'ml-per-dca' } }, { doseUnit: '% (20 мл продукт/дка при 40 л работен разтвор)' }],
    ['a cell with two doses', { dose: { value: 500, unit: 'ml-per-dca' } }, { doseUnit: 'мл/дка при пролетно; 300 мл/дка при есенно' }],
])('is silent on what cannot be compared: %s', (_what, typed, row) => {
    expect(checkAgainstRegister(spray(typed), [use(row)])).toEqual({ findings: [], unclear: ['DOSE'] });
});

it('a crop it is not for is said, and one that is not clear is not', () => {
    expect(checkAgainstRegister(spray({ crop: 'Sunflower' }), [use()]).findings).toEqual([{ code: 'OTHER_CROPS', crop: 'слънчоглед', crops: ['пшеница', 'ечемик'] }]);
    const group = use({ crop: 'Зърнено-житни култури', crops: [] });
    expect(checkAgainstRegister(spray({ crop: 'Sunflower' }), [use(), group])).toEqual({ findings: [], unclear: ['CROP'] });
    expect(checkAgainstRegister(spray({ crop: 'Фацелия' }), [use()])).toEqual({ findings: [], unclear: ['CROP'] });
    expect(checkAgainstRegister(spray({ crop: null }), [use()])).toEqual({ findings: [], unclear: ['CROP'] });
    // Without the filter's word for it, a cell that the export may have cut hides a crop.
    const cut = use({ crops: null, crop: `Пшеница ${'срещу ръжди '.repeat(14)}и` });
    expect(checkAgainstRegister(spray({ crop: 'Maize' }), [cut])).toEqual({ findings: [], unclear: ['CROP'] });
});

it('a number that is on no product is said; a name that is not found is not', () => {
    expect(checkAgainstRegister(spray({ pppRegistrationNo: '9999-ПРЗ' }), []).findings).toEqual([{ code: 'NUMBER_NOT_FOUND', number: '9999' }]);
    expect(checkAgainstRegister(spray({ productName: 'Друг' }), [use()])).toEqual({ findings: [], unclear: ['PRODUCT'] });
    // The number names the product, however its name is written.
    expect(codes(spray({ productName: 'Друг', pppRegistrationNo: '1234', crop: 'Maize' }), [use()])).toEqual(['OTHER_CROPS']);
    expect(codes(spray(), [use({ withdrawn: true })])).toEqual(['NOT_ACTIVE']);
});

it('a waiting period shorter than the register\'s is said, and one it does not give is not', () => {
    expect(checkAgainstRegister(spray({ periodDays: 14 }), [use()]).findings).toEqual([{ code: 'PERIOD_SHORTER', days: 28 }]);
    expect(checkAgainstRegister(spray({ periodDays: 14 }), [use(), use({ quarantinePeriodDays: null })])).toEqual({ findings: [], unclear: ['PERIOD'] });
});

it('reads numbers, crops and rates as they are really written', () => {
    expect(['01869-ПРЗ-1/19.08.2020 г.', 'ПРЗ-1006-3/24.08.2023', '02046 – ПРЗ-1', '1869', '', null].map(registrationNumber)).toEqual(['1869', '1006', '2046', '1869', null, null]);
    expect(['Wheat', 'Canola', 'пшеница мека', 'Grass', 'Лозя', 'Фацелия', null].map(registerCrop)).toEqual(['пшеница', 'рапица', 'пшеница', 'ливади', 'лозя', null, null]);
    // The rust is not rye, and volunteers of a crop are the weed.
    expect(cropsOfUse('Ечемик\nСрещу кафява ръжда', []).named).toEqual(['ечемик']);
    expect(cropsOfUse('Едногодишни житни плевели и самосевки (пшеница, ечемик)', [])).toEqual({ named: [], unclear: true });
    expect(registerRate(100, 'мл/продукт/ дка')).toEqual({ of: 'volume', perDecare: 100 });
    expect(registerRate(1, 'л/ха')).toEqual({ of: 'volume', perDecare: 100 });
});

describe('БАБХ\'s own export', () => {
    const HEAD = ['', 'Заявител', '"Търговско наименование на ПРЗ, притежател"', '', '"Разрешение №, издание, дата на издаване"', 'Активно вещество', '', 'РАЗРЕШЕНИ УПОТРЕБИ', '', '', '', '', '', '', '', '', '', 'Статус'];
    const SUB = ['', '', '', '', '', '', '', 'N по ред', 'Доза на приложение', '"Култура, вредител"', '', '', 'П', 'Карантинен срок (дни)', 'Категория', '', '', ''];
    const row = (dose: string, crop: string, period: string, status = 'Активен/Active') =>
        ['', 'Фирма', '"ПРОБА 100 ЕК\nФирма"', '', 'Разрешение № 01234-ПРЗ-1/01.02.2020 г.', 'вещество', '', '1', dose, `"${crop}"`, '', '', 'П', period, 'втора', '', '', status];
    const file = (rows: string[][], extra?: string[]) =>
        [HEAD, SUB, ['', '', '1', '', '', 'ПРОБА'], ...rows].map((r, i) => [...r, ...(extra ? [extra[i] ?? ''] : [])].join(',')).join('\n');

    it('is known by its headers and read by them', () => {
        const parsed = parsePppRegisterText(file([row('50-100 мл продукт/ дка', 'Пшеница\nСрещу ръжди', '28 дни'), row('2 кг/100 кг семена', 'Ечемик', '-', 'Неактивен/Inactive')]));
        expect(parsed.entries).toMatchObject([
            { productName: 'ПРОБА 100 ЕК', pppRegistrationNo: '01234-ПРЗ-1/01.02.2020 г.', doseMin: 50, doseMax: 100, quarantinePeriodDays: 28, withdrawn: false, crops: null },
            { quarantinePeriodDays: null, withdrawn: true },
        ]);
        expect(parsed).toMatchObject({ skippedRows: 1, cropIsProse: true });
    });

    it('takes the crops of the added column, and an asked-for use with none is not an unknown one', () => {
        const parsed = parsePppRegisterText(file([row('1 л/ха', 'Пшеница', '7'), row('1 л/ха', 'Мак', '7')], ['Култури по филтъра на регистъра', '', '', 'пшеница; ечемик', '-']));
        expect(parsed.entries.map((e) => e.crops)).toEqual([['пшеница', 'ечемик'], []]);
    });
});
