/**
 * One price for a crop on every screen (owner, 2026-12-26). The calculator
 * chooses among database rows and «Тенденции», the dashboard card and the
 * assistant among a served payload, so what is held here is that both give the
 * SAME answer. agrent-ios runs the same table against `Array.lead()`.
 */
const findMany = jest.fn();
jest.mock('@/lib/prisma', () => ({ __esModule: true, default: { marketPriceSeries: { findMany: (a: unknown) => findMany(a) } } }));
jest.mock('@/lib/redis', () => ({ getCacheRedis: () => null }));

import { getMarketReferences } from '@/app-layer/usecases/trends';
import { choosePriceSeries } from '@/lib/market/price-choice';

const NATIONAL = 'National Average - Not Specified';
const NOW = '2026-12-26T09:00:00.000Z';

interface Row { source: string; region: string; stage: string | null; unit: string; date: string }
const row = (source: string, stage: string | null, date: string, over: Partial<Row> = {}): Row => ({
    source, stage, date, region: 'BG', unit: source === 'mzh' ? 't' : 'EUR/t', ...over,
});
const zb = (date: string) => row('zarnoborsa', 'EXW', date);
const fob = (date: string) => row('zarnoborsa', 'FOB', date);
const typed = (date: string) => row('platform', null, date);
const mzh = (date: string) => row('mzh', 'PURCHASE', date);
const ec = (date: string, stage = NATIONAL) => row('ec-agrifood', stage, date);

async function calculator(rows: Row[]): Promise<string | null> {
    const stored = rows.map((r, i) => ({
        ...r, id: `row-${i}`, commodity: 'wheat', currency: 'EUR',
        points: [{ date: new Date(`${r.date}T00:00:00Z`), price: 100 + i }],
    }));
    findMany.mockImplementation(({ where }: { where: { source: string | { in: string[] }; region?: string } }) =>
        Promise.resolve(
            stored.filter((r) =>
                typeof where.source === 'string'
                    ? r.source === where.source
                    : where.source.in.includes(r.source) && r.region === where.region,
            ),
        ),
    );
    const ref = (await getMarketReferences(['wheat'], new Date(NOW))).get('wheat');
    return ref ? `${ref.source}|${ref.stage ?? ''}|${ref.observedAt}` : null;
}

function screens(rows: Row[]): string | null {
    const chosen = choosePriceSeries(
        rows.map((r) => ({
            ...r, unit: r.unit === 't' ? 'EUR/t' : r.unit, lastObservedAt: r.date, points: [{ date: r.date }],
        })),
        NOW,
    );
    return chosen ? `${chosen.source}|${chosen.stage ?? ''}|${chosen.lastObservedAt}` : null;
}

describe('which price stands for a crop', () => {
    it.each<[string, Row[], Row | null]>([
        ['ZarnoBorsa a week old, before a typed price', [typed('2026-12-26'), mzh('2026-12-23'), zb('2026-12-19')], zb('2026-12-19')],
        ['ZarnoBorsa eight days old stands aside for the typed one', [zb('2026-12-18'), typed('2026-11-01'), mzh('2026-12-23')], typed('2026-11-01')],
        ['nothing typed: МЗХ before EC', [zb('2026-11-18'), ec('2026-12-20'), mzh('2026-12-16')], mzh('2026-12-16')],
        ['a current EC before an old МЗХ', [mzh('2026-12-02'), ec('2026-12-07')], ec('2026-12-07')],
        ['everything old: the newest', [zb('2026-11-18'), mzh('2026-12-02'), ec('2026-11-30')], mzh('2026-12-02')],
        ['the port price is nobody\'s farm price', [fob('2026-12-25'), typed('2026-12-20')], typed('2026-12-20')],
        ['the national average before a delivery point', [ec('2026-12-21', 'Varna'), ec('2026-12-14')], ec('2026-12-14')],
        ['only prices abroad: none', [row('ec-agrifood', NATIONAL, '2026-12-20', { region: 'RO' })], null],
        ['not per tonne: none', [row('ec-agrifood', NATIONAL, '2026-12-20', { unit: 'USd/bu' })], null],
    ])('%s', async (_name, rows, want) => {
        const expected = want ? `${want.source}|${want.stage ?? ''}|${want.date}` : null;
        for (const order of [rows, [...rows].reverse()]) {
            expect(screens(order)).toBe(expected);
            expect(await calculator(order)).toBe(expected);
        }
    });

    it('the calculator and the screens agree on every mix of old and new prices', async () => {
        const dates = ['2026-12-25', '2026-12-19', '2026-12-18', '2026-12-05', '2026-12-04', '2026-11-18'];
        const builders = [zb, fob, typed, mzh, ec, (d: string) => ec(d, 'Varna'), (d: string) => ec(d, 'Burgas')];
        const seen = new Set<string>();
        // A fixed walk, not random: each series is absent or takes one date.
        for (let n = 0; n < 1500; n += 1) {
            let k = n * 7919 + 13;
            const rows = builders.flatMap((build) => {
                const pick = k % (dates.length + 2);
                k = Math.floor(k / 3) + n;
                return pick < dates.length ? [build(dates[pick])] : [];
            });
            const answer = await calculator(rows);
            expect({ rows, answer: screens(rows) }).toEqual({ rows, answer });
            seen.add(answer?.split('|')[0] ?? 'none');
        }
        // The walk reached every outcome, so agreement was not about one case.
        expect([...seen].sort()).toEqual(['ec-agrifood', 'mzh', 'none', 'platform', 'zarnoborsa']);
    }, 60_000);
});
