/**
 * The cadastre boundary overlay for a map extent, from КАИС OpenData (#3325) —
 * behind `GET /api/t/{tenantSlug}/cadastre/parcels?bbox=`.
 *
 * The lookup by identifier (#3307) moved to КАИС OpenData when the АГКК ArcGIS
 * layer started refusing every query; this is the other half of that move. The
 * index is the same `CadastreLookupParcel` table, read by a different key: a
 * bounding box rather than an exact identifier.
 *
 * ## How an extent becomes a set of settlements
 *
 * КАИС publishes per SETTLEMENT, so something has to turn "this extent" into
 * ЕКАТТЕ codes, and Bulgaria's settlement boundaries are not in this
 * repository — there is no point-in-polygon to run. The answer used is the
 * tenant's OWN parcels inside the extent
 * (`tenantParcelKeysInViewportSql`), which makes the resolution the
 * authorisation too: a caller cannot name a settlement, so no sequence of
 * viewports can make this deployment index arbitrary parts of the country.
 *
 * The stated limit: pan to a region where the farm has no parcel and there is
 * no coverage to offer. That is `noCoverage`, reported separately from an empty
 * answer, because "we have nothing to draw here" and "there are no parcels
 * here" are different claims and only the first one is true.
 *
 * Reads a GLOBAL table with the global client for the index — there is no
 * tenant to bind (see `tests/guards/no-direct-prisma.test.ts`) — and a
 * tenant-scoped raw read for the settlements, where the `tenantId` equality IS
 * the scope, as in `locationParcelBoundsSql`. The route authenticates first.
 *
 * @module app-layer/usecases/cadastre-overlay
 */
import { prisma } from '@/lib/prisma';
import { logger } from '@/lib/observability/logger';
import { tenantParcelKeysInViewportSql } from '@/lib/db/geo';
import { fieldSettlement } from '@/app-layer/usecases/cadastre-search';
import { CADASTRE_LOOKUP_RETRY_AFTER_SECONDS } from '@/lib/cadastre/lookup-index';
import {
    CADASTRE_OVERLAY_MAX_FEATURES,
    CADASTRE_OVERLAY_MAX_SETTLEMENTS,
    overlayFeaturesFromRows,
} from '@/lib/cadastre/viewport-overlay';
import { resolveSettlementIndexes } from '@/app-layer/usecases/cadastre-settlement-index';
import { isCadastreLookupConfigured } from '@/app-layer/usecases/cadastre-lookup';
import type { Bbox } from '@/lib/geo/cadastre-parcels';
import type { CadastreLookupFeature } from '@/lib/dto/cadastre-lookup.dto';
import type { RequestContext } from '../types';

export interface CadastreOverlayOutcome {
    /** False when this deployment has no cadastre source (КАИС OpenData unset). */
    configured: boolean;
    /**
     * True when the farm has no parcel inside this extent, so there is no
     * settlement to draw from. NOT the same as an empty answer — see the
     * module docblock.
     */
    noCoverage: boolean;
    /** At least one settlement's index is being built. Ask again shortly. */
    pending: boolean;
    /**
     * At least one settlement could not be answered, or a stored outline is
     * unusable. The extent is NOT known to be empty.
     */
    unavailable: boolean;
    /** The feature cap was reached, so the answer may be cut short. */
    capped: boolean;
    /** Settlements past `CADASTRE_OVERLAY_MAX_SETTLEMENTS` that were not considered. */
    settlementsOmitted: number;
    /** Whole seconds before asking again; set exactly when `pending`. */
    retryAfterSeconds: number | null;
    features: CadastreLookupFeature[];
}

/**
 * Parcel rows one viewport read considers.
 *
 * A bound on the READ, not on coverage: several fields commonly lie in one
 * settlement, so this has to be comfortably above the settlement cap or a farm
 * with many small fields in one village would lose coverage it has. 200 is far
 * more than any viewport at the overlay's minimum zoom holds, and the
 * settlement cap below is what actually bounds the work.
 */
const MAX_VIEWPORT_PARCEL_ROWS = 200;

/** Nothing known, nothing drawn — the shape every early return starts from. */
function empty(overrides: Partial<CadastreOverlayOutcome>): CadastreOverlayOutcome {
    return {
        configured: true,
        noCoverage: false,
        pending: false,
        unavailable: false,
        capped: false,
        settlementsOmitted: 0,
        retryAfterSeconds: null,
        features: [],
        ...overrides,
    };
}

