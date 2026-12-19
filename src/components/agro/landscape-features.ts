/**
 * A parcel's ДЗЕС 8 landscape features (#3576) as the web shows them: the
 * read, the map overlay and which feature can be redrawn. Shared by the map
 * and the sheet so the two never show different sets.
 */
import type { FeatureCollection, MultiPolygon, Polygon } from 'geojson';

/** `LOW_SCRUB` (#3584) is not a ДЗЕС 8 feature: an area to check, from the NDVI months. */
export type LandscapeKind = 'SINGLE_TREE' | 'TREE_ROW' | 'TREE_GROUP' | 'HEDGEROW' | 'LOW_SCRUB' | 'GREEN_PART';

export interface LandscapeFeatureView {
    id: string;
    kind: LandscapeKind;
    status: 'SUGGESTED' | 'CONFIRMED';
    geometry: MultiPolygon;
    areaM2: number;
    lengthM: number;
    widthM: number;
    maxHeightM: number;
    imageryDate: string | null;
    source: string;
    /** The 12-month Sentinel-2 check (#3583); null until a summer is stored. */
    satelliteCheck?: 'PRESENT' | 'CLEARED_SUSPECT' | 'TOO_SMALL' | 'NO_DATA' | null;
}

export interface ParcelLandscapeFeatures {
    parcelId: string;
    scannedAt: string | null;
    scanPending: boolean;
    features: LandscapeFeatureView[];
    woodlandM2: number;
    noCutting: { from: string; to: string };
    attribution: string;
}

export const landscapeFeaturesPath = (parcelId: string) => `/agro/parcels/${parcelId}/landscape-features`;
export const landscapeFeaturePath = (featureId: string) => `/agro/landscape-features/${featureId}`;

/** The features as one collection for the map, minus any the sheet has hidden. */
export function landscapeOverlay(
    data: ParcelLandscapeFeatures | null | undefined,
    hidden: ReadonlySet<string> = new Set(),
): FeatureCollection<MultiPolygon, { status: string; kind: string }> | null {
    if (!data || data.features.length === 0) return null;
    return {
        type: 'FeatureCollection',
        features: data.features
            .filter((f) => !hidden.has(f.id))
            .map((f) => ({ type: 'Feature', properties: { status: f.status, kind: f.kind }, geometry: f.geometry })),
    };
}

/**
 * The outline the map can make editable: a feature of ONE part, as a Polygon.
 * A multi-part feature is not vertex-editable (the same limit parcels have).
 */
export function editablePolygon(f: LandscapeFeatureView): Polygon | null {
    if (f.geometry.coordinates.length !== 1) return null;
    return { type: 'Polygon', coordinates: f.geometry.coordinates[0]! };
}
