/**
 * Partial-number search (#3424): what a typed prefix is taken as, the order
 * answers come in, and the ФБ search against the Ministry's WFS.
 *
 * The defect this exists for: a ФБ number typed into the orthophoto map's
 * search («20688-1365») was rewritten to dots and read as a cadastral number
 * one part short, so it found nothing. The two numberings are told apart by
 * their separator and must never be turned into each other — hence the
 * cross cases below, each kind refused by the other's parser.
 */
const assertFlagMock = jest.fn();
const sourceMock = jest.fn();

jest.mock('@/lib/feature-flags', () => ({
    __esModule: true,
    assertFeatureEnabled: (...a: unknown[]) => assertFlagMock(...a),
}));

jest.mock('@/lib/geo/ortho-source', () => {
    const actual = jest.requireActual('@/lib/geo/ortho-source') as typeof import('@/lib/geo/ortho-source');
    return { ...actual, resolveOrthoSource: () => sourceMock() };
});

const store = new Map<string, string>();
const redisDouble = {
    get: jest.fn(async (k: string) => store.get(k) ?? null),
    set: jest.fn(async (k: string, v: string) => {
        store.set(k, v);
        return 'OK';
    }),
};
jest.mock('@/lib/redis', () => ({ __esModule: true, getRedis: () => redisDouble, getCacheRedis: () => redisDouble }));

import { compareNumberParts, parseBlockPrefix, parseCadastrePrefix, PARTIAL_SEARCH_MAX } from '@/lib/cadastre/search-prefix';
import { buildOrthoBlockSearchUrl } from '@/lib/geo/ortho-source';
import { searchOrthoBlocks } from '@/app-layer/usecases/ortho-imagery';
import { fieldSettlement } from '@/app-layer/usecases/cadastre-search';
import type { RequestContext } from '@/app-layer/types';

const ctx = { tenantId: 't1', userId: 'u1' } as unknown as RequestContext;
const NOW = new Date('2026-12-07T10:00:00Z');

describe('parseCadastrePrefix', () => {
    it.each([
        ['20688', '20688'],
        ['20688.', '20688.'],
        ['20688.13', '20688.13'],
        ['20688.13.', '20688.13.'],
        ['20688.13.2', '20688.13.2'],
        [' 20688 . 13 ', '20688.13'],
        ['20688．13', '20688.13'],
        ['00134.1', '00134.1'],
    ])('takes %j as %j', (raw, want) => {
        expect(parseCadastrePrefix(raw)).toBe(want);
    });

    it.each(['', '2068', '20688-13', '20688.13.2.1', '13.25', 'нива', '20688.a', '020688.1'])('refuses %j', (raw) => {
        expect(parseCadastrePrefix(raw)).toBeNull();
    });

    it('refuses no value at all', () => {
        expect(parseCadastrePrefix(null)).toBeNull();
        expect(parseCadastrePrefix(undefined)).toBeNull();
    });
});

describe('parseBlockPrefix', () => {
    it.each([
        ['20688-', '20688-'],
        ['20688-136', '20688-136'],
        [' 20688 - 1365 ', '20688-1365'],
    ])('takes %j as %j', (raw, want) => {
        expect(parseBlockPrefix(raw)).toBe(want);
    });

    // The cross case first: a dotted number is never a ФБ.
    it.each(['20688.1365', '20688', '20688-13-1', '2068-1', '20688-a', ''])('refuses %j', (raw) => {
        expect(parseBlockPrefix(raw)).toBeNull();
    });
});

describe('compareNumberParts', () => {
    it('orders part by part, numerically', () => {
        const ids = ['20688.13.10', '20688.13.2', '20688.2.1', '20688.13.2.1', '20688.13'];
        expect([...ids].sort(compareNumberParts)).toEqual([
            '20688.2.1',
            '20688.13',
            '20688.13.2',
            '20688.13.2.1',
            '20688.13.10',
        ]);
        expect(['20688-10', '20688-9', '20688-136'].sort(compareNumberParts)).toEqual([
            '20688-9',
            '20688-10',
            '20688-136',
        ]);
    });

    it('keeps leading zeros apart, so the order is total', () => {
        expect(compareNumberParts('00134.01.1', '00134.1.1')).not.toBe(0);
        expect(compareNumberParts('00134.1.1', '00134.1.1')).toBe(0);
    });
});

describe('fieldSettlement', () => {
    it('reads the parcel’s ekatte first, then its cadastral number, then a numbered name', () => {
        expect(fieldSettlement({ ekatte: '11111', cadastralId: '22222.1.1', name: '33333.1' })).toBe('11111');
        expect(fieldSettlement({ ekatte: null, cadastralId: '22222.1.1', name: '33333.1' })).toBe('22222');
        expect(fieldSettlement({ ekatte: null, cadastralId: null, name: '20688.13' })).toBe('20688');
        expect(fieldSettlement({ ekatte: null, cadastralId: null, name: '15655-19' })).toBe('15655');
    });

    it('takes no settlement from a name that does not start with one', () => {
        expect(fieldSettlement({ ekatte: null, cadastralId: null, name: 'North block' })).toBeNull();
        expect(fieldSettlement({ ekatte: null, cadastralId: null, name: '123456.1' })).toBeNull();
        expect(fieldSettlement({ ekatte: null, cadastralId: null, name: '20688' })).toBeNull();
    });
});

