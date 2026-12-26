/**
 * `getMarketReferences` picks ONE series per commodity, and which one must
 * not depend on row order.
 *
 * The defect this file exists for (#1072): the old tie-break was
 *
 *     candidate.observedAt > existing.observedAt
 *
 * strictly greater — and EC quotes every series for a week on the SAME date.
 * Production had 21 wheat series sharing 2026-07-20, so every comparison was
 * false and the winner was whichever row Postgres returned first. Across a
 * 178.00–250.00 EUR/t spread, in the number a farmer's grain is benchmarked
 * against. Not a wrong answer — a NON-DETERMINISTIC one, which is worse,
 * because it cannot be reproduced from the inputs.
 *
 * So the load-bearing assertion here is ORDER-INDEPENDENCE: the same set of
 * series, fed in different orders, must yield the same reference. A test that
 * feeds one order and checks the value would have passed against the bug.
 */
const mockFindMany = jest.fn();

jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: {
        marketPriceSeries: { findMany: (...args: unknown[]) => mockFindMany(...args) },
        marketPricePoint: { groupBy: jest.fn() },
    },
}));
jest.mock('@/lib/redis', () => ({ getRedis: () => null, getCacheRedis: () => null }));
jest.mock('@/lib/observability/logger', () => ({
    logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn() },
}));

import { getFeedReferences, getMarketReferences } from '@/app-layer/usecases/trends';
import { isPerTonneUnit } from '@/lib/market/price-choice';
import { MZH_CURRENCY, MZH_UNIT } from '@/app-layer/jobs/mzh-prices-pull';
import { ZARNOBORSA_UNIT } from '@/app-layer/jobs/zarnoborsa-ingest';

const d = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

/**
 * The unit each source REALLY stores. This used to default every series to
 * `'EUR/t'`, which is ZarnoBorsa's and EC's spelling but not МЗХ's (`'t'`,
 * with the currency in its own column) — so every МЗХ test here passed while
 * the production filter refused every МЗХ row. A fixture that agrees with the
 * filter instead of with the data cannot find a filter that disagrees with
 * the data.
 */
const UNIT_BY_SOURCE: Record<string, string> = {
    mzh: MZH_UNIT,
    zarnoborsa: ZARNOBORSA_UNIT,
    'ec-agrifood': 'EUR/t',
};

/** One series row as the query selects it. */
function series(opts: {
    id: string;
    stage: string | null;
    price: number;
    date?: string;
    commodity?: string;
    unit?: string;
    currency?: string;
    source?: string;
}) {
    return {
        id: opts.id,
        commodity: opts.commodity ?? 'wheat',
        source: opts.source ?? 'ec-agrifood',
        currency: opts.currency ?? (opts.source === 'mzh' ? MZH_CURRENCY : 'EUR'),
        unit: opts.unit ?? UNIT_BY_SOURCE[opts.source ?? 'ec-agrifood'] ?? 'EUR/t',
        stage: opts.stage,
        points: [{ date: d(opts.date ?? '2026-07-20'), price: opts.price }],
    };
}

const NATIONAL = 'National Average - Not Specified';

/**
 * The exact shape that was live when #1072 was found: many series, one date,
 * a wide spread. Hoisted so the override suite's control can assert the ranking
 * is unchanged against the same data the ranking tests use — a control over
 * different data would prove nothing about the same code path.
 */
const tiedForControl = [
    series({ id: 'c1', stage: 'Stara Zagora - DEPPROD', price: 178.0 }),
    series({ id: 'c2', stage: NATIONAL, price: 183.29 }),
    series({ id: 'c3', stage: 'Varna - DEPPROD', price: 199.0 }),
];

/**
 * The feed rows every test below is about. `getMarketReferences` now issues TWO
 * queries — the feed selection and, since #1587, the platform override that
 * SUPPRESSES it — and one bare `mockResolvedValue` answered both, so the feed
 * rows came back as overrides and overwrote the very ranking these tests exist
 * to pin. A mock that cannot tell two queries apart is a mock that silently
 * changes what the test means.
 *
 * Dispatching on `where.source` is the smallest honest fix: it is the field the
 * real queries differ on.
 */
function feedRows(rows: unknown[], overrides: unknown[] = []) {
    mockFindMany.mockImplementation((args: { where?: { source?: unknown } }) => {
        const src = args?.where?.source;
        const isOverrideQuery = src === OVERRIDE_SOURCE;
        return Promise.resolve(isOverrideQuery ? overrides : rows);
    });
}

