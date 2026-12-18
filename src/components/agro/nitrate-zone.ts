/**
 * The client half of a parcel's nitrate-zone answer (#3525): its shape as the
 * route sends it, and the ONE wording of its headline. Shared by the parcel
 * page's card and the map's parcel sheet, so the two cannot word one answer
 * differently.
 */
import type { MultiPolygon, Polygon } from 'geojson';

export interface NitrateZoneCoverage {
    status: 'inside' | 'outside' | 'partial' | 'unknown';
    unknownReason: 'no-outline' | 'invalid-outline' | 'no-zone-data' | null;
    nearBoundary: boolean;
    outlineRepaired: boolean;
    insideAreaHa: number | null;
    insideShare: number | null;
    zoneNames: string[];
    /** Sent for `partial` and near-boundary answers only. */
    insideGeometry?: Polygon | MultiPolygon | null;
    designation: { orderRef: string; validUntil: string; expired: boolean } | null;
    declaration: { inZone: boolean; declaredAt: string } | null;
}

export const nitrateZonePath = (parcelId: string) => `/agro/parcels/${parcelId}/nitrate-zone`;

const UNKNOWN_KEY = {
    'no-outline': 'unknownNoOutline',
    'invalid-outline': 'unknownInvalidOutline',
    'no-zone-data': 'unknownNoZoneData',
} as const;

type Translate = (key: string, values?: Record<string, string | number>) => string;
/** Formats in the reader's locale, to at most `maxFractionDigits` places. */
type FormatNumber = (value: number, maxFractionDigits: number) => string;

/**
 * The headline and its first note, in the `ag.parcelHistory.nitrateZone`
 * namespace. `inZone` is true for inside and partial — the only answers that
 * are emphasised; `outside` is never drawn as a pass.
 */
export function nitrateZoneWords(
    t: Translate,
    formatNumber: FormatNumber,
    c: NitrateZoneCoverage,
): { headline: string; note: string; inZone: boolean } {
    switch (c.status) {
        case 'inside':
            return { headline: t('inside'), note: t('insideNote'), inZone: true };
        case 'outside':
            return { headline: t('outside'), note: t('outsideNote'), inZone: false };
        case 'partial':
            return {
                headline: t('partial', {
                    share: Math.round((c.insideShare ?? 0) * 100),
                    // The locale's own decimal mark: «1,48 ха» in Bulgarian.
                    ha: formatNumber(c.insideAreaHa ?? 0, 2),
                }),
                note: t('partialNote'),
                inZone: true,
            };
        default:
            return { headline: t(UNKNOWN_KEY[c.unknownReason ?? 'no-outline']), note: t('unknownHelp'), inZone: false };
    }
}

/**
 * The part in a zone, drawn for EVERY parcel that has one — wholly inside,
 * split, or a sliver at the line (owner, 2026-12-18). Drawing only split parcels
 * made a 99%-inside field orange and a 100%-inside neighbour plain.
 */
export function nitrateZoneOverlay(c: NitrateZoneCoverage | null | undefined): Polygon | MultiPolygon | null {
    if (!c || !(c.status === 'inside' || c.status === 'partial' || c.nearBoundary)) return null;
    return c.insideGeometry ?? null;
}
