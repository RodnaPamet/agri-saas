/** What follows for a field, with its reasons (#4041). Every product here is invented. */
import { earlyGrainIn, fieldConclusions, type PlannedHarvestTask, type SprayRecord } from '@/lib/rules/field-conclusions';
import { conclude, type Fact } from '@/lib/rules/engine';
import { FIELD_RULES } from '@/lib/rules/field-rules';
import { earliestOf, waitingOn } from '@/lib/agriculture/waiting-period';

const spray = (over: Partial<SprayRecord> = {}): SprayRecord => ({
    id: 's1', entryId: 'e1', parcelId: 'p1', parcel: 'Юг 1', product: 'Препарат А', day: '2026-06-01', periodDays: 21, register: [], ...over,
});
const plan = (over: Partial<PlannedHarvestTask> = {}): PlannedHarvestTask => ({ id: 't1', title: 'Жътва', parcelId: 'p1', day: '2026-06-20', ...over });

it('today waits, with the first allowed day and the spraying it rests on', () => {
    expect(fieldConclusions('2026-06-10', [spray()], []).conclusions).toEqual([{
        code: 'HARVEST_WAITS', from: '2026-06-22', periodUnknown: false,
        because: [{ kind: 'SPRAY', entryId: 'e1', product: 'Препарат А', day: '2026-06-01', periodDays: 21, parcels: ['Юг 1'] }],
    }]);
    expect(fieldConclusions('2026-06-22', [spray()], []).conclusions).toEqual([]);
});

it('a plan inside the period is said by its own day, whatever today is', () => {
    const { conclusions } = fieldConclusions('2026-05-01', [spray()], [plan(), plan({ id: 't2', day: '2026-06-22' }), plan({ id: 't3', parcelId: 'p2' })]);
    expect(conclusions).toMatchObject([{ code: 'PLAN_TOO_EARLY', planned: '2026-06-20', from: '2026-06-22', because: [{ kind: 'TASK', taskId: 't1' }, { kind: 'SPRAY' }] }]);
});

it('one spraying on two parcels is one reason, and the longest of two sets the day', () => {
    const { conclusions } = fieldConclusions('2026-06-10', [spray(), spray({ id: 's2', parcelId: 'p2', parcel: 'Юг 2' }), spray({ id: 's3', product: 'Препарат Б', day: '2026-06-05', periodDays: 30 })], []);
    expect(conclusions).toMatchObject([{ from: '2026-07-05', because: [{ parcels: ['Юг 1', 'Юг 2'] }, { product: 'Препарат Б' }] }]);
});

it('no period and the register are said as what they are', () => {
    const findings = [{ code: 'NOT_ACTIVE' as const }];
    expect(fieldConclusions('2026-06-10', [spray({ periodDays: null, register: findings })], []).conclusions.map((c) => c.code)).toEqual(['PERIOD_NOT_RECORDED', 'NOT_IN_REGISTER']);
    expect(fieldConclusions('2026-12-10', [spray({ periodDays: null })], []).conclusions).toEqual([]);
});

it('says of a day what `waitingOn` says, over many sprayings', () => {
    const sprays = Array.from({ length: 40 }, (_, i) => spray({ id: `s${i}`, day: `2026-06-${String((i % 28) + 1).padStart(2, '0')}`, periodDays: i % 7 === 0 ? null : (i * 3) % 40 }));
    for (const day of ['2026-06-01', '2026-06-15', '2026-07-01', '2026-08-20']) {
        const plain = waitingOn(day, sprays.map((s) => ({ parcelId: s.parcelId, parcel: s.parcel, product: s.product, sprayedOn: s.day, periodDays: s.periodDays })));
        const found = fieldConclusions(day, sprays, []).conclusions;
        const from = found.flatMap((c) => (c.code === 'HARVEST_WAITS' ? [c.from] : []))[0] ?? null;
        expect(from).toBe(earliestOf(plain.waiting));
        expect(found.some((c) => c.code === 'PERIOD_NOT_RECORDED')).toBe(plain.unknown.length > 0);
    }
});