/** Must match `PLATFORM_OVERRIDE_SOURCE` in the override usecase. */
const OVERRIDE_SOURCE = 'platform';

beforeEach(() => mockFindMany.mockReset());

describe('the selection is deterministic', () => {
    // The exact shape that was live: many series, one date, wide spread.
    const tied = [
        series({ id: 's1', stage: 'Stara Zagora - DEPPROD', price: 178.0 }),
        series({ id: 's2', stage: NATIONAL, price: 183.29 }),
        series({ id: 's3', stage: 'Varna - DEPPROD', price: 199.0 }),
        series({ id: 's4', stage: 'Burgas - DEPPROD', price: 181.0 }),
    ];

    it('prefers the national average when every series ties on date', async () => {
        feedRows(tied);
        const refs = await getMarketReferences(['wheat']);
        expect(refs.get('wheat')?.pricePerTonne).toBe(183.29);
    });

    it('gives the SAME answer for every input order', async () => {
        // The bug was invisible to any single ordering. Drive several.
        const orders = [
            tied,
            [...tied].reverse(),
            [tied[1], tied[0], tied[3], tied[2]],
            [tied[3], tied[2], tied[1], tied[0]],
        ];
        const answers: number[] = [];
        for (const order of orders) {
            feedRows(order);
            const refs = await getMarketReferences(['wheat']);
            answers.push(refs.get('wheat')!.pricePerTonne);
        }
        expect(new Set(answers).size).toBe(1);
        expect(answers[0]).toBe(183.29);
    });

    it('a fresher national average beats a stale one', async () => {
        feedRows([
            series({ id: 'old', stage: NATIONAL, price: 150, date: '2026-01-01' }),
            series({ id: 'new', stage: NATIONAL, price: 183.29, date: '2026-07-27' }),
        ]);
        const refs = await getMarketReferences(['wheat']);
        expect(refs.get('wheat')?.pricePerTonne).toBe(183.29);
    });

    it('a stale NATIONAL average still beats a fresh delivery point', async () => {
        // Rank dominates recency, deliberately: a depot quote is a different
        // question, not a fresher answer to the same one.
        feedRows([
            series({ id: 'depot', stage: 'Varna - DEPPROD', price: 199, date: '2026-07-27' }),
            series({ id: 'natl', stage: NATIONAL, price: 183.29, date: '2026-07-20' }),
        ]);
        const refs = await getMarketReferences(['wheat']);
        expect(refs.get('wheat')?.pricePerTonne).toBe(183.29);
    });

    it('falls back to a delivery point when there is no national average', async () => {
        // Sunflower's only BG series is FGATE — measured on production.
        feedRows([
            series({ id: 'sf', stage: 'FGATE', price: 420, commodity: 'sunflower' }),
        ]);
        const refs = await getMarketReferences(['sunflower']);
        expect(refs.get('sunflower')?.pricePerTonne).toBe(420);
    });
});

describe('the query asks the database the right question', () => {
    it('filters to the benchmark region and orders totally', async () => {
        feedRows([]);
        await getMarketReferences(['wheat']);
        const arg = mockFindMany.mock.calls[0][0];

        // Region is the whole point: without it a Bulgarian farm was
        // benchmarked against Greek and Romanian quotes.
        expect(arg.where.region).toBe('BG');
        expect(arg.where.source.in).toContain('ec-agrifood');
        // An orderBy is what makes "first row wins" reproducible.
        expect(arg.orderBy).toBeDefined();
        expect(Array.isArray(arg.orderBy)).toBe(true);
    });
});

