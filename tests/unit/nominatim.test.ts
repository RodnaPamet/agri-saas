/**
 * The street search client (#3597): roads only, a Bulgarian «улица» retried
 * without the word, an identifying User-Agent, and a busy or failing
 * Nominatim answered as GeocoderBusyError rather than as an empty result.
 */
import { GeocoderBusyError, lookupStreet, searchStreets, toCandidate, withoutStreetWord, type FetchJson } from '@/lib/geocoding/nominatim';

const line = { type: 'LineString', coordinates: [[23.33, 42.69], [23.331, 42.691]] };
const road = (id: number, name: string) => ({ osm_type: 'way', osm_id: id, category: 'highway', name, display_name: `${name}, София`, lat: '42.69', lon: '23.33', geojson: line });

function fake(answers: unknown[][], status = 200) {
    const calls: Array<{ url: string; ua: string }> = [];
    const fn: FetchJson = async (url, init) => {
        calls.push({ url, ua: init.headers['User-Agent']! });
        const body = answers.shift() ?? [];
        return { ok: status < 400, status, json: async () => body };
    };
    return { fn, calls };
}

jest.setTimeout(20_000);

describe('toCandidate', () => {
    it('keeps a road with a line, and nothing else', () => {
        expect(toCandidate(road(7, 'Шипка'))).toMatchObject({ osmId: 'W7', name: 'Шипка', lines: [line.coordinates] });
        expect(toCandidate({ ...road(8, 'X'), category: 'place' })).toBeNull();
        expect(toCandidate({ ...road(9, 'X'), geojson: { type: 'Point', coordinates: [1, 2] } })).toBeNull();
    });
});

describe('searchStreets', () => {
    it('retries without «улица» when the first try finds no street — and sends a User-Agent', async () => {
        expect(withoutStreetWord('ул. Шипка, София')).toBe('Шипка, София');
        expect(withoutStreetWord('Шипка, София')).toBeNull();
        const f = fake([[], [road(1, 'Шипка')]]);
        const found = await searchStreets('улица Шипка, София', 'bg', f.fn);
        expect(found.map((c) => c.osmId)).toEqual(['W1']);
        expect(f.calls).toHaveLength(2);
        expect(decodeURIComponent(f.calls[1]!.url)).toContain('q=Шипка, София'.replace(/ /g, '+'));
        expect(f.calls[0]!.ua).toMatch(/^Agrent\//);
    });

    it('a busy Nominatim is GeocoderBusyError, never «nothing found»', async () => {
        await expect(searchStreets('Baldwin Street', 'en', fake([[]], 429).fn)).rejects.toBeInstanceOf(GeocoderBusyError);
    });

    it('lookup returns the street, or null for an id that is not one', async () => {
        expect((await lookupStreet('W5', 'bg', fake([[road(5, 'Оборище')]]).fn))?.name).toBe('Оборище');
        expect(await lookupStreet('W6', 'bg', fake([[]]).fn)).toBeNull();
    });
});