it('grain harvested too early is followed through every blend, with the way there', () => {
    const f = (is: string, ...of: (string | number)[]): Fact => ({ is, of });
    const known = conclude([
        f('spray', 's1', 'p1', '2026-06-01'), f('period', 's1', 21),
        f('harvested', 'EARLY', 'p1', '2026-06-10'), f('harvested', 'FINE', 'p1', '2026-06-30'),
        f('blended', 'EARLY', 'B1'), f('blended', 'FINE', 'B1'), f('blended', 'B1', 'B2'), f('blended', 'FINE', 'B3'),
    ], FIELD_RULES);
    expect(known.all('holds').map(({ of }) => of[0]).sort()).toEqual(['B1', 'B2', 'EARLY']);
    expect(known.because(f('holds', 'B2', 's1', 'EARLY')).map(({ is, of }) => `${is} ${of[0]}`)).toEqual(['harvested EARLY', 'spray s1', 'period s1', 'blended EARLY', 'blended B1']);
});

it('a batch names each harvest in it that was too early, and a seed harvested early is not in the grain', () => {
    const lot = (lotId: string, parcelId: string, day: string) => ({ lotId, parcelId, parcel: parcelId, day });
    const harvests = [lot('H1', 'p1', '2026-06-10'), lot('H2', 'p2', '2026-06-12'), lot('H3', 'p1', '2026-07-01')];
    const sprays = [spray(), spray({ id: 's2', parcelId: 'p2', parcel: 'Юг 2', periodDays: 14 }), spray({ id: 's3', parcelId: 'p2', parcel: 'Юг 2', product: 'Препарат Б', periodDays: 20 })];
    const blends = [{ from: 'H1', into: 'B' }, { from: 'H2', into: 'B' }, { from: 'H3', into: 'B' }, { from: 'B', into: 'C' }];
    expect(earlyGrainIn('C', harvests, blends, sprays)).toEqual({ cut: false, found: [
        { lotId: 'H1', parcel: 'p1', harvestedOn: '2026-06-10', from: '2026-06-22', periodUnknown: false, because: [expect.objectContaining({ product: 'Препарат А' })] },
        { lotId: 'H2', parcel: 'p2', harvestedOn: '2026-06-12', from: '2026-06-21', periodUnknown: false, because: [expect.objectContaining({ periodDays: 14 }), expect.objectContaining({ periodDays: 20 })] },
    ] });
    expect(earlyGrainIn('H1', harvests, [], sprays).found.map((e) => e.lotId)).toEqual(['H1']);
    expect(earlyGrainIn('H3', harvests, blends, sprays).found).toEqual([]);
});

describe('one period known and one not recorded (#4060)', () => {
    const unknown = (over: Partial<SprayRecord> = {}) => spray({ id: 's9', product: 'Препарат Б', day: '2026-06-03', periodDays: null, ...over });

    it('today and a plan: the day is a «not before», and the unknown spray is among the reasons', () => {
        const { conclusions } = fieldConclusions('2026-06-10', [spray(), unknown()], [plan()]);
        expect(conclusions).toMatchObject([
            { code: 'HARVEST_WAITS', from: '2026-06-22', periodUnknown: true, because: [{ product: 'Препарат А' }, { product: 'Препарат Б', periodDays: null }] },
            { code: 'PLAN_TOO_EARLY', from: '2026-06-22', periodUnknown: true, because: [{ kind: 'TASK' }, { product: 'Препарат А' }, { product: 'Препарат Б' }] },
            { code: 'PERIOD_NOT_RECORDED' },
        ]);
    });

    it('a plan is held back by its own parcels only', () => {
        const { conclusions } = fieldConclusions('2026-05-01', [spray(), unknown({ parcelId: 'p2', parcel: 'Юг 2' })], [plan()]);
        expect(conclusions).toMatchObject([{ code: 'PLAN_TOO_EARLY', periodUnknown: false }, { code: 'PERIOD_NOT_RECORDED' }]);
    });

    it('a past harvest nobody can judge is said, alone and through a blend', () => {
        const harvests = [{ lotId: 'H1', parcelId: 'p1', parcel: 'Юг 1', day: '2026-06-10' }];
        const both = earlyGrainIn('B', harvests, [{ from: 'H1', into: 'B' }], [spray(), unknown()]).found;
        expect(both).toMatchObject([{ lotId: 'H1', from: '2026-06-22', periodUnknown: true }]);
        const alone = earlyGrainIn('B', harvests, [{ from: 'H1', into: 'B' }], [unknown()]).found;
        expect(alone).toMatchObject([{ lotId: 'H1', from: null, periodUnknown: true, because: [{ product: 'Препарат Б' }] }]);
    });
});
