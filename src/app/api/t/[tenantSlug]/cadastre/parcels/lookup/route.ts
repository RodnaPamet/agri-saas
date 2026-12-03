/**
 * GET /api/t/[tenantSlug]/cadastre/parcels/lookup?ids=<id>[,<id>…]   (#3307)
 *
 * Look Bulgarian cadastral parcels up BY IDENTIFIER (`ЕКАТТЕ.масив.имот`, e.g.
 * `68134.8360.729`) in the same АГКК «Имоти (кадастър)» layer that the sibling
 * `GET ../` (`/cadastre/parcels?bbox=`) reads by viewport. The phone's parcel
 * map uses it to find any parcel in the country by its number.
 *
 *   → 200 { configured, unavailable, features, notFound, invalid }
 *   → 400 CADASTRE_IDS_REQUIRED             no id at all
 *   → 400 CADASTRE_TOO_MANY_IDS {limit: 20} more than 20 distinct valid ids
 *
 * `ids` is comma-separated and may also be repeated. Inputs that are not an
 * identifier come back in `invalid` and are not an error — a list that is
 * entirely invalid is a 200 with nothing looked up. The full contract is the
 * `CadastreParcelLookup` schema in `@/lib/dto/cadastre-lookup.dto`, which this
 * route's body is typed by and the published spec is generated from.
 *
 * Three answers that must never be confused, because the phone shows them
 * differently:
 *   - `configured: false` — no `CADASTRE_PARCELS_URL` on this deployment.
 *   - `unavailable: true` — the upstream failed, timed out or answered
 *     something unusable. `features` and `notFound` are then EMPTY: a timeout
 *     says nothing about whether a parcel exists, so no id is reported missing.
 *   - `notFound` — the layer answered and did not have that parcel.
 * Every refusal in `readLookupPayload` lands on the second, never the third.
 *
 * Bounds, mirroring the bbox route: auth first (MECHANISATOR is refused at the
 * Edge — `/cadastre` is outside `isOperatorAllowedPath`), at most 20 ids and so
 * at most ONE upstream query per request, an 8 s timeout that covers the body
 * as well as the headers, and a per-id Redis cache. The upstream URL stays
 * server-side; the caller's cookies never travel to it. HEAD is a 405, not a
 * second way in — see the `HEAD` export at the bottom.
 */
import { NextRequest } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { withApiErrorHandling } from '@/lib/errors/api';
import { codedBadRequest } from '@/lib/errors/types';
import { jsonResponse } from '@/lib/api-response';
import { getRedis } from '@/lib/redis';
import { logger } from '@/lib/observability/logger';
import { resolveCadastreParcelsUrl } from '@/lib/geo/cadastre-source';
import {
    CADASTRE_LOOKUP_MAX_IDS,
    buildCadastreLookupQueryUrl,
    cadastreLookupCacheKey,
    parseLookupIds,
    readCachedLookupEntry,
    readLookupPayload,
    serialiseLookupEntry,
    type CadastreIdentifier,
} from '@/lib/geo/cadastre-parcel-lookup';
import type { CadastreLookupFeature, CadastreLookupResponse } from '@/lib/dto/cadastre-lookup.dto';

/** Same budget as the bbox route — but here it bounds the BODY read too. */
const UPSTREAM_TIMEOUT_MS = 8_000;

/** A parcel that exists: boundaries are stable, the bbox route's day. */
const FOUND_TTL_SECONDS = 86_400;

/**
 * A parcel the layer did not return. Shorter, so a parcel registered today
 * (a split or merge mints new identifiers) is found within the hour, while a
 * mistyped number asked for again and again still reaches the upstream at most
 * once an hour.
 */
const NOT_FOUND_TTL_SECONDS = 3_600;

/**
 * A definite answer may sit in the caller's own cache for the not-found
 * window. `private`, unlike the bbox route's `public`: this sits behind auth,
 * and no shared cache needs it.
 */
const ANSWERED = 'private, max-age=3600';

/** Unconfigured, unavailable or nothing looked up: let the next request ask again. */
const NO_STORE = 'no-store';

type UpstreamAnswer =
    | { ok: true; byId: Map<CadastreIdentifier, CadastreLookupFeature[]> }
    | { ok: false; reason: string; status?: number };

function respond(body: CadastreLookupResponse, cacheControl: string) {
    return jsonResponse(body, { headers: { 'Cache-Control': cacheControl } });
}

/**
 * One `/query` for every id not already cached. The timer is cleared only
 * after the body is read: the bbox route clears it once the headers arrive, so
 * an upstream that answers promptly and then stalls holds that request open.
 */
