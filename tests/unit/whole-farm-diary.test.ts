/**
 * The diary kept from an erased farm covers every block and up to four calendar
 * years, and nothing else is left to read it against. So each row has to say
 * where it was, and each treatment has to sit under the crop of its own day.
 *
 * The gatherer runs here over canned rows; the queries themselves run in
 * tests/integration/farm-erasure-sweep.test.ts.
 */
const mockDb: Record<string, unknown> = {};
const mockTexts: string[] = [];
const mockFlushes: number[] = [];

jest.mock('@/lib/db-context', () => ({
    ...jest.requireActual('@/lib/db-context'),
    runInTenantContext: (_ctx: unknown, fn: (db: unknown) => unknown) => fn(mockDb),
}));
// PDFKit writes glyph numbers, so what was printed is read on its way in.
jest.mock('@/lib/pdf/pdfKitFactory', () => {
    const actual = jest.requireActual('@/lib/pdf/pdfKitFactory');
    return {
        ...actual,
        createPdfDocument: (...args: unknown[]) => {
            const doc = actual.createPdfDocument(...args);
            const { text, flushPages } = doc;
            doc.text = function (t: unknown, ...rest: unknown[]) {
                mockTexts.push(String(t));
                return text.call(this, t, ...rest);
            };
            doc.flushPages = function () {
                mockFlushes.push(doc.bufferedPageRange().count);
                return flushPages.call(this);
            };
            return doc;
        },
    };
});

import {
    BG_LABELS,
    gatherFarmRecord,
    generateWholeFarmDiaryPdf,
    groupSprayLinesByField,
    type FarmRecordScope,
} from '@/app-layer/reports/pdf/farm-record-diary';

import { makeRequestContext } from '../helpers/make-context';

const day = (s: string) => new Date(`${s}T08:00:00Z`);
const ctx = makeRequestContext('OWNER', { tenantId: 't1', userId: 'u1' });

const north = { name: 'Северен' };
const field = (id: string, name: string, location: { name: string } | null = north) => ({
    id, name, location, cropType: 'Corn' as string | null, cadastralId: null, areaHa: 3, landDistrict: null, locality: null,
    produceStore: null,
});
type Field = ReturnType<typeof field>;
const line = (f: Field, on: string, note: string, operationType = 'SPRAY', treatmentGroupId: string | null = null) => ({
    id: `${f.id}-${on}`, parcelId: f.id, parcel: f, completedAt: day(on), targetNote: note, doseValue: 2,
    doseUnit: { symbol: 'л/дка' }, treatedAreaHa: null, phenophase: 'BBCH 30', quarantinePeriodDays: null,
    completedByUserId: null, certificatesJson: null,
    product: { name: `Продукт ${note}`, activeIngredient: null, quarantinePeriodDays: null },
    task: { operationType, applicationTechnique: null, title: note, key: null, assigneeUserId: null, treatmentGroupId },
});
const planting = (f: Field, crop: string, sowDate: string | null) => ({
    parcelId: f.id, sowDate: sowDate ? day(sowDate) : null, transplantDate: null, variety: null,
    cropPlan: { cropType: { name: crop }, variety: { name: `Сорт ${crop}` } },
});

function farm(rows: {
    lines: ReturnType<typeof line>[]; fields: Field[]; plantings?: ReturnType<typeof planting>[];
    seasons?: { parcelId: string; year: number; cropType: string; sownAt?: Date; harvestedAt?: Date }[];
    observations?: { on: string; title: string; blocks: string[]; notes?: string }[]; corrected?: string[];
}) {
    const inPeriod = (d: Date, w: { gte: Date; lte: Date }) => d >= w.gte && d <= w.lte;
    Object.assign(mockDb, {
        location: { findFirst: async () => north },
        farmProfile: { findUnique: async () => null },
        taskLink: { findMany: async () => [{ taskId: 'x' }] },
        operationParcel: {
            findMany: async ({ where }: { where: { completedAt: { gte: Date; lte: Date } } }) =>
                rows.lines.filter((l) => inPeriod(l.completedAt, where.completedAt)),
        },
        logEntry: {
            findMany: async ({ where }: { where: { type: string; occurredAt: { gte: Date; lte: Date } } }) =>
                where.type !== 'OBSERVATION' ? [] : (rows.observations ?? [])
                    .filter((o) => inPeriod(day(o.on), where.occurredAt))
                    .map((o) => ({
                        id: `${o.title}-${o.on}`, occurredAt: day(o.on), title: o.title, notes: o.notes ?? null,
                        locations: o.blocks.map((name) => ({ location: { name } })),
                    })),
        },
        treatmentCorrection: { findMany: async () => (rows.corrected ?? []).map((groupId) => ({ groupId })) },
        parcel: { findMany: async () => rows.fields },
        planting: { findMany: async () => rows.plantings ?? [] },
        parcelCropSeason: {
            findMany: async () => (rows.seasons ?? []).map((x) => ({ sownAt: null, harvestedAt: null, ...x })),
        },
    });
}

