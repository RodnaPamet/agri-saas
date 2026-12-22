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
jest.mock('@/lib/prisma', () => ({
    prisma: {
        cadastreLookupParcel: { findMany: (...a: unknown[]) => findMany(...a) },
        $queryRaw: (...a: unknown[]) => queryRaw(...a),
    },
}));

import { searchCadastreByPrefix } from '@/app-layer/usecases/cadastre-search';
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
    jest.clearAllMocks();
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
