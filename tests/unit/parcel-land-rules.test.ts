/**
 * «Какво важи» composes the three per-parcel answers (#3521): each input is
 * passed through untouched, and the farmer's own zone statement reaches the
 * rules. The rules themselves are tested in parcel-rules.test.ts.
 */
jest.mock('@/app-layer/usecases/nitrate-zone-coverage', () => ({ getParcelNitrateZoneCoverage: jest.fn() }));
jest.mock('@/app-layer/usecases/water-strips', () => ({ getParcelWaterStrips: jest.fn() }));
jest.mock('@/app-layer/usecases/parcel-slope', () => ({ getParcelSlope: jest.fn() }));

import { getParcelNitrateZoneCoverage } from '@/app-layer/usecases/nitrate-zone-coverage';
import { getParcelWaterStrips } from '@/app-layer/usecases/water-strips';
import { getParcelSlope } from '@/app-layer/usecases/parcel-slope';
import { getParcelLandRules } from '@/app-layer/usecases/parcel-land-rules';
import { makeRequestContext } from '../helpers/make-context';

const ctx = makeRequestContext('READER');
const zone = getParcelNitrateZoneCoverage as jest.Mock;
const water = getParcelWaterStrips as jest.Mock;
const slope = getParcelSlope as jest.Mock;

beforeEach(() => {
    zone.mockReset().mockResolvedValue({ status: 'inside', zoneNames: ['Северна Зона'], declaration: null });
    water.mockReset().mockResolvedValue({
        status: 'measured',
        nearest: [{ source: 'kkkr', kind: 'river', name: null, distanceM: 3.2 }],
        strips: [{ metres: 5, areaHa: 0.04 }, { metres: 10, areaHa: 0.16 }, { metres: 50, areaHa: 1.04 }],
        osmAttribution: false,
    });
    slope.mockReset().mockResolvedValue({
        status: 'measured', unknownReason: null, medianDeg: 4.6, medianPct: 8, lowConfidence: false,
        // Near Pleven: the programme's NORTH half.
        box: { west: 24.6, south: 43.4, east: 24.61, north: 43.41 },
    });
});

describe('getParcelLandRules', () => {
    it('combines the three answers into rules, keeping the inputs beside them', async () => {
        const r = await getParcelLandRules(ctx, 'p1');
        expect(r.waterStrip).toMatchObject({ applies: 'yes', metres: 10, areaHa: 0.16 });
        expect(r.nitrogenSlope).toEqual({ applies: 'yes', rule: 'anti-erosion' });
        expect(r.inputs).toMatchObject({
            zone: { status: 'inside', zoneNames: ['Северна Зона'] },
            slope: { medianPct: 8 },
            water: { nearest: { kind: 'river', distanceM: 3.2, source: 'kkkr' } },
        });
        expect(r.attribution.copernicus).toMatch(/COPERNICUS/);
        expect(r.attribution.osm).toBe(false);
    });

    it("works out the winter ban's half from the slope read's box", async () => {
        const r = await getParcelLandRules(ctx, 'p1');
        expect(r.nitrogenWinterBan).toMatchObject({ applies: 'yes', half: 'north' });
    });

    it('a pending elevation tile reaches the card as pending', async () => {
        slope.mockResolvedValue({
            status: 'unknown', unknownReason: 'elevation-pending', medianDeg: null, medianPct: null, lowConfidence: false,
            box: { west: 24.6, south: 43.4, east: 24.61, north: 43.41 },
        });
        const r = await getParcelLandRules(ctx, 'p1');
        expect(r.inputs.slope.unknownReason).toBe('elevation-pending');
        // The half needs only the outline, so it survives a missing slope.
        expect(r.nitrogenWinterBan.half).toBe('north');
    });

    it("passes the farmer's statement through when the map cannot answer", async () => {
        zone.mockResolvedValue({ status: 'unknown', zoneNames: [], declaration: { inZone: false, declaredAt: 'x' } });
        const r = await getParcelLandRules(ctx, 'p1');
        expect(r).toMatchObject({ inZone: 'no', zoneBasis: 'statement' });
    });

    it('no slope: no Copernicus credit, and the strip waits on it', async () => {
        slope.mockResolvedValue({ status: 'unknown', medianDeg: null, medianPct: null, lowConfidence: false });
        const r = await getParcelLandRules(ctx, 'p1');
        expect(r.attribution.copernicus).toBeNull();
        expect(r.waterStrip).toMatchObject({ applies: 'unknown', pending: ['slope'] });
    });

    it('a refused parcel is refused here too', async () => {
        zone.mockRejectedValue(Object.assign(new Error('nf'), { code: 'PARCEL_NOT_FOUND' }));
        await expect(getParcelLandRules(ctx, 'p1')).rejects.toMatchObject({ code: 'PARCEL_NOT_FOUND' });
    });
});