async function askUpstream(
    baseUrl: string,
    ids: readonly CadastreIdentifier[],
): Promise<UpstreamAnswer> {
    // Built BEFORE any try below, and before the timer is armed. The where
    // builder throws when handed something that is not an identifier, which
    // is a programming error: it has to reach `withApiErrorHandling` as a 500
    // with a request id. Inside the fetch's try it was caught as a network
    // failure and logged as an upstream outage.
    const url = buildCadastreLookupQueryUrl(baseUrl, ids);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
    try {
        let res: globalThis.Response;
        try {
            // Server-side fetch: never forward the caller's cookies or
            // credentials to the public upstream.
            res = await fetch(url, {
                headers: { Accept: 'application/json,*/*' },
                signal: controller.signal,
            });
        } catch {
            return { ok: false, reason: controller.signal.aborted ? 'timeout' : 'fetch-failed' };
        }
        if (!res.ok) return { ok: false, reason: 'http-status', status: res.status };

        let payload: unknown;
        try {
            payload = await res.json();
        } catch {
            return { ok: false, reason: controller.signal.aborted ? 'timeout' : 'unreadable-body' };
        }

        const reading = readLookupPayload(payload, ids);
        return reading.ok ? { ok: true, byId: reading.byId } : { ok: false, reason: reading.reason };
    } finally {
        clearTimeout(timer);
    }
}

export const GET = withApiErrorHandling(
    async (req: NextRequest, { params: paramsPromise }: { params: Promise<{ tenantSlug: string }> }) => {
        const params = await paramsPromise;
        // Auth + tenant-access gate before anything else, as on the siblings.
        await getTenantCtx(params, req);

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

        const upstreamBase = resolveCadastreParcelsUrl();
        if (!upstreamBase) {
            return respond(
                { configured: false, unavailable: false, features: [], notFound: [], invalid },
                NO_STORE,
            );
        }
        if (valid.length === 0) {
            return respond(
                { configured: true, unavailable: false, features: [], notFound: [], invalid },
                NO_STORE,
            );
        }

        const known = new Map<CadastreIdentifier, CadastreLookupFeature[]>();
        const redis = getRedis();
        if (redis) {
            try {
                const cached = await redis.mget(...valid.map(cadastreLookupCacheKey));
                valid.forEach((id, i) => {
                    const features = readCachedLookupEntry(cached[i], id);
                    if (features) known.set(id, features);
                });
            } catch {
                /* redis hiccup — every id goes to the upstream */
            }
        }

        const missing = valid.filter((id) => !known.has(id));
        if (missing.length > 0) {
            const answer = await askUpstream(upstreamBase, missing);
            if (!answer.ok) {
                // Ids only as a count: an operator needs the reason, not the parcels.
                logger.warn('cadastre.lookup_unavailable', {
                    component: 'cadastre',
                    reason: answer.reason,
                    ...(answer.status !== undefined ? { upstreamStatus: answer.status } : {}),
                    ids: missing.length,
                });
                return respond(
                    { configured: true, unavailable: true, features: [], notFound: [], invalid },
                    NO_STORE,
                );
            }

            for (const id of missing) known.set(id, answer.byId.get(id) ?? []);

            if (redis) {
                try {
                    await Promise.all(
                        missing.map((id) => {
                            const features = known.get(id) ?? [];
                            return redis.set(
                                cadastreLookupCacheKey(id),
                                serialiseLookupEntry(features),
                                'EX',
                                features.length > 0 ? FOUND_TTL_SECONDS : NOT_FOUND_TTL_SECONDS,
                            );
                        }),
                    );
                } catch {
                    /* redis hiccup — the answer is still returned, just uncached */
                }
            }
        }

        return respond(
            {
                configured: true,
                unavailable: false,
                features: valid.flatMap((id) => known.get(id) ?? []),
                notFound: valid.filter((id) => (known.get(id) ?? []).length === 0),
                invalid,
            },
            ANSWERED,
        );
    },
);

/**
 * HEAD is refused (405), not served.
 *
 * Next answers a HEAD on a route that exports only GET by running GET in full
 * (`auto-implement-methods.js`), and the Edge read tier counts GET alone
 * (`isApiReadRateLimited`). Without this export a HEAD with twenty new ids was
 * an unthrottled way to make the server query a third party's cadastre from
 * the VM's address. That gap covers every GET route and is tracked as #3315.
 * This route shuts it for itself now, because every request it serves can
 * become an outbound query; once the read tier counts HEAD, this export can
 * go. A 405 does no work and reveals nothing the route inventory does not
 * already publish, so it asks for no tenant context.
 */
export const HEAD = withApiErrorHandling(
    async () => new Response(null, { status: 405, headers: { Allow: 'GET, OPTIONS' } }),
);
