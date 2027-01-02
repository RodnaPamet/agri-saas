/** The year's sprayings as Regulation (EU) 2023/564 has them (#4141). */
import type { FarmRecordData, FieldHeaderData, SprayLineData } from '@/app-layer/reports/pdf/farm-record-diary';
import { bbchOf, sprayRecordRows, sprayRecords, type FieldPlace } from '@/app-layer/reports/spray-records';
import { eppoCode } from '@/lib/agro/eppo-codes';
import { growthStagesOf, stageLabel } from '@/lib/agro/growth-stages';
import { writeCsv } from '@/lib/reports/csv';

const LINE: SprayLineData = {
    parcelId: 'p1|sheet', place: 'Синтетичен / 1', completedAt: new Date('2026-12-11T10:00:00Z'), targetNote: 'Брашнеста мана', productName: 'Препарат А',
    record: { fieldId: 'p1', registrationNo: '01234-ПРЗ-1', doseValue: 150, doseUnit: 'мл/дка', startTime: '07:30', treatmentGroupId: 'tg' },
    dose: '150 мл/дка', areaHa: 12, treatedAreaHa: null, phenophase: 'Братене (BBCH 21–29)', applicationTechnique: 'Наземна', quarantineDays: 35,
    operatorCertNo: null, agronomistName: null, agronomistCertNo: null,
};
const PLACE: FieldPlace = { id: 'p1', cadastralId: '99871.1.1', ekatte: '99871', landDistrict: 'Синтетично', lat: 43.12345678, lon: 24.1, cropToday: 'Пшеница' };
const SHEET = { parcelId: 'p1|sheet', cropLabel: null } as FieldHeaderData;

const made = (line: Partial<SprayLineData> = {}, place: Partial<FieldPlace> = {}, sheet: Partial<FieldHeaderData> = {}, today = '2027-01-01') =>
    sprayRecords({ sprayLines: [{ ...LINE, ...line }], fields: [{ ...SHEET, ...sheet }] } as Pick<FarmRecordData, 'sprayLines' | 'fields'>, new Map([['p1', { ...PLACE, ...place }]]), today)[0];

it('has every field the annex asks for', () => {
    expect(made()).toMatchObject({
        day: '2026-12-11', registrationNo: '01234-ПРЗ-1', dosePerHa: { value: 1.5, unit: 'л/ха' }, treatedAreaHa: 12, cadastralId: '99871.1.1',
        lat: 43.123457, crop: 'Пшеница', cropCode: 'TRZAX', bbch: { from: 21, to: 29 }, missing: [],
    });
    expect(made({ treatedAreaHa: 4 }).treatedAreaHa).toBe(4);
    expect(made({ record: { ...LINE.record!, doseValue: 20, doseUnit: 'г/дка' } }).dosePerHa).toEqual({ value: 0.2, unit: 'кг/ха' });
    expect(made({ record: { ...LINE.record!, doseValue: 2, doseUnit: '%' } }).dosePerHa).toBeNull();
});

it('takes the crop noted for that time before the field’s own, which holds until its harvest only', () => {
    expect(made({}, {}, { cropLabel: 'Рапица' }).cropCode).toBe('BRSNN');
    expect(made({}, {}, {}, '2027-07-31').crop).toBe('Пшеница');
    const later = made({}, {}, {}, '2027-08-01');
    expect(later.crop).toBeNull();
    expect(later.missing).toEqual(['crop']);
});

it('names what is missing, and invents none of it', () => {
    const bare = made({ record: { fieldId: 'p1', registrationNo: ' ', doseValue: null, doseUnit: null, startTime: null, treatmentGroupId: null }, areaHa: null }, { cadastralId: null, lat: null, lon: null, cropToday: 'Смеска' });
    expect(bare.missing).toEqual(['registrationNo', 'dose', 'area', 'place', 'cropCode']);
    // What was written stays; that it is no amount on a hectare is said.
    for (const [doseValue, doseUnit] of [[2, '%'], [0, 'л/ха'], [3, null]] as const) {
        const unclear = made({ record: { ...LINE.record!, doseValue, doseUnit } });
        expect(unclear).toMatchObject({ doseValue, doseUnit, dosePerHa: null, missing: ['dosePerHa'] });
    }
    // An outline is a place without a cadastral number.
    expect(made({}, { cadastralId: null }).missing).toEqual([]);
});

it.each([
    ['BBCH 31', { from: 31, to: 31 }], ['31', { from: 31, to: 31 }], ['Покой (BBCH 00)', { from: 0, to: 0 }], ['2–4-ти лист (BBCH 12–14)', { from: 12, to: 14 }],
    ['3-ти лист', null], ['Цъфтеж', null], [null, null], ['BBCH 300', null],
])('reads the growth stage code of %s', (stage, code) => expect(bbchOf(stage)).toEqual(code));

it('reads the code of every stage that is offered', () => {
    for (const stage of ['Пшеница', 'Лозя', 'Ябълки', null].flatMap((crop) => [...growthStagesOf(crop)])) {
        expect(bbchOf(stageLabel(stage))).toEqual({ from: stage.from, to: stage.to });
    }
});

it.each([
    ['Wheat', 'TRZAX'], ['Твърда пшеница', 'TRZDU'], ['Ечемик', 'HORVX'], ['Canola', 'BRSNN'], ['Слънчоглед', 'HELAN'], ['Нектарини', 'PRNPN'], ['Grass', '3GRAC'],
    ['Пшеница и ечемик', null], ['Киноа', null], ['', null],
])('the EPPO code of %s is %s', (crop, code) => expect(eppoCode(crop)).toBe(code));

it('is one table: every row as wide as the headings, in the way Excel reads in Bulgaria', () => {
    const rows = sprayRecordRows([made()]);
    expect(rows[1]).toHaveLength(rows[0].length);
    const [head, line] = writeCsv(rows, 'bg').replace('﻿', '').split('\r\n');
    expect(head).toMatch(/^Дата;Начален час;Препарат;Разрешение №;/);
    expect(line).toMatch(/^2026-12-11;"=""07:30""";Препарат А;01234-ПРЗ-1;150;мл\/дка;1,5;л\/ха;12;/);
    expect(line).toContain(';Пшеница;TRZAX;');
});
