/**
 * The partial cadastral search's STATES (#3424). An empty `features` must
 * never be the only thing a client reads: a settlement still being indexed,
 * one that could not be read, and one КАИС does not publish all have nothing
 * to list, and each says something different to the farmer. The happy path
 * runs against a real index in `tests/integration/cadastre-field-parcels`.
 */
const mockEnv: { CADASTRE_OPENDATA_INDEX_URL?: string } = {};
jest.mock('@/env', () => ({
    get env() {
        return mockEnv;
    },
}));

const resolveMock = jest.fn();
jest.mock('@/app-layer/usecases/cadastre-settlement-index', () => ({
    resolveSettlementIndexes: (...a: unknown[]) => resolveMock(...a),
}));

const findMany = jest.fn();
const queryRaw = jest.fn();
const findFirst = jest.fn();
const blocks = jest.fn();
jest.mock('@/app-layer/usecases/ortho-imagery', () => ({ fetchOrthoBlocks: (...a: unknown[]) => blocks(...a) }));
jest.mock('@/lib/prisma', () => ({
    prisma: {
        cadastreLookupParcel: {
            findMany: (...a: unknown[]) => findMany(...a),
            findFirst: (...a: unknown[]) => findFirst(...a),
        },
        $queryRaw: (...a: unknown[]) => queryRaw(...a),
    },
}));

import { listCadastreParcelsWithin, searchCadastreByPrefix } from '@/app-layer/usecases/cadastre-search';
import { PARTIAL_SEARCH_MAX } from '@/lib/cadastre/search-prefix';
import type { RequestContext } from '@/app-layer/types';

const ctx = { tenantId: 't1', userId: 'u1' } as unknown as RequestContext;

function settlement(kind: 'fresh' | 'absent' | 'pending' | 'unavailable') {
    return {
        fresh: kind === 'fresh' ? new Map([['20688', {}]]) : new Map(),
        absent: kind === 'absent' ? new Set(['20688']) : new Set(),
        pending: kind === 'pending' ? new Set(['20688']) : new Set(),
        unavailable: kind === 'unavailable' ? new Map([['20688', 'recent-failure']]) : new Map(),
    };
}

beforeEach(() => {
    jest.resetAllMocks();
    findFirst.mockResolvedValue(null);
    mockEnv.CADASTRE_OPENDATA_INDEX_URL = 'https://kais.example.test';
});

it('answers unconfigured without reading anything', async () => {
    delete mockEnv.CADASTRE_OPENDATA_INDEX_URL;
    expect(await searchCadastreByPrefix(ctx, '20688.13')).toMatchObject({ configured: false, features: [] });
    expect(resolveMock).not.toHaveBeenCalled();
});

it.each([
    ['pending', 'pending'],
    ['unavailable', 'unavailable'],
    ['absent', 'noSettlement'],
] as const)('a settlement that is %s answers %s and reads no rows', async (kind, state) => {
    resolveMock.mockResolvedValue(settlement(kind));
    const out = await searchCadastreByPrefix(ctx, '20688.13');
    expect(out).toMatchObject({ configured: true, state, features: [], truncated: false });
    expect(findMany).not.toHaveBeenCalled();
    expect(queryRaw).not.toHaveBeenCalled();
    // The settlement asked about is the prefix's first five digits.
    expect(resolveMock.mock.calls[0][1]).toEqual(['20688']);
});

it('searches the settlement by starts-with, and is ok with nothing found', async () => {
    resolveMock.mockResolvedValue(settlement('fresh'));
    queryRaw.mockResolvedValueOnce([]);
    const out = await searchCadastreByPrefix(ctx, '20688.13');
    expect(out).toMatchObject({ state: 'ok', features: [], truncated: false });
    const [sql, ...values] = queryRaw.mock.calls[0];
    expect(sql.join('?')).toMatch(/"ekatte" = \? AND starts_with\("cadastralId", \?\)[\s\S]*LIMIT \?/);
    expect(values).toEqual(['20688', '20688.13', PARTIAL_SEARCH_MAX + 1]);
});

it('a whole settlement is cut by the database: one page of ids, one page of outlines', async () => {
    resolveMock.mockResolvedValue(settlement('fresh'));
    queryRaw.mockResolvedValueOnce(
        Array.from({ length: PARTIAL_SEARCH_MAX + 1 }, (_, i) => ({ cadastralId: `20688.1.${i + 1}` })),
    );
    findMany.mockResolvedValueOnce([]);
    const out = await searchCadastreByPrefix(ctx, '20688');
    expect(out.truncated).toBe(true);
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany.mock.calls[0][0].where.cadastralId.in).toHaveLength(PARTIAL_SEARCH_MAX);
});

it('a settlement whose copy is old answers from it while the new one downloads', async () => {
    for (const kind of ['pending', 'unavailable'] as const) {
        resolveMock.mockResolvedValue(settlement(kind));
        findFirst.mockResolvedValue({ id: 'row' });
        queryRaw.mockResolvedValueOnce([]);
        expect(await searchCadastreByPrefix(ctx, '20688.13')).toMatchObject({ state: 'ok' });
    }
});

