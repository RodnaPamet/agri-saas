/**
 * «Наклон на улица» (#3597; owner 2026-12-18): search a street anywhere in
 * the world and read how steep it is ALONG its length, in % and in degrees.
 *
 * The street comes from OpenStreetMap (Nominatim), the heights from
 * Copernicus GLO-30 read straight off AWS — nothing about the farm is read
 * or written, so the authorisation is being a reader of the farm whose
 * «Карта» the search sits on — and, for now, that farm being the platform
 * farm (owner 2026-12-19: "gate the street slope page to the platform farm
 * only"); every other farm gets a 404, and neither client shows the button.
 */
import type { RequestContext } from '../types';
import { assertCanRead } from '../policies/common';
import { assertPlatformFarm } from '@/lib/auth/platform-support';
import { codedClientError, codedNotFound } from '@/lib/errors/types';
import { httpRange } from '@/lib/imagery/http';
import type { RangeFetch } from '@/lib/imagery/cog-window';
import { GeocoderBusyError, lookupStreet, OSM_ATTRIBUTION, searchStreets, type FetchJson } from '@/lib/geocoding/nominatim';
import { DEM_ATTRIBUTION } from '@/lib/terrain/dem-tiles';
import { haversineM, NoElevationError, streetProfile, STRETCH_M, type StreetProfile } from '@/lib/terrain/street-profile';

export interface StreetSlopeDeps {
    fetchJson?: FetchJson;
    fetchRange?: RangeFetch;
}

export interface StreetSearchResult {
    streets: Array<{ osmId: string; name: string; place: string; center: [number, number] }>;
    attribution: string;
}

const busy = () => codedClientError(429, 'GEOCODER_BUSY', 'The street search is busy; try again in a few seconds.');

export async function findStreets(ctx: RequestContext, q: string, lang: string, deps: StreetSlopeDeps = {}): Promise<StreetSearchResult> {
    assertCanRead(ctx);
    // The platform farm only, for now (owner 2026-12-19).
    assertPlatformFarm(ctx);
    try {
        const found = await searchStreets(q, lang, deps.fetchJson);
        return {
            streets: found.map((c) => ({ osmId: c.osmId, name: c.name, place: c.place, center: c.center })),
            attribution: OSM_ATTRIBUTION,
        };
    } catch (err) {
        if (err instanceof GeocoderBusyError) throw busy();
        throw err;
    }
}

export type StreetSlopeResult = {
    osmId: string;
    name: string;
    place: string;
    /** Every part of the street, to draw. */
    lines: Array<Array<[number, number]>>;
    /** The steepest stretch is measured over this many metres. */
    stretchM: number;
    /**
     * GLO-30 is a SURFACE model — roofs and trees are in it — so in a town
     * the figures are approximate. Always true; the client always says so.
     */
    surfaceModel: true;
    attribution: { street: string; elevation: string };
} & (
    | ({ available: true } & StreetProfile)
    | { available: false; reason: 'no-elevation' }
);

/** The longest part of a street split in OSM: one way can be several lines. */
function longest(lines: Array<Array<[number, number]>>): Array<[number, number]> {
    const len = (l: Array<[number, number]>) => l.slice(1).reduce((s, p, i) => s + haversineM(l[i]!, p), 0);
    return [...lines].sort((a, b) => len(b) - len(a))[0]!;
}

export async function streetSlope(ctx: RequestContext, osmId: string, lang: string, deps: StreetSlopeDeps = {}): Promise<StreetSlopeResult> {
    assertCanRead(ctx);
    // The platform farm only, for now (owner 2026-12-19).
    assertPlatformFarm(ctx);
    let street;
    try {
        street = await lookupStreet(osmId, lang, deps.fetchJson);
    } catch (err) {
        if (err instanceof GeocoderBusyError) throw busy();
        throw err;
    }
    if (!street) throw codedNotFound('STREET_NOT_FOUND', 'No street with that id.');
    const base = {
        osmId: street.osmId,
        name: street.name,
        place: street.place,
        lines: street.lines,
        stretchM: STRETCH_M,
        surfaceModel: true as const,
        attribution: { street: OSM_ATTRIBUTION, elevation: DEM_ATTRIBUTION },
    };
    try {
        const profile = await streetProfile(longest(street.lines), deps.fetchRange ?? httpRange);
        return { ...base, available: true, ...profile };
    } catch (err) {
        if (err instanceof NoElevationError) return { ...base, available: false, reason: 'no-elevation' };
        throw err;
    }
}