describe('МЗХ ranks above EC and below ZarnoBorsa (#3136)', () => {
    // Owner ruling 2026-11-16. МЗХ covers the same five commodities as
    // ZarnoBorsa, so in steady state it leads nothing — its value is as the
    // fallback when the ZarnoBorsa fetch is absent or stale (#3550), where the
    // alternative was EC's lagging national average.
    it('МЗХ leads when ZarnoBorsa is absent, beating an EC national average', async () => {
        feedRows([
            series({ id: 'ec', stage: NATIONAL, price: 183.29, source: 'ec-agrifood' }),
            series({ id: 'mzh', stage: 'PURCHASE', price: 188, source: 'mzh' }),
        ]);
        const refs = await getMarketReferences(['wheat']);
        // 188, not 183.29 — and note the EC row carries the NATIONAL stage,
        // which outranks `PURCHASE` on the stage axis. Source is compared
        // first, which is the whole point of the ordering; if stage came
        // first this test would read 183.29 and the ruling would not hold.
        expect(refs.get('wheat')?.pricePerTonne).toBe(188);
    });

    it('ZarnoBorsa still beats МЗХ', async () => {
        feedRows([
            series({ id: 'mzh', stage: 'PURCHASE', price: 188, source: 'mzh' }),
            series({ id: 'zb', stage: 'EXW', price: 188.65, source: 'zarnoborsa' }),
        ]);
        const refs = await getMarketReferences(['wheat']);
        expect(refs.get('wheat')?.pricePerTonne).toBe(188.65);
    });

    it('the full order holds in one query, whatever the row order', async () => {
        // Four sources at once, driven in both directions: the answer must be
        // ZarnoBorsa's regardless, and removing it must promote МЗХ rather
        // than EC.
        const all = [
            series({ id: 'av', stage: null, price: 999, source: 'alpha-vantage' }),
            series({ id: 'ec', stage: NATIONAL, price: 183.29, source: 'ec-agrifood' }),
            series({ id: 'mzh', stage: 'PURCHASE', price: 188, source: 'mzh' }),
            series({ id: 'zb', stage: 'EXW', price: 188.65, source: 'zarnoborsa' }),
        ];
        for (const order of [all, [...all].reverse()]) {
            feedRows(order);
            expect((await getMarketReferences(['wheat']))?.get('wheat')?.pricePerTonne)
                .toBe(188.65);
        }
        const withoutZb = all.filter((r) => r.source !== 'zarnoborsa');
        for (const order of [withoutZb, [...withoutZb].reverse()]) {
            feedRows(order);
            expect((await getMarketReferences(['wheat']))?.get('wheat')?.pricePerTonne)
                .toBe(188);
        }
    });

    it('the QUERY asks for mzh — the half the ranking tests cannot see', async () => {
        // A source missing from `source: { in: [...] }` is never SELECTED, so
        // it is invisible to the resolver rather than merely outranked, and
        // #3136's first version had the rank and not the filter.
        //
        // This has to be asserted on the QUERY ARGUMENT, and my first attempt
        // got that wrong in a way worth recording: it fed an МЗХ row and
        // checked the answer was 188, under the name "an МЗХ row is SELECTED
        // at all". That test cannot fail for a missing filter — `feedRows`
        // mocks `findMany`, so the `where` clause never runs and the rows
        // arrive whatever it says. Dropping mzh from the filter left it green.
        // A mocked dependency cannot report that the dependency changed.
        feedRows([]);
        await getMarketReferences(['wheat']);
        const arg = mockFindMany.mock.calls[0][0];
        expect(arg.where.source.in).toContain('mzh');
        // Beside its neighbours, so a filter narrowed to mzh alone fails too.
        expect(arg.where.source.in).toContain('zarnoborsa');
        expect(arg.where.source.in).toContain('ec-agrifood');
    });
});

describe('МЗХ is SELECTED with its real unit (owner rulings 2026-11-16, 2026-12-18)', () => {
    // МЗХ stores `unit: 't'`, and the old `/\/t$/i` filter refused it, so the
    // rank above EC never applied to a real row.
    const NOW = d('2026-12-18');
    const zbFresh = () => series({ id: 'zb', stage: 'EXW', price: 188.65, source: 'zarnoborsa', date: '2026-12-15' });
    const zbStale = () => series({ id: 'zb', stage: 'EXW', price: 188.65, source: 'zarnoborsa', date: '2026-11-19' });
    const mzh = () => series({ id: 'mzh', stage: 'PURCHASE', price: 192, source: 'mzh', date: '2026-12-02' });
    const ec = () => series({ id: 'ec', stage: NATIONAL, price: 183.29, source: 'ec-agrifood', date: '2026-12-14' });

    it('the fixture carries the real МЗХ unit and currency, not EUR/t', () => {
        expect(mzh().unit).toBe(MZH_UNIT);
        expect(mzh().unit).toBe('t');
        expect(mzh().currency).toBe('EUR');
    });

    it('1. a FRESH ZarnoBorsa price leads', async () => {
        feedRows([ec(), mzh(), zbFresh()]);
        expect((await getMarketReferences(['wheat'], NOW)).get('wheat')).toMatchObject({ source: 'zarnoborsa', pricePerTonne: 188.65 });
    });

    it('2. with ZarnoBorsa stale, МЗХ wins — in EUR, at its own figure, unconverted', async () => {
        feedRows([ec(), zbStale(), mzh()]);
        expect((await getMarketReferences(['wheat'], NOW)).get('wheat')).toEqual({
            commodity: 'wheat',
            pricePerTonne: 192,
            currency: 'EUR',
            observedAt: '2026-12-02',
            source: 'mzh',
            stage: 'PURCHASE',
        });
    });

    it('3. with no ZarnoBorsa and no МЗХ, the EC average', async () => {
        feedRows([ec()]);
        expect((await getMarketReferences(['wheat'], NOW)).get('wheat')?.source).toBe('ec-agrifood');
    });

    it('МЗХ beats EC with ZarnoBorsa absent, in either row order', async () => {
        for (const rows of [[ec(), mzh()], [mzh(), ec()]]) {
            feedRows(rows);
            expect((await getMarketReferences(['wheat'], NOW)).get('wheat')?.source).toBe('mzh');
        }
    });
});

