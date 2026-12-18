/**
 * «Наклон на улица» usecase (#3597): readers only; a busy geocoder is
 * 429 GEOCODER_BUSY rather than «nothing found»; an unknown street is
 * STREET_NOT_FOUND; a place with no elevation tile answers `available: false`
 * with the street still there to draw.
 */
import { makeRequestContext } from '../helpers/make-context';
import { findStreets, streetSlope } from '@/app-layer/usecases/street-slope';
import type { FetchJson } from '@/lib/geocoding/nominatim';

const ctx = makeRequestContext('READER', { tenantId: 't-1', userId: 'u-1' });
const road = { osm_type: 'way', osm_id: 9, category: 'highway', name: 'Морска', display_name: 'Морска, Някъде', lat: '0.5', lon: '0.5',
    geojson: { type: 'LineString', coordinates: [[0.5, 0.5], [0.501, 0.5005]] } };
const json = (rows: unknown[], status = 200): FetchJson => async () => ({ ok: status < 400, status, json: async () => rows });

jest.setTimeout(20_000);

describe('street slope usecase', () => {
    it('a busy Nominatim is 429 GEOCODER_BUSY', async () => {
        await expect(findStreets(ctx, 'Морска', 'bg', { fetchJson: json([], 503) })).rejects.toMatchObject({ code: 'GEOCODER_BUSY', status: 429 });
    });

    it('lists streets without their lines, with the credit', async () => {
        const r = await findStreets(ctx, 'Морска', 'bg', { fetchJson: json([road]) });
        expect(r.streets).toEqual([{ osmId: 'W9', name: 'Морска', place: 'Морска, Някъде', center: [0.5, 0.5] }]);
        expect(r.attribution).toMatch(/OpenStreetMap/);
    });

    it('an unknown street is STREET_NOT_FOUND', async () => {
        await expect(streetSlope(ctx, 'W404', 'bg', { fetchJson: json([]) })).rejects.toMatchObject({ code: 'STREET_NOT_FOUND' });
    });

    it('no elevation tile: available false, the street still drawn', async () => {
        const fetchRange = async (url: string) => { throw new Error(`sentinel: ${url} answered 404 to a range request`); };
        const r = await streetSlope(ctx, 'W9', 'en', { fetchJson: json([road]), fetchRange });
        expect(r).toMatchObject({ available: false, reason: 'no-elevation', surfaceModel: true, osmId: 'W9' });
        expect(r.lines).toHaveLength(1);
    });
});