/**
 * The official parcel boundaries inside `bbox`. The caller has already
 * validated the extent (parsed, inside Bulgaria, within the span cap) and
 * authenticated.
 */
export async function cadastreParcelsInViewport(
    ctx: RequestContext,
    bbox: Bbox,
    now: number = Date.now(),
): Promise<CadastreOverlayOutcome> {
    if (!isCadastreLookupConfigured()) return empty({ configured: false });

    /**
     * The tenant's own parcels in the extent, as KEYS — then one settlement
     * each, through the SHARED derivation (#3422).
     *
     * This read used to ask the database for `DISTINCT ekatte` directly, and
     * measured on production the day the overlay shipped, every parcel on the
     * one farm with numbered fields stores `ekatte` NULL: the overlay answered
     * «no coverage» for every viewport. Those fields are NAMED after their
     * settlement and масив, which `fieldSettlement` already reads for the
     * per-field имоти list — so the fallback chain is shared rather than
     * spelled twice, and the two surfaces cannot disagree about which
     * settlement a field is in.
     *
     * The row cap is on PARCELS, not settlements, and is deliberately
     * generous: several fields commonly share one settlement, so capping rows
     * at the settlement limit would drop coverage a farm genuinely has. The
     * settlement cap is applied after the derivation, where it means what it
     * says.
     */
    const keys = await prisma.$queryRaw<Array<{ ekatte: string | null; cadastralId: string | null; name: string }>>(
        tenantParcelKeysInViewportSql(ctx.tenantId, bbox, MAX_VIEWPORT_PARCEL_ROWS),
    );
    const derived: string[] = [];
    for (const key of keys) {
        const ekatte = fieldSettlement({ ekatte: key.ekatte, cadastralId: key.cadastralId, name: key.name ?? '' });
        if (ekatte && !derived.includes(ekatte)) derived.push(ekatte);
    }
    derived.sort();
    const ekattes = derived.slice(0, CADASTRE_OVERLAY_MAX_SETTLEMENTS);
    const settlementsOmitted = derived.length - ekattes.length;
    if (ekattes.length === 0) return empty({ noCoverage: true });

    const settlements = await resolveSettlementIndexes(ctx, ekattes, now);
    const readable = [...settlements.fresh.keys()];

    const [west, south, east, north] = bbox;
    const rows =
        readable.length === 0
            ? []
            : await prisma.cadastreLookupParcel.findMany({
                  where: {
                      ekatte: { in: readable },
                      // Bbox overlap on the four derived columns
                      // (`lib/cadastre/parcel-bbox.ts`): a parcel is in when
                      // its box is not entirely on one side of the extent. A
                      // row with no box — no usable outline — has NULL in
                      // these columns and is excluded by the comparison, which
                      // is the same row the lookup answers `unavailable` for.
                      maxLon: { gte: west },
                      minLon: { lte: east },
                      maxLat: { gte: south },
                      minLat: { lte: north },
                  },
                  select: { cadastralId: true, ekatte: true, geometry: true, nusetype: true },
                  orderBy: { id: 'asc' },
                  take: CADASTRE_OVERLAY_MAX_FEATURES + 1,
              });
    const capped = rows.length > CADASTRE_OVERLAY_MAX_FEATURES;
    const { features, unusable } = overlayFeaturesFromRows(rows.slice(0, CADASTRE_OVERLAY_MAX_FEATURES));

    // `absent` is a DEFINITE answer — КАИС publishes no such settlement — so it
    // contributes to neither `pending` nor `unavailable`: it is a settlement
    // with genuinely no parcels to draw, which is the one case where drawing
    // nothing is the truth.
    const pending = settlements.pending.size > 0;
    const unavailable = settlements.unavailable.size > 0 || unusable > 0;

    if (unavailable) {
        // Counts and reasons only — an operator needs to know the overlay is
        // lying by omission, not which parcels.
        const reasons: Record<string, number> = {};
        for (const reason of settlements.unavailable.values()) reasons[reason] = (reasons[reason] ?? 0) + 1;
        logger.warn('cadastre.overlay_unavailable', {
            component: 'cadastre',
            tenantId: ctx.tenantId,
            settlements: settlements.unavailable.size,
            unusableOutlines: unusable,
            reasons,
        });
    }

    return {
        configured: true,
        noCoverage: false,
        pending,
        unavailable,
        capped,
        settlementsOmitted,
        retryAfterSeconds: pending ? CADASTRE_LOOKUP_RETRY_AFTER_SECONDS : null,
        features,
    };
}
