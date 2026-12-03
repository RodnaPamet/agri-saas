/**
 * GET /api/t/[tenantSlug]/cadastre/parcels/lookup?ids=<id>[,<id>…]   (#3307)
 *
 * Look Bulgarian cadastral parcels up BY IDENTIFIER (`ЕКАТТЕ.масив.имот`, e.g.
 * `68134.8360.729`) in КАИС OpenData — the settlement archives the КАИС import
 * reads. The phone's parcel map uses it to find any parcel by its number.
 *
 *   → 200 { configured, unavailable, features, notFound, invalid, pending, retryAfterSeconds }
 *   → 400 CADASTRE_IDS_REQUIRED             no id at all
 *   → 400 CADASTRE_TOO_MANY_IDS {limit: 20} more than 20 distinct valid ids
 *
 * `ids` is comma-separated and may also be repeated. Inputs that are not an
 * identifier come back in `invalid` and are not an error — a list that is
 * entirely invalid is a 200 with nothing looked up. The full contract is the
 * `CadastreParcelLookup` schema in `@/lib/dto/cadastre-lookup.dto`, which this
 * route's body is typed by and the published spec is generated from.
 *
 * The source used to be the АГКК ArcGIS layer (`CADASTRE_PARCELS_URL`), which
 * answers 403 to every query from production (#3314, #3325). A settlement's
 * archive is indexed by a background job the first time one of its ids is
 * asked for, so the first answer for it is `pending` with a `Retry-After`; see
 * `@/app-layer/usecases/cadastre-lookup` for every state an id can be in.
 *
 * Bounds: auth first (MECHANISATOR is refused at the Edge — `/cadastre` is
 * outside `isOperatorAllowedPath`), at most 20 ids, at most three new
 * settlement fetches per request and in flight across the deployment, one job
 * per settlement, a short negative cache for a settlement whose fetch failed.
 * The КАИС URL stays server-side, and the caller's cookies never travel to it.
 * HEAD is a 405, not a second way in — see the `HEAD` export at the bottom.
 */
import { NextRequest } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { withApiErrorHandling } from '@/lib/errors/api';
import { codedBadRequest } from '@/lib/errors/types';
import { jsonResponse } from '@/lib/api-response';
import { CADASTRE_LOOKUP_MAX_IDS, parseLookupIds } from '@/lib/geo/cadastre-parcel-lookup';
import { CADASTRE_LOOKUP_RETRY_AFTER_SECONDS } from '@/lib/cadastre/lookup-index';
import { isCadastreLookupConfigured, lookupCadastreParcels } from '@/app-layer/usecases/cadastre-lookup';
import type { CadastreLookupResponse } from '@/lib/dto/cadastre-lookup.dto';

/**
 * A complete answer may sit in the caller's own cache for an hour. `private`,
 * unlike the bbox route's `public`: this sits behind auth, and no shared cache
 * needs it.
 */
const ANSWERED = 'private, max-age=3600';

/** Unconfigured, pending, unavailable or nothing looked up: let the next request ask again. */
const NO_STORE = 'no-store';

function respond(body: CadastreLookupResponse, cacheControl: string) {
    const headers: Record<string, string> = { 'Cache-Control': cacheControl };
    if (body.retryAfterSeconds !== null) headers['Retry-After'] = String(body.retryAfterSeconds);
    return jsonResponse(body, { headers });
}

export const GET = withApiErrorHandling(
    async (req: NextRequest, { params: paramsPromise }: { params: Promise<{ tenantSlug: string }> }) => {
        const params = await paramsPromise;
        // Auth + tenant-access gate before anything else, as on the siblings.
        const ctx = await getTenantCtx(params, req);

        const { valid, invalid } = parseLookupIds(req.nextUrl.searchParams.getAll('ids'));
        if (valid.length === 0 && invalid.length === 0) {
            throw codedBadRequest(
                'CADASTRE_IDS_REQUIRED',
                'Enter at least one cadastral identifier.',
            );
        }
        if (valid.length > CADASTRE_LOOKUP_MAX_IDS) {
            throw codedBadRequest(
                'CADASTRE_TOO_MANY_IDS',
                `Look up at most ${CADASTRE_LOOKUP_MAX_IDS} cadastral identifiers at a time.`,
                { limit: CADASTRE_LOOKUP_MAX_IDS },
            );
        }

        const nothing = { features: [], notFound: [], pending: [], retryAfterSeconds: null };
        if (!isCadastreLookupConfigured()) {
            return respond({ configured: false, unavailable: false, ...nothing, invalid }, NO_STORE);
        }
        if (valid.length === 0) {
            return respond({ configured: true, unavailable: false, ...nothing, invalid }, NO_STORE);
        }

        const outcome = await lookupCadastreParcels(ctx, valid);
        const waiting = outcome.pending.length > 0;
        return respond(
            {
                configured: outcome.configured,
                unavailable: outcome.unavailable,
                features: outcome.features,
                notFound: outcome.notFound,
                invalid,
                pending: outcome.pending,
                retryAfterSeconds: waiting ? CADASTRE_LOOKUP_RETRY_AFTER_SECONDS : null,
            },
            waiting || outcome.unavailable || !outcome.configured ? NO_STORE : ANSWERED,
        );
    },
);

/**
 * HEAD is refused (405), not served.
 *
 * Next answers a HEAD on a route that exports only GET by running GET in full
 * (`auto-implement-methods.js`), and the Edge read tier counts GET alone
 * (`isApiReadRateLimited`). Without this export a HEAD with twenty new ids was
 * an unthrottled way to make the server queue cadastre fetches — each one a
 * walk of a third party's portal from the VM's address. That gap covers every
 * GET route and is tracked as #3315. This route shuts it for itself now,
 * because a request it serves can become outbound work; once the read tier
 * counts HEAD, this export can go. A 405 does no work and reveals nothing the
 * route inventory does not already publish, so it asks for no tenant context.
 */
export const HEAD = withApiErrorHandling(
    async () => new Response(null, { status: 405, headers: { Allow: 'GET, OPTIONS' } }),
);