/*
 * «Имоти тук» (agrent-ios#806): a piece of the map, with no block's number.
 * Reported broken by the owner on 2026-12-25. Production held 7 settlements
 * of about five thousand, so anywhere else it said «no parcels here», and over
 * three of the seven, whose copies were past two weeks, «the cadastre does
 * not respond».
 */
describe('the parcels in a piece of the map', () => {
    const outline = {
        type: 'Polygon' as const,
        coordinates: [[[24.4, 43.1], [24.41, 43.1], [24.41, 43.11], [24.4, 43.11], [24.4, 43.1]]],
    };
    type Kind = 'fresh' | 'absent' | 'pending' | 'unavailable';
    const states = (kinds: Record<string, Kind>) => {
        const of = (kind: Kind) => Object.keys(kinds).filter((e) => kinds[e] === kind);
        resolveMock.mockResolvedValue({
            fresh: new Map(of('fresh').map((e) => [e, {}])),
            absent: new Set(of('absent')),
            pending: new Set(of('pending')),
            unavailable: new Map(of('unavailable').map((e) => [e, 'recent-failure'])),
        });
    };
    /** What the index holds under the outline, then the parcels it finds there. */
    const index = (held: string[], found: string[] = []) => {
        queryRaw.mockResolvedValueOnce(held.map((ekatte) => ({ ekatte })));
        queryRaw.mockResolvedValueOnce(found.map((cadastralId) => ({
            cadastralId, ekatte: cadastralId.slice(0, 5), nusetype: null, geometry: outline,
        })));
    };
    const filedUnder = (...ids: string[]) => blocks.mockResolvedValue({ year: 2025, truncated: false, features: ids.map((id) => ({ id })) });
    const here = (hint: string | null = null) => listCadastreParcelsWithin(ctx, outline, hint);
    const numbers = (out: Awaited<ReturnType<typeof here>>) => ('features' in out ? out.features.map((f) => f.properties.upi) : null);

    it('a settlement nobody has loaded is found by the blocks there, and its download starts', async () => {
        index([]);
        filedUnder('75054-12', '20688-3', '75054-13', 'odd');
        states({ 75054: 'pending', 20688: 'pending' });
        expect(await here()).toMatchObject({ configured: true, state: 'pending', features: [] });
        expect(resolveMock.mock.calls[0][1]).toEqual(['75054', '20688']);
        // The box as the blocks' reader takes it, by name: a list of four
        // numbers there fails quietly, and no block is ever found.
        expect(blocks).toHaveBeenCalledWith(ctx, { west: 24.4, south: 43.1, east: 24.41, north: 43.11 });
    });

    it('once it is loaded, its parcels are the answer', async () => {
        index(['75054'], ['75054.1.10', '75054.1.2']);
        filedUnder('75054-12');
        states({ 75054: 'fresh' });
        const out = await here();
        expect(out).toMatchObject({ state: 'ok' });
        expect(numbers(out)).toEqual(['75054.1.2', '75054.1.10']);
    });

    it.each(['pending', 'unavailable'] as const)('an old copy is read as it is while the new one is %s', async (kind) => {
        index(['24236'], ['24236.1.1']);
        filedUnder('24236-608');
        states({ 24236: kind });
        const out = await here();
        expect(out).toMatchObject({ state: 'ok' });
        expect(numbers(out)).toEqual(['24236.1.1']);
    });

    it('a neighbour at the edge does not answer for a place still loading', async () => {
        index(['20688'], ['20688.1.1']);
        filedUnder('75054-1', '75054-2', '20688-3');
        states({ 75054: 'pending', 20688: 'fresh' });
        expect(await here()).toMatchObject({ state: 'pending', features: [] });
    });

    it('nothing found is not «no parcels» when the place itself could not be read', async () => {
        index(['20688'], []);
        filedUnder('75054-1');
        states({ 75054: 'unavailable', 20688: 'fresh' });
        expect(await here()).toMatchObject({ state: 'unavailable' });
    });

    it('where there are no blocks, or the Ministry does not answer, the index alone is asked', async () => {
        filedUnder();
        queryRaw.mockResolvedValueOnce([]);
        expect(await here()).toMatchObject({ state: 'noSettlement' });
        expect(resolveMock).not.toHaveBeenCalled();

        blocks.mockRejectedValue(new Error('down'));
        index(['20688'], ['20688.1.1']);
        states({ 20688: 'fresh' });
        expect(numbers(await here())).toEqual(['20688.1.1']);
    });

    it('a block tapped by its number asks the Ministry nothing', async () => {
        index(['15655'], ['15655.3.1']);
        states({ 24236: 'pending', 15655: 'fresh' });
        expect(numbers(await here('24236'))).toEqual(['15655.3.1']);
        expect(blocks).not.toHaveBeenCalled();
    });
});