describe('ZarnoBorsa: EXW (farm gate) before FOB (port)', () => {
    // A FOB price is what a buyer pays at the port, not what a farmer is paid.
    // Ranked equal, the newer date used to win.
    const NOW = d('2026-12-18');
    const exw = (date: string, price = 188.65) =>
        series({ id: `exw-${date}`, stage: 'EXW', price, source: 'zarnoborsa', date });
    const fob = (date: string, price = 205) =>
        series({ id: `fob-${date}`, stage: 'FOB', price, source: 'zarnoborsa', date });

    it('a live EXW beats a NEWER live FOB, in either row order', async () => {
        for (const rows of [[exw('2026-12-15'), fob('2026-12-17')], [fob('2026-12-17'), exw('2026-12-15')]]) {
            feedRows(rows);
            expect((await getMarketReferences(['wheat'], NOW)).get('wheat')).toMatchObject({
                pricePerTonne: 188.65,
                stage: 'EXW',
                source: 'zarnoborsa',
            });
        }
    });

    it('FOB is NEVER the benchmark — not even fresh with EXW stale', async () => {
        // A fresh FOB used to beat a fresh МЗХ on source rank once EXW was a
        // week old: 205 instead of 192 for a farmer's grain.
        feedRows([
            exw('2026-11-19'),
            fob('2026-12-17'),
            series({ id: 'mzh', stage: 'PURCHASE', price: 192, source: 'mzh', date: '2026-12-10' }),
        ]);
        expect((await getMarketReferences(['wheat'], NOW)).get('wheat')).toMatchObject({ source: 'mzh', pricePerTonne: 192 });
    });

    it('with ONLY a FOB quote there is no ZarnoBorsa reference at all', async () => {
        feedRows([fob('2026-12-17')]);
        expect((await getMarketReferences(['wheat'], NOW)).has('wheat')).toBe(false);
        feedRows([fob('2026-12-17'), series({ id: 'ec', stage: NATIONAL, price: 183.29, source: 'ec-agrifood', date: '2026-12-14' })]);
        expect((await getMarketReferences(['wheat'], NOW)).get('wheat')?.source).toBe('ec-agrifood');
    });

    it('every reference carries its stage — EC national, МЗХ purchase', async () => {
        feedRows([
            series({ id: 'ec', stage: NATIONAL, price: 183.29, source: 'ec-agrifood', commodity: 'wheat', date: '2026-12-14' }),
            series({ id: 'mzh', stage: 'PURCHASE', price: 190, source: 'mzh', commodity: 'maize', date: '2026-12-14' }),
        ]);
        const refs = await getMarketReferences(['wheat', 'maize'], NOW);
        expect(refs.get('wheat')?.stage).toBe(NATIONAL);
        expect(refs.get('maize')?.stage).toBe('PURCHASE');
    });
});