const whole = (from = '2026-01-01', to = '2026-12-31'): FarmRecordScope => ({ kind: 'farm', from, to });
const sheets = async (scope = whole()) => {
    const data = await gatherFarmRecord(ctx, scope);
    return groupSprayLinesByField(data.fields, data.sprayLines).map((g) => ({
        field: g.field?.fieldNo, crop: g.field?.cropLabel, sown: g.field?.sowDate?.toISOString().slice(0, 10),
        before: g.field?.predecessor, notes: g.lines.map((l) => l.targetNote),
    }));
};

beforeEach(() => {
    mockTexts.length = 0;
    mockFlushes.length = 0;
});

describe('the crop each treatment stands under', () => {
    const f = field('p1', '1');
    const spring = line(f, '2026-04-10', 'Ръжда');
    const autumn = line(f, '2026-10-20', 'Плевели');
    const plantings = [
        planting(f, 'Рапица', '2026-09-05'), planting(f, 'Пшеница', '2025-10-01'), planting(f, 'Слънчоглед', '2025-04-01'),
    ];

    it('is the one in the ground on its day, on a sheet of its own', async () => {
        farm({ lines: [spring, autumn], fields: [f], plantings });
        expect(await sheets()).toEqual([
            { field: 'Северен / 1', crop: 'Пшеница', sown: '2025-10-01', before: 'Слънчоглед', notes: ['Ръжда'] },
            { field: 'Северен / 1', crop: 'Рапица', sown: '2026-09-05', before: 'Пшеница', notes: ['Плевели'] },
        ]);
    });

    it('counts a crop sown later that same day', async () => {
        const later = { ...planting(f, 'Рапица', null), sowDate: new Date('2026-10-20T20:00:00Z') };
        farm({ lines: [autumn], fields: [f], plantings: [later, plantings[1]!] });
        expect(await sheets()).toMatchObject([{ crop: 'Рапица', before: 'Пшеница' }]);
    });

    it('never names a crop sown afterwards as the one before', async () => {
        farm({ lines: [spring], fields: [f], plantings: [plantings[0]!] });
        expect(await sheets()).toMatchObject([{ crop: null, before: null, notes: ['Ръжда'] }]);
    });

    it('never takes the crop the field has today, or a planting without a date', async () => {
        const undated = planting(f, 'Царевица', null);
        farm({ lines: [spring], fields: [f], plantings: [undated] });
        expect(await sheets()).toMatchObject([{ crop: null, before: null }]);
        farm({ lines: [spring], fields: [f], plantings: [plantings[1]!, undated] });
        expect(await sheets()).toMatchObject([{ crop: 'Пшеница', before: null }]);
    });

    it('takes the crop noted for that year when no planting says, unless two were', async () => {
        const noted = (cropType: string, year = 2026, at: { sownAt?: Date; harvestedAt?: Date } = {}) =>
            ({ parcelId: 'p1', year, cropType, ...at });
        farm({ lines: [spring], fields: [f], seasons: [noted('Ечемик'), noted('Рапица', 2025)] });
        expect(await sheets()).toMatchObject([{ crop: 'Ечемик', sown: undefined }]);
        farm({ lines: [spring], fields: [f], seasons: [noted('Ечемик'), noted('Рапица')] });
        expect(await sheets()).toMatchObject([{ crop: null }]);

        // The year is that of the harvest: in October the next one may be in.
        const wheat = noted('Пшеница', 2026, { harvestedAt: day('2026-07-10') });
        farm({ lines: [spring, autumn], fields: [f], seasons: [wheat, noted('Рапица', 2027, { sownAt: day('2026-09-05') })] });
        expect(await sheets()).toMatchObject([
            { crop: 'Пшеница', notes: ['Ръжда'] }, { crop: 'Рапица', notes: ['Плевели'] },
        ]);
        farm({ lines: [autumn], fields: [f], seasons: [noted('Царевица'), noted('Рапица', 2027)] });
        expect(await sheets()).toMatchObject([{ crop: null }]);
        // Nothing says whether this year's crop was still standing.
        farm({ lines: [autumn], fields: [f], seasons: [noted('Пшеница')] });
        expect(await sheets()).toMatchObject([{ crop: null }]);
        // Sown in August, ahead of the season the calendar expects.
        farm({
            lines: [line(f, '2026-08-28', 'Бълхи')], fields: [f],
            seasons: [noted('Пшеница'), noted('Рапица', 2027, { sownAt: day('2026-08-20') })],
        });
        expect(await sheets()).toMatchObject([{ crop: 'Рапица', sown: '2026-08-20' }]);
    });

    it('does not let an old planting outlive a newer note, or a note override the planting it matches', async () => {
        const old = planting(f, 'Пшеница', '2023-10-01');
        const rape = { parcelId: 'p1', year: 2026, cropType: 'Рапица', sownAt: day('2025-09-05') };
        farm({ lines: [spring], fields: [f], plantings: [old], seasons: [rape] });
        expect(await sheets()).toMatchObject([{ crop: 'Рапица', sown: '2025-09-05', before: null }]);
        farm({ lines: [spring], fields: [f], plantings: [old], seasons: [{ parcelId: 'p1', year: 2026, cropType: 'Рапица' }] });
        expect(await sheets()).toMatchObject([{ crop: 'Рапица', sown: undefined, before: null }]);
        farm({
            lines: [spring], fields: [f], plantings,
            seasons: [{ parcelId: 'p1', year: 2026, cropType: 'Пшеница', sownAt: day('2025-10-03') }],
        });
        expect(await sheets()).toMatchObject([{ crop: 'Пшеница', sown: '2025-10-01', before: 'Слънчоглед' }]);
    });

    it.each([
        // planting, history, treated, what may be printed
        ['harvested before', '2025-10-01', { year: 2026, harvestedAt: day('2026-07-10') }, '2026-07-25', null],
        ['harvested years ago', '2023-10-01', { year: 2024, harvestedAt: day('2024-07-10') }, '2026-05-10', null],
        ['another crop since', '2023-10-01', { year: 2025, sownAt: day('2025-04-01'), harvestedAt: day('2025-09-10') }, '2026-03-20', null],
        ['only a plan for next year', '2026-04-15', { year: 2027 }, '2026-09-05', 'Царевица'],
        ['one sowing entered twice', '2025-10-01', { year: 2026, sownAt: day('2025-10-03') }, '2026-05-10', 'Царевица'],
        ['the crop before it harvested late', '2025-09-16', { year: 2025, harvestedAt: day('2025-10-05') }, '2026-01-24', 'Царевица'],
        ['not harvested yet', '2025-10-01', { year: 2026, harvestedAt: day('2026-07-10') }, '2026-07-01', 'Царевица'],
    ])('a planting counts until the crop history ends it: %s', async (_case, sown, note, on, crop) => {
        farm({
            lines: [line(f, on, 'x')], fields: [f], plantings: [planting(f, 'Царевица', sown)],
            seasons: [{ parcelId: 'p1', cropType: 'Друга култура', ...note }],
        });
        expect(await sheets()).toMatchObject([{ crop, before: null }]);
    });

    it.each([
        ['a catch crop', { year: 2025, sownAt: day('2025-07-15') }, null],
        ['a crop that was replaced', { year: 2026, sownAt: day('2025-09-05') }, null],
        ['an undated other crop', { year: 2025 }, null],
        ['the first planting itself', { year: 2025, sownAt: day('2024-10-05') }, 'Пшеница'],
        ['the second planting itself', { year: 2026, sownAt: day('2026-04-18') }, 'Пшеница'],
    ])('the crop before gives way to one noted between the plantings: %s', async (_case, note, before) => {
        farm({
            lines: [line(f, '2026-05-10', 'x')], fields: [f],
            plantings: [planting(f, 'Царевица', '2026-04-20'), planting(f, 'Пшеница', '2024-10-01')],
            seasons: [{ parcelId: 'p1', cropType: 'Елда', ...note }],
        });
        expect(await sheets()).toMatchObject([{ crop: 'Царевица', before }]);
    });

    it('names the crop before only when nothing was noted in between', async () => {
        const two = [planting(f, 'Пшеница', '2025-10-01'), planting(f, 'Слънчоглед', '2022-04-01')];
        farm({ lines: [spring], fields: [f], plantings: two });
        expect(await sheets()).toMatchObject([{ crop: 'Пшеница', before: 'Слънчоглед' }]);
        farm({ lines: [spring], fields: [f], plantings: two, seasons: [{ parcelId: 'p1', year: 2024, cropType: 'Рапица' }] });
        expect(await sheets()).toMatchObject([{ crop: 'Пшеница', before: null }]);
    });

    it('keeps one sheet for one crop, and loses no line', async () => {
        const gone = line(field('p9', '9'), '2026-05-05', 'Без поле');
        farm({ lines: [spring, gone, line(f, '2026-05-01', 'Мана')], fields: [f], plantings });
        expect((await sheets()).map((s) => s.notes)).toEqual([['Ръжда', 'Мана'], ['Без поле']]);
    });

    it('stays the crop at the end of the period in the register a farmer prints', async () => {
        farm({ lines: [spring, autumn], fields: [f], plantings });
        const block: FarmRecordScope = { kind: 'location', locationId: 'l1', from: '2026-01-01', to: '2026-12-31' };
        expect(await sheets(block)).toEqual([
            { field: '1', crop: 'Рапица', sown: '2026-09-05', before: 'Пшеница', notes: ['Ръжда', 'Плевели'] },
        ]);
        const data = await gatherFarmRecord(ctx, block);
        expect(JSON.stringify(data)).not.toMatch(/"place"|"wholeFarm"/);
    });
});