describe('buildOrthoBlockSearchUrl', () => {
    it('asks for PHBIDENT starting with the prefix, sorted, capped', () => {
        const url = new URL(buildOrthoBlockSearchUrl('https://wfs.example.test/ows', 2025, '20688-136', 51));
        const q = url.searchParams;
        expect(q.get('typeNames')).toBe('VectorData:Physical_Blocks_2025');
        expect(q.get('count')).toBe('51');
        expect(q.get('sortBy')).toBe('PHBIDENT ASC');
        expect(q.get('srsName')).toBe('urn:ogc:def:crs:EPSG::4326');
        expect(q.get('FILTER')).toContain('<fes:ValueReference>PHBIDENT</fes:ValueReference>');
        expect(q.get('FILTER')).toContain('<fes:Literal>20688-136*</fes:Literal>');
    });

    it('refuses anything but a ФБ prefix rather than put it in a filter', () => {
        expect(() => buildOrthoBlockSearchUrl('https://x.test', 2025, "20688-1*' OR 1=1", 51)).toThrow();
        expect(() => buildOrthoBlockSearchUrl('https://x.test', 2025, '20688.13', 51)).toThrow();
    });
});

describe('searchOrthoBlocks', () => {
    const feature = (id: string) => ({
        type: 'Feature',
        properties: { PHBIDENT: id, USAGEBUL: 'Обработваеми земи', USAGECODE: '010' },
        geometry: { type: 'MultiPolygon', coordinates: [[[[24.3, 43.1], [24.31, 43.1], [24.31, 43.11], [24.3, 43.1]]]] },
    });
    const json = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

    beforeEach(() => {
        store.clear();
        jest.clearAllMocks();
        assertFlagMock.mockResolvedValue(undefined);
        sourceMock.mockReturnValue({ url: 'https://wfs.example.test/ows' });
    });

    const yearOf = (url: string) => Number(new URL(url).searchParams.get('typeNames')?.slice(-4));

    it('skips a year the Ministry refuses, answers from the next, in numeric order', async () => {
        const asked: number[] = [];
        const fetchImpl = jest.fn(async (url: string) => {
            asked.push(yearOf(url));
            if (yearOf(url) === 2026) return new Response('<ExceptionReport/>', { status: 400 });
            return json({ features: [feature('20688-1360'), feature('20688-136'), feature('20688-1365')] });
        }) as unknown as typeof fetch;

        const out = await searchOrthoBlocks(ctx, '20688-136', { fetchImpl, now: NOW });
        expect(asked).toEqual([2026, 2025]);
        expect(out).toMatchObject({ year: 2025, truncated: false, unavailable: false });
        expect(out.features.map((f) => f.id)).toEqual(['20688-136', '20688-1360', '20688-1365']);
    });

    it('stops at the first layer that answers, even with nothing: no older numbering mixed in', async () => {
        const fetchImpl = jest.fn(async (url: string) =>
            yearOf(url) === 2025 ? json({ features: [] }) : new Response('', { status: 400 }),
        ) as unknown as typeof fetch;
        const out = await searchOrthoBlocks(ctx, '20688-99999', { fetchImpl, now: NOW });
        expect(out).toMatchObject({ year: 2025, features: [], unavailable: false });
        expect((fetchImpl as jest.Mock).mock.calls.map(([u]) => yearOf(u as string))).toEqual([2026, 2025]);
    });

    it('says truncated when more matched than are sent', async () => {
        const many = Array.from({ length: PARTIAL_SEARCH_MAX + 1 }, (_, i) => feature(`20688-${i + 1}`));
        const fetchImpl = jest.fn(async () => json({ features: many })) as unknown as typeof fetch;
        const out = await searchOrthoBlocks(ctx, '20688-', { fetchImpl, now: NOW });
        expect(out.truncated).toBe(true);
        expect(out.features).toHaveLength(PARTIAL_SEARCH_MAX);
    });

    it('is unavailable — never empty — when no layer answers, and does not remember it', async () => {
        const fetchImpl = jest.fn(async () => new Response('', { status: 503 })) as unknown as typeof fetch;
        const out = await searchOrthoBlocks(ctx, '20688-136', { fetchImpl, now: NOW });
        expect(out).toMatchObject({ unavailable: true, year: null, features: [] });
        expect(redisDouble.set).not.toHaveBeenCalled();
    });

    it('answers a repeated search from the cache', async () => {
        const fetchImpl = jest.fn(async () => json({ features: [feature('20688-136')] })) as unknown as typeof fetch;
        await searchOrthoBlocks(ctx, '20688-136', { fetchImpl, now: NOW });
        const calls = (fetchImpl as jest.Mock).mock.calls.length;
        expect(calls).toBeGreaterThan(0); // positive control: the first one asked
        const again = await searchOrthoBlocks(ctx, '20688-136', { fetchImpl, now: NOW });
        expect((fetchImpl as jest.Mock).mock.calls.length).toBe(calls);
        expect(again.features.map((f) => f.id)).toEqual(['20688-136']);
    });

    it('drops a feature whose number does not start with the prefix', async () => {
        const fetchImpl = jest.fn(async () => json({ features: [feature('20688-136'), feature('20689-1')] })) as unknown as typeof fetch;
        const out = await searchOrthoBlocks(ctx, '20688-136', { fetchImpl, now: NOW });
        expect(out.features.map((f) => f.id)).toEqual(['20688-136']);
    });
});