describe('choose within each source, then across sources — one answer whatever the order', () => {
    const NOW = d('2026-12-18');

    function permutations<T>(xs: T[]): T[][] {
        if (xs.length <= 1) return [xs];
        return xs.flatMap((x, i) => permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p]));
    }

    it('every feed STALE: all row orders give the same reference', async () => {
        // The shape that looped when within-source and across-source rules
        // were one pairwise comparison: three stale sources, two EC stages,
        // dates that disagree with the stage order.
        const rows = [
            series({ id: 'ec-nat', stage: NATIONAL, price: 183, source: 'ec-agrifood', date: '2026-11-01' }),
            series({ id: 'ec-pt', stage: 'Varna - DEPPROD', price: 199, source: 'ec-agrifood', date: '2026-11-20' }),
            series({ id: 'mzh', stage: 'PURCHASE', price: 192, source: 'mzh', date: '2026-11-10' }),
            series({ id: 'zb', stage: 'EXW', price: 188.65, source: 'zarnoborsa', date: '2026-11-05' }),
        ];
        const answers = new Set<string>();
        for (const order of permutations(rows)) {
            feedRows(order);
            const r = (await getMarketReferences(['wheat'], NOW)).get('wheat')!;
            answers.add(`${r.source}:${r.pricePerTonne}`);
        }
        // EC's own winner is its NATIONAL row (stage beats date within a
        // source), dated 1 Nov; across sources the newest stale winner is
        // МЗХ's, 10 Nov.
        expect([...answers]).toEqual(['mzh:192']);
    });

    it('two identical rows of one source resolve on id, not on order', async () => {
        const a = series({ id: 'ec-a', stage: NATIONAL, price: 180, source: 'ec-agrifood', date: '2026-12-14' });
        const b = series({ id: 'ec-b', stage: NATIONAL, price: 181, source: 'ec-agrifood', date: '2026-12-14' });
        const answers = new Set<number>();
        for (const order of [[a, b], [b, a]]) {
            feedRows(order);
            answers.add((await getMarketReferences(['wheat'], NOW)).get('wheat')!.pricePerTonne);
        }
        expect([...answers]).toEqual([180]);
    });
});

describe('isPerTonneUnit', () => {
    it.each(['EUR/t', 't', 'T', 'eur/t', ' EUR/t '])('accepts %p', (u) => {
        expect(isPerTonneUnit(u)).toBe(true);
    });
    it.each(['USD/bu', 'USd/bu', 'EUR/1000l', 'USD/mt', 'mt', 'EUR/kg', 'kg', '', 'EUR/ t', 'lt'])('refuses %p', (u) => {
        expect(isPerTonneUnit(u)).toBe(false);
    });
});

describe('what is NOT a reference', () => {
    it('a commodity with no series yields nothing, not a foreign quote', async () => {
        // Consumers already handle this: grain-net-worth raises the
        // NO_MARKET_PRICE refusal. A missing benchmark is honest; a Greek one
        // presented as Bulgarian is not.
        feedRows([]);
        const refs = await getMarketReferences(['barley']);
        expect(refs.has('barley')).toBe(false);
    });

    it('a per-bushel quote is refused — no unit conversion is invented', async () => {
        feedRows([
            series({ id: 'bu', stage: NATIONAL, price: 6.2, unit: 'USD/bu', currency: 'USD' }),
        ]);
        const refs = await getMarketReferences(['wheat']);
        expect(refs.has('wheat')).toBe(false);
    });

    it('a series with no observations is skipped', async () => {
        feedRows([{ ...series({ id: 'e', stage: NATIONAL, price: 1 }), points: [] }]);
        const refs = await getMarketReferences(['wheat']);
        expect(refs.has('wheat')).toBe(false);
    });

    it('no commodities asked means no query at all', async () => {
        const refs = await getMarketReferences([]);
        expect(refs.size).toBe(0);
        expect(mockFindMany).not.toHaveBeenCalled();
    });
});

/**
 * The superuser override SUPPRESSES the feed (#1587 contract §4).
 *
 * Owner ruling 2026-12-26: a typed price comes before every feed except a
 * ZarnoBorsa price at most a week old, for every farm and every surface, until
 * it is cleared. (From 2026-10-10 until then it always won.)
 *
 * Applied as a post-pass rather than by admitting `'platform'` into the ranking
 * above, and these cases pin that the post-pass does not disturb it: the
 * ranking encodes #1072's fix for an `isBetter` that never fired, and an
 * override does not compete on that axis at all — it replaces the result.
 */
