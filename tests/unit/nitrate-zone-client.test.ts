/**
 * The shared client wording and overlay rule for a parcel's nitrate-zone
 * answer (#3529) — one spelling for the parcel page's card and the map sheet.
 */
import {
    nitrateZoneOverlay,
    nitrateZonePath,
    nitrateZoneWords,
    type NitrateZoneCoverage,
} from '@/components/agro/nitrate-zone';

const square = {
    type: 'Polygon' as const,
    coordinates: [[[25, 42], [25.001, 42], [25.001, 42.001], [25, 42.001], [25, 42]]],
};

function c(over: Partial<NitrateZoneCoverage> = {}): NitrateZoneCoverage {
    return {
        status: 'partial',
        unknownReason: null,
        nearBoundary: false,
        outlineRepaired: false,
        insideAreaHa: 1.48,
        insideShare: 0.4,
        zoneNames: ['Северна Зона'],
        insideGeometry: square,
        designation: null,
        declaration: null,
        ...over,
    };
}

const t = (key: string, values?: Record<string, string | number>) =>
    values ? `${key}:${JSON.stringify(values)}` : key;
const fmt = (v: number, digits: number) => v.toFixed(digits).replace('.', ',');

describe('nitrateZoneOverlay', () => {
    it('draws the inside part of a partial parcel', () => {
        expect(nitrateZoneOverlay(c())).toBe(square);
    });

    it('draws a sliver at the line too, so the farmer sees why it was flagged', () => {
        expect(nitrateZoneOverlay(c({ status: 'outside', nearBoundary: true }))).toBe(square);
    });

    it('draws a parcel wholly inside as well — every zone parcel looks the same', () => {
        expect(nitrateZoneOverlay(c({ status: 'inside', insideShare: 1 }))).toBe(square);
    });

    it('draws nothing for a parcel outside, or unknown', () => {
        expect(nitrateZoneOverlay(c({ status: 'outside', insideGeometry: null }))).toBeNull();
        expect(nitrateZoneOverlay(c({ status: 'unknown', insideGeometry: null }))).toBeNull();
        expect(nitrateZoneOverlay(null)).toBeNull();
    });

    it('draws nothing when the server sent no geometry', () => {
        expect(nitrateZoneOverlay(c({ insideGeometry: null }))).toBeNull();
    });
});

describe('nitrateZoneWords', () => {
    it('partial passes the share and the locale-formatted area', () => {
        const w = nitrateZoneWords(t, fmt, c());
        expect(w.inZone).toBe(true);
        expect(w.headline).toBe('partial:{"share":40,"ha":"1,48"}');
    });

    it('outside is not in a zone and is never emphasised', () => {
        expect(nitrateZoneWords(t, fmt, c({ status: 'outside' }))).toMatchObject({ headline: 'outside', inZone: false });
    });

    it('unknown names its reason', () => {
        expect(nitrateZoneWords(t, fmt, c({ status: 'unknown', unknownReason: 'no-zone-data' })).headline).toBe('unknownNoZoneData');
    });

    it('builds the parcel route', () => {
        expect(nitrateZonePath('p1')).toBe('/agro/parcels/p1/nitrate-zone');
    });
});