describe('the printed copy', () => {
    const a = field('p1', '1');
    const b = field('p2', '1', { name: 'Южен' });
    const base = {
        lines: [
            line(a, '2025-04-10', 'Ръжда', 'SPRAY', 'g1'),
            line(b, '2026-04-10', 'NPK', 'FERTILIZE', 'g1'), line(b, '2026-05-10', 'Мана'),
        ],
        fields: [a, b],
        observations: [{ on: '2026-04-01', title: 'Листни въшки', blocks: ['Западен', 'Източен'] }],
        corrected: ['g1'],
    };
    const print = () => generateWholeFarmDiaryPdf(ctx, {
        from: day('2024-01-01'), to: day('2026-12-31'), farmName: 'Стопанство Пример',
    });

    it('says for every row where it was', async () => {
        farm(base);
        const data = await gatherFarmRecord(ctx, whole());
        expect(data.fertilizeLines.map((l) => l.place)).toEqual(['Южен / 1']);
        expect(data.observations.map((o) => [o.derived, o.place])).toEqual([
            [false, 'Западен, Източен'], [true, 'Южен / 1'],
        ]);
        await print();
        expect(mockTexts.filter((t) => t === BG_LABELS.placeCol)).toHaveLength(3);
        expect(mockTexts).toContain('Западен, Източен');
        // The fertilising row, the derived scouting row, the spray sheet's strip.
        expect(mockTexts.filter((t) => t === 'Южен / 1')).toHaveLength(3);
        // The one sprayed field is not a heading for what was seen elsewhere.
        expect(mockTexts.filter((t) => t === 'Северен / 1')).toHaveLength(2);
    });

    it('names the farm on each year, and does not promise values that are gone', async () => {
        farm(base);
        expect(await print()).toMatchObject({ treatments: 2, fertilizings: 1, observations: 1 });
        expect(mockTexts.filter((t) => t.startsWith(BG_LABELS.period))).toEqual([
            'Период: 01.01.2025 – 31.12.2025   •   Стопанство Пример',
            'Период: 01.01.2026 – 31.12.2026   •   Стопанство Пример',
        ]);
        expect(mockTexts.filter((t) => t.startsWith('Забележка:'))).toHaveLength(2);
        expect(mockTexts.join('\n')).not.toContain('съхраняват в системата');
    });

    it('numbers each year by itself and lets its pages go before the next', async () => {
        farm(base);
        const out = await print();
        // Cover, scouting, one field; then the same and the fertilising page.
        expect(mockFlushes.slice(0, 2)).toEqual([3, 4]);
        expect(mockTexts.filter((t) => /^стр\. \d+ от \d+$/.test(t))).toEqual([
            'стр. 1 от 3', 'стр. 2 от 3', 'стр. 3 от 3',
            'стр. 1 от 4', 'стр. 2 от 4', 'стр. 3 от 4', 'стр. 4 от 4',
        ]);
        expect(out!.pdf.toString('latin1').match(/\/Type \/Page\b/g)).toHaveLength(7);
    });

    it('refuses a value it cannot open, and prints nothing for an idle farm', async () => {
        farm({ ...base, fields: [{ ...a, name: `v2:${'A'.repeat(40)}` }, b] });
        await expect(print()).rejects.toThrow('cannot decrypt another field');
        farm({ ...base, observations: [{ on: '2026-04-01', title: 'x', blocks: [], notes: `v2:${'A'.repeat(40)}` }] });
        await expect(print()).rejects.toThrow('cannot decrypt LogEntry.notes: x-2026-04-01');
        farm({ lines: [], fields: [] });
        expect(await print()).toBeNull();
    });
});