describe('a platform override suppresses the feed (#1587 §4)', () => {
    const override = (opts: { price: number; date?: string; unit?: string; commodity?: string }) => ({
        commodity: opts.commodity ?? 'wheat',
        source: OVERRIDE_SOURCE,
        currency: 'EUR',
        unit: opts.unit ?? 'EUR/t',
        points: [{ date: d(opts.date ?? '2026-07-21'), price: opts.price }],
    });

    it('the typed price wins, and the feed price is not reported', async () => {
        feedRows([series({ id: 's1', stage: NATIONAL, price: 183.29 })], [override({ price: 250 })]);

        const r = await getMarketReferences(['wheat']);

        expect(r.get('wheat')?.pricePerTonne).toBe(250);
        // Suppressed, not averaged and not offered alongside as comparable.
        expect(r.get('wheat')?.source).toBe(OVERRIDE_SOURCE);
    });

    it('wins even when the FEED point is newer', async () => {
        // "Until cleared", not "unless the feed is fresher". A stale-only
        // fallback was explicitly rejected in favour of this.
        feedRows(
            [series({ id: 's1', stage: NATIONAL, price: 183.29, date: '2026-08-01' })],
            [override({ price: 250, date: '2026-07-01' })],
        );

        expect((await getMarketReferences(['wheat']))?.get('wheat')?.pricePerTonne).toBe(250);
    });

    it('carries the override’s own source, so a client can say which it shows', async () => {
        // Non-negotiable per §4: an overridden price that looks like a market
        // price is worse than no override.
        feedRows([series({ id: 's1', stage: NATIONAL, price: 183.29 })], [override({ price: 250 })]);

        expect((await getMarketReferences(['wheat'])).get('wheat')?.source).not.toBe('ec-agrifood');
    });

    it('an override with NO points leaves the feed selection alone', async () => {
        // A series exists but the run has no published point — a cleared run's
        // points are stamped, so this is what a cleared override looks like to
        // this query. The feed must still win rather than the commodity
        // vanishing.
        feedRows(
            [series({ id: 's1', stage: NATIONAL, price: 183.29 })],
            [{ ...override({ price: 250 }), points: [] }],
        );

        expect((await getMarketReferences(['wheat'])).get('wheat')?.pricePerTonne).toBe(183.29);
    });

    it('a non-per-tonne override is IGNORED here, by design', async () => {
        // Diesel's override is EUR/l. `getMarketReferences` answers "what is a
        // tonne of this crop worth" and filters `/\/t$/i` for exactly that
        // reason — the pull job's own comment says this filter is why diesel can
        // never reach it. An override must not be the thing that smuggles a
        // per-litre figure into a per-tonne answer.
        feedRows(
            [series({ id: 's1', stage: NATIONAL, price: 183.29 })],
            [override({ price: 1.95, unit: 'EUR/l' })],
        );

        expect((await getMarketReferences(['wheat'])).get('wheat')?.pricePerTonne).toBe(183.29);
    });

    it('does not disturb the ranking it runs after', async () => {
        // The control. With no override, the #1072 total order must produce
        // exactly what it did before the post-pass existed.
        feedRows(tiedForControl, []);

        const r = await getMarketReferences(['wheat']);
        expect(r.get('wheat')?.pricePerTonne).toBe(183.29);
    });
});

describe('the override query asks for the right rows', () => {
    it('filters out a CLEARED override, and only publishable points', async () => {
        // STRUCTURAL, and deliberately so. The mock above dispatches on
        // `where.source` and ignores the rest of the WHERE, so it cannot
        // express "this row is excluded by a filter" — a behavioural assertion
        // here would pass whether or not the filter exists, which a mutation run
        // confirmed: removing `clearedAt: null` from the query failed nothing.
        //
        // So this reads the arguments instead. Weaker than a behaviour, and
        // named as such, but it is the strongest available at this level: the
        // behavioural version lives in `tests/unit/market/price-overrides.test.ts`
        // for the form read, where the usecase does the filtering in memory.
        feedRows([series({ id: 's1', stage: NATIONAL, price: 183.29 })], []);
        await getMarketReferences(['wheat']);

        const overrideCall = mockFindMany.mock.calls
            .map((c) => c[0])
            .find((a: { where?: { source?: unknown } }) => a?.where?.source === OVERRIDE_SOURCE);

        // Control: if the override query ever stops being issued, the
        // assertions below would vacuously pass on `undefined`.
        expect(overrideCall).toBeDefined();
        // A withdrawn override is not an override.
        expect(overrideCall.where.clearedAt).toBeNull();
        // And a re-typed series is live again while its previous run's points
        // stay stamped — which only the POINT filter can express.
        expect(overrideCall.select.points.where).toEqual({ clearedAt: null });
    });
});

