/**
 * The cadastre boundary OVERLAY — pure half (#3325). No I/O, no env.
 *
 * The overlay answers "every official КККР parcel touching this map extent",
 * from the same КАИС OpenData index the lookup by identifier reads. Its old
 * source — the АГКК ArcGIS layer behind `CADASTRE_PARCELS_URL` — answers 403
 * Forbidden to every query from production, and the proxy route turned that
 * into an empty `200` FeatureCollection: a confident claim that the viewport
 * holds no cadastral parcels. Nothing reported it, because an empty map looks
 * like an area with nothing in it.
 *
 * So the states here are deliberately NOT collapsed into "features, or
 * nothing". Four things can be true of an extent and they want different
 * sentences on screen:
 *
 *   · parcels, drawn;
 *   · NO COVERAGE — the farm has no field on this part of the map, so there is
 *     no settlement to index (see `tenantParcelSettlementsInViewportSql` for
 *     why coverage is defined that way);
 *   · PENDING — a settlement's archive is being fetched or indexed; ask again;
 *   · UNAVAILABLE — something stopped an answer. Never "no parcels".
 *
 * `pending` and `unavailable` are booleans beside `features`, not a single
 * enum, for the reason the lookup's are: one settlement failing says nothing
 * about another, so a viewport spanning two can legitimately draw one and
 * report the other.
 *
 * @module lib/cadastre/viewport-overlay
 */
import type { CadastreLookupFeature } from '@/lib/dto/cadastre-lookup.dto';
import { readIndexedGeometry, type LookupIndexRow } from '@/lib/cadastre/lookup-index';

/**
 * Settlements one viewport may pull in. A viewport at the client's minimum
 * overlay zoom is roughly 2-5 km across, so a farm whose fields straddle a
 * boundary needs two or three; six is slack for a map panned along a seam
 * without letting one request queue an unbounded number of settlement
 * downloads. Over the cap the extra settlements are simply not considered —
 * they are reported as `settlementsOmitted`, not as absent parcels.
 */
export const CADASTRE_OVERLAY_MAX_SETTLEMENTS = 6;

/**
 * Features one viewport may return — the same cap the ArcGIS proxy sent as
 * `resultRecordCount`, kept so the payload the client has always coped with
 * does not change size. A settlement is ~1 800 parcels, so this binds only a
 * viewport covering several in full.
 */
export const CADASTRE_OVERLAY_MAX_FEATURES = 3000;

/** One indexed row as the overlay reads it — its id's settlement included. */
export interface OverlayIndexRow extends LookupIndexRow {
    ekatte: string;
}

export interface OverlayFeatures {
    features: CadastreLookupFeature[];
    /** Rows whose stored outline is not a usable polygon — reported, not drawn. */
    unusable: number;
}

/**
 * Map indexed rows to GeoJSON features, dropping any whose stored outline does
 * not validate against the published geometry schema.
 *
 * A dropped row is COUNTED rather than swallowed, and the usecase reports a
 * non-zero count as `unavailable`. The lookup makes the same call for the same
 * reason: the archive HAS that parcel, so leaving it silently out of the answer
 * would be this overlay deciding the cadastre is empty there.
 *
 * `upi` comes from the row's own `cadastralId`, which is the opposite of
 * `answerFromIndex` — there the id is the one the caller asked for, because a
 * lookup must echo the question. Here nobody asked a question, so the identity
 * can only come from storage.
 */
export function overlayFeaturesFromRows(rows: readonly OverlayIndexRow[]): OverlayFeatures {
    const features: CadastreLookupFeature[] = [];
    let unusable = 0;
    for (const row of rows) {
        const geometry = readIndexedGeometry(row.geometry);
        if (!geometry) {
            unusable++;
            continue;
        }
        features.push({
            type: 'Feature',
            geometry,
            properties: { upi: row.cadastralId, ekatte: row.ekatte, nusetype: row.nusetype },
        });
    }
    return { features, unusable };
}
