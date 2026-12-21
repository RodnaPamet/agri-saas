/**
 * The street search's cache (#3597): a search that found streets is kept for
 * a week; one that found NONE for an hour, so a street added to OpenStreetMap
 * after a miss is findable the same day (owner's «Софийска, Ловеч», 2026-12-19).
 */
const store = new Map<string, { value: string; ex: number }>();
jest.mock('@/lib/redis', () => {
    const client = () => ({
        get: async (k: string) => store.get(k)?.value ?? null,
        set: async (k: string, v: string, ...args: unknown[]) => {
            if (args[0] === 'EX') store.set(k, { value: v, ex: Number(args[1]) });
            return 'OK';
        },
    });
    return { getRedis: client, getCacheRedis: client };
});

import { EMPTY_CACHE_SECONDS, searchStreets, type FetchJson } from '@/lib/geocoding/nominatim';

const line = { type: 'LineString', coordinates: [[23.33, 42.69], [23.331, 42.691]] };
const road = { osm_type: 'way', osm_id: 1, category: 'highway', name: 'Шипка', display_name: 'Шипка, София', lat: '42.69', lon: '23.33', geojson: line };
const answering = (rows: unknown[]): FetchJson => async () => ({ ok: true, status: 200, json: async () => rows });

beforeEach(() => store.clear());

it('keeps a found street for a week', async () => {
    await searchStreets('Шипка, София', 'bg', answering([road]));
    expect(store.get('nominatim:search:v1:bg:шипка, софия')?.ex).toBe(7 * 24 * 3600);
});

it('keeps a miss for an hour only', async () => {
    await searchStreets('Софийска, Ловеч', 'bg', answering([]));
    expect(store.get('nominatim:search:v1:bg:софийска, ловеч')?.ex).toBe(EMPTY_CACHE_SECONDS);
    expect(EMPTY_CACHE_SECONDS).toBe(3600);
});