describe('#3081 — ZarnoBorsa LEADS the benchmark set', () => {
    it('beats an EC national average, which it loses to on stage alone', () => {
        /*
         * The case the whole change turns on. ZarnoBorsa quotes EXW and FOB —
         * neither is `NATIONAL_AVERAGE_STAGE` — so under the previous order
         * every EC national figure won on stage and the owner's ruling would
         * have had NO effect: the series would be stored, shown in
         * «Тенденции», and silently never used as the reference.
         */
        feedRows([
            series({ id: 'ec', stage: NATIONAL, price: 170, source: 'ec-agrifood' }),
            series({ id: 'zb', stage: 'EXW', price: 188.65, source: 'zarnoborsa' }),
        ]);
        return getMarketReferences(['wheat']).then((refs) => {
            expect(refs.get('wheat')?.source).toBe('zarnoborsa');
            expect(refs.get('wheat')?.pricePerTonne).toBe(188.65);
        });
    });

    it('wins even when the EC figure is NEWER', () => {
        // Source outranks recency, not merely stage — otherwise a weekly EC
        // quote published after a daily ZarnoBorsa read would take the
        // reference back. Read on 2026-11-16, while both are CURRENT: since
        // #3550 a stale ZarnoBorsa row yields, which is the suite below.
        feedRows([
            series({ id: 'ec', stage: NATIONAL, price: 170, date: '2026-11-15', source: 'ec-agrifood' }),
            series({ id: 'zb', stage: 'EXW', price: 188.65, date: '2026-11-14', source: 'zarnoborsa' }),
        ]);
        return getMarketReferences(['wheat'], d('2026-11-16')).then((refs) => {
            expect(refs.get('wheat')?.source).toBe('zarnoborsa');
        });
    });

    it('ranks by stage WITHIN ZarnoBorsa — EXW before FOB, not the EC national rule', () => {
        // Stage did not stop mattering; it was demoted to a tie-break inside a
        // source. ZarnoBorsa has no national-average stage (it quotes EXW and
        // FOB only), so its own order is the one that bites — see the EXW/FOB
        // suite below.
        feedRows([
            series({ id: 'zb-fob', stage: 'FOB', price: 205, source: 'zarnoborsa' }),
            series({ id: 'zb-exw', stage: 'EXW', price: 188.65, source: 'zarnoborsa' }),
        ]);
        return getMarketReferences(['wheat']).then((refs) => {
            expect(refs.get('wheat')).toMatchObject({ pricePerTonne: 188.65, stage: 'EXW' });
        });
    });

    it('falls back to the EC average when ZarnoBorsa has no row for the crop', () => {
        // The point of (c): ZarnoBorsa FILLS what is not typed, it does not
        // replace the feed. A crop it does not quote must still resolve.
        feedRows([
            series({ id: 'ec-oats', stage: NATIONAL, price: 150, commodity: 'oats', source: 'ec-agrifood' }),
            series({ id: 'zb-wheat', stage: 'EXW', price: 188.65, source: 'zarnoborsa' }),
        ]);
        return getMarketReferences(['wheat', 'oats']).then((refs) => {
            expect(refs.get('wheat')?.source).toBe('zarnoborsa');
            expect(refs.get('oats')?.source).toBe('ec-agrifood');
        });
    });

    it('comes before a TYPED price while it is at most a week old (owner, 2026-12-26)', async () => {
        const typed = [series({ id: 'ov', stage: null, price: 205, source: 'platform', date: '2026-12-25' })];
        const on = async (date: string) => {
            feedRows(
                [
                    series({ id: 'zb', stage: 'EXW', price: 188.65, source: 'zarnoborsa', date }),
                    series({ id: 'mzh', stage: 'PURCHASE', price: 188, source: 'mzh', date: '2026-12-24' }),
                ],
                typed,
            );
            return (await getMarketReferences(['wheat'], d('2026-12-26'))).get('wheat')?.source;
        };
        expect(await on('2026-12-19')).toBe('zarnoborsa');
        // Older: the typed price stands by itself, ahead of a current МЗХ.
        expect(await on('2026-12-18')).toBe('platform');
    });

    it('asks the database for the ZarnoBorsa source too', () => {
        // A rank that leads a set the query never selects is inert.
        feedRows([series({ id: 'ec', stage: NATIONAL, price: 170 })]);
        return getMarketReferences(['wheat']).then(() => {
            const call = mockFindMany.mock.calls.find(
                (c) => Array.isArray((c[0] as { where?: { source?: { in?: string[] } } })?.where?.source?.in),
            );
            const sources = (call?.[0] as { where: { source: { in: string[] } } }).where.source.in;
            expect(sources).toContain('zarnoborsa');
            // And still never our own noticeboard.
            expect(sources).not.toContain('exchange');
        });
    });
});

describe('a stale source yields (#3550)', () => {
    // Owner ruling 2026-12-18. The production state that found it: ZarnoBorsa
    // last 2026-11-19, МЗХ last 2026-12-02, read on 2026-12-18.
    const NOW = d('2026-12-18');

    it('a ZarnoBorsa price a month old yields to a fresher МЗХ one', async () => {
        feedRows([
            series({ id: 'zb', stage: 'EXW', price: 188.65, source: 'zarnoborsa', date: '2026-11-19' }),
            series({ id: 'mzh', stage: 'PURCHASE', price: 192, source: 'mzh', date: '2026-12-02' }),
        ]);
        const refs = await getMarketReferences(['wheat'], NOW);
        expect(refs.get('wheat')).toMatchObject({ pricePerTonne: 192, source: 'mzh', observedAt: '2026-12-02' });
    });

    it('a FRESH ZarnoBorsa price still leads', async () => {
        feedRows([
            series({ id: 'zb', stage: 'EXW', price: 188.65, source: 'zarnoborsa', date: '2026-12-15' }),
            series({ id: 'mzh', stage: 'PURCHASE', price: 192, source: 'mzh', date: '2026-12-16' }),
        ]);
        expect((await getMarketReferences(['wheat'], NOW)).get('wheat')?.source).toBe('zarnoborsa');
    });

    it('goes stale per source: МЗХ at 16 days is current, ZarnoBorsa at 8 is not', async () => {
        feedRows([
            series({ id: 'zb', stage: 'EXW', price: 188.65, source: 'zarnoborsa', date: '2026-12-10' }),
            series({ id: 'mzh', stage: 'PURCHASE', price: 192, source: 'mzh', date: '2026-12-02' }),
        ]);
        expect((await getMarketReferences(['wheat'], NOW)).get('wheat')?.source).toBe('mzh');
    });

    it('between two stale sources the newer wins, and the price is still given, dated', async () => {
        feedRows([
            series({ id: 'zb', stage: 'EXW', price: 188.65, source: 'zarnoborsa', date: '2026-10-01' }),
            series({ id: 'mzh', stage: 'PURCHASE', price: 192, source: 'mzh', date: '2026-10-20' }),
        ]);
        expect((await getMarketReferences(['wheat'], NOW)).get('wheat')).toMatchObject({ source: 'mzh', observedAt: '2026-10-20' });
    });

    it('a stale price is used when nothing else exists', async () => {
        feedRows([series({ id: 'zb', stage: 'EXW', price: 188.65, source: 'zarnoborsa', date: '2026-11-19' })]);
        expect((await getMarketReferences(['wheat'], NOW)).get('wheat')).toMatchObject({ source: 'zarnoborsa', observedAt: '2026-11-19' });
    });

    it('gives the same answer for either input order', async () => {
        const rows = [
            series({ id: 'zb', stage: 'EXW', price: 188.65, source: 'zarnoborsa', date: '2026-11-19' }),
            series({ id: 'mzh', stage: 'PURCHASE', price: 192, source: 'mzh', date: '2026-12-02' }),
            series({ id: 'ec', stage: NATIONAL, price: 183.29, source: 'ec-agrifood', date: '2026-12-01' }),
        ];
        const answers: string[] = [];
        for (const order of [rows, [...rows].reverse(), [rows[1], rows[2], rows[0]]]) {
            feedRows(order);
            answers.push((await getMarketReferences(['wheat'], NOW)).get('wheat')!.source);
        }
        expect(answers).toEqual(['mzh', 'mzh', 'mzh']);
    });
});

describe('getFeedReferences is the same answer without a typed price', () => {
    it('gives the feed even while an override suppresses it', async () => {
        const mzh = series({ id: 'mzh', stage: 'PURCHASE', price: 188, source: 'mzh', unit: 't' });
        const typed = series({ id: 'typed', stage: null, price: 219.8, source: 'platform' });

        mockFindMany.mockReset();
        mockFindMany.mockResolvedValueOnce([mzh]).mockResolvedValueOnce([typed]);
        expect((await getMarketReferences(['wheat'])).get('wheat')).toMatchObject({
            pricePerTonne: 219.8,
            source: 'platform',
        });

        mockFindMany.mockReset();
        mockFindMany.mockResolvedValueOnce([mzh]);
        expect((await getFeedReferences(['wheat'])).get('wheat')).toMatchObject({
            pricePerTonne: 188,
            source: 'mzh',
        });
        // It never asks for the typed prices at all.
        expect(mockFindMany).toHaveBeenCalledTimes(1);
    });
});
