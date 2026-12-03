/**
 * Cadastre parcels BY IDENTIFIER, from КАИС OpenData (#3307) — the lookup
 * behind `GET /api/t/{tenantSlug}/cadastre/parcels/lookup`.
 *
 * The source is the settlement archive the КАИС import reads, indexed once per
 * settlement by the `cadastre-lookup-index` job (`lib/cadastre/lookup-index.ts`
 * says why the АГКК ArcGIS layer is gone and why the index is in Postgres).
 * Each requested id is decided by its settlement (its first five digits):
 *
 *   fresh index      → a feature, or a definite `notFound`; a parcel whose
 *                      outline is unusable is `unavailable` instead
 *   absent marker    → `notFound` (КАИС publishes no such settlement)
 *   recently failed  → `unavailable` — the short negative cache, no new fetch
 *   anything else    → `pending`, and ONE background job is queued for the
 *                      settlement, deduplicated by ЕКАТТЕ — at most
 *                      `CADASTRE_LOOKUP_MAX_NEW_FETCHES_PER_REQUEST` new ones
 *                      per request and `CADASTRE_LOOKUP_MAX_FETCHES_IN_FLIGHT`
 *                      in the whole deployment; the rest stay `pending`
 *                      without starting.
 *
 * `unavailable` is per settlement now, not per request: one settlement failing
 * says nothing about another, so the others are still answered. A valid id the
 * caller finds in none of `features`, `notFound` and `pending` is unavailable.
 *
 * Reads two GLOBAL tables with the global client — there is no tenant to bind
 * (see `tests/guards/no-direct-prisma.test.ts`). The route authenticates first.
 *
 * @module app-layer/usecases/cadastre-lookup
 */
import { prisma } from '@/lib/prisma';
import { env } from '@/env';
import { logger } from '@/lib/observability/logger';
import { enqueue } from '@/app-layer/jobs/queue';
import { ekatteOf } from '@/lib/cadastre/identifier';
import {
    CADASTRE_LOOKUP_MAX_NEW_FETCHES_PER_REQUEST,
    answerFromIndex,
    cadastreLookupIndexJobKey,
    isLookupIndexFresh,
    type LookupIdAnswer,
} from '@/lib/cadastre/lookup-index';
import {
    claimSettlementFetch,
    recentlyFailedSettlements,
    releaseSettlementFetch,
    withinBudget,
} from '@/lib/cadastre/lookup-state';
import type { CadastreIdentifier } from '@/lib/geo/cadastre-parcel-lookup';
import type { CadastreLookupFeature } from '@/lib/dto/cadastre-lookup.dto';
import type { RequestContext } from '../types';

/**
 * The most index rows one lookup reads. Twenty ids normally match twenty rows;
 * the headroom allows a parcel stored as several. Reaching it means the answer
 * may be cut short, so it is reported `unavailable` rather than trusted.
 */
const MAX_INDEX_ROWS = 200;

/** How long queueing one job may take before the lookup gives up on it. */
const ENQUEUE_BUDGET_MS = 2_000;

/** Why an id could not be answered. Logged as counts; never sent to a client. */
type UnavailableReason =
    | 'recent-failure'
    | 'state-unavailable'
    | 'enqueue-failed'
    | 'unusable-geometry'
    | 'index-rows-capped';

type IdState = LookupIdAnswer | { kind: 'pending' } | { kind: 'unavailable'; reason: UnavailableReason };

export interface CadastreLookupOutcome {
    configured: boolean;
    /** True when at least one valid id could not be answered (see the module docblock). */
    unavailable: boolean;
    /** The parcels found, in the order their ids were asked for. */
    features: CadastreLookupFeature[];
    notFound: CadastreIdentifier[];
    /** Ids whose settlement is being fetched or indexed — ask again shortly. */
    pending: CadastreIdentifier[];
}

/**
 * Configured = КАИС OpenData is configured (`CADASTRE_OPENDATA_INDEX_URL`), the
 * same switch the import's tab is gated on.
 */
export function isCadastreLookupConfigured(): boolean {
    return Boolean(env.CADASTRE_OPENDATA_INDEX_URL);
}

/**
 * Queue one settlement's index job, deduplicated by its ЕКАТТЕ.
 *
 *   queued   — BullMQ took it;
 *   rejected — BullMQ refused it (the add threw): nothing will run, so the
 *              caller gives the claim back and the ids are `unavailable`;
 *   timeout  — no answer within the budget. The add is NOT cancelled and may
 *              still land, so the job may well run: the claim is KEPT (the
 *              job's `finally` releases it, or it goes stale if the add never
 *              landed) and the ids are `pending`. Releasing here would let the
 *              job run uncounted, and calling ids `unavailable` while they are
 *              being fetched is a wrong answer.
 */
async function queueIndexJob(ekatte: string): Promise<'queued' | 'rejected' | 'timeout'> {
    try {
        const job = await withinBudget(
            enqueue('cadastre-lookup-index', { ekatte }, { deduplication: { id: cadastreLookupIndexJobKey(ekatte) } }),
            ENQUEUE_BUDGET_MS,
        );
        if (job === null) {
            logger.warn('cadastre.lookup_enqueue_slow', { component: 'cadastre', ekatte, budgetMs: ENQUEUE_BUDGET_MS });
            return 'timeout';
        }
        return 'queued';
    } catch (err) {
        logger.warn('cadastre.lookup_enqueue_failed', {
            component: 'cadastre',
            ekatte,
            error: err instanceof Error ? err.message : String(err),
        });
        return 'rejected';
    }
}

/**
 * Look `ids` up — normalised, validated, distinct, at most twenty; the route's
 * parser guarantees all four. See the module docblock for what each answer means.
 */
export async function lookupCadastreParcels(
    ctx: RequestContext,
    ids: readonly CadastreIdentifier[],
    now: number = Date.now(),
): Promise<CadastreLookupOutcome> {
    if (!isCadastreLookupConfigured()) {
        return { configured: false, unavailable: false, features: [], notFound: [], pending: [] };
    }
    if (ids.length === 0) {
        return { configured: true, unavailable: false, features: [], notFound: [], pending: [] };
    }

    // Settlement → its ids, in first-appearance order.
    const groups = new Map<string, CadastreIdentifier[]>();
    for (const id of ids) {
        const ekatte = ekatteOf(id);
        if (!ekatte) continue; // unreachable for a parsed id
        const list = groups.get(ekatte);
        if (list) list.push(id);
        else groups.set(ekatte, [id]);
    }
    const ekattes = [...groups.keys()];

    const markers = await prisma.cadastreLookupSettlement.findMany({
        where: { ekatte: { in: ekattes } },
        select: { ekatte: true, absent: true, archiveFetchedAt: true, indexedAt: true },
        take: ekattes.length,
    });
    const fresh = new Map(markers.filter((m) => isLookupIndexFresh(m, now)).map((m) => [m.ekatte, m]));

    const indexedIds = ids.filter((id) => {
        const marker = fresh.get(ekatteOf(id) ?? '');
        return marker !== undefined && !marker.absent;
    });
    const rows =
        indexedIds.length === 0
            ? []
            : await prisma.cadastreLookupParcel.findMany({
                  // Exact equality on the normalised id — the only way a
                  // caller's text reaches this query, as a bound parameter.
                  where: { cadastralId: { in: indexedIds } },
                  select: { cadastralId: true, geometry: true, nusetype: true },
                  orderBy: { id: 'asc' },
                  take: MAX_INDEX_ROWS,
              });
    const rowsCapped = rows.length >= MAX_INDEX_ROWS;

    const states = new Map<CadastreIdentifier, IdState>();
    const needWork: string[] = [];
    for (const [ekatte, groupIds] of groups) {
        const marker = fresh.get(ekatte);
        if (!marker) {
            needWork.push(ekatte);
            continue;
        }
        for (const id of groupIds) {
            if (marker.absent) {
                states.set(id, { kind: 'notFound' });
            } else if (rowsCapped) {
                states.set(id, { kind: 'unavailable', reason: 'index-rows-capped' });
            } else {
                const answer = answerFromIndex(id, ekatte, rows);
                states.set(id, answer.kind === 'unavailable' ? { kind: 'unavailable', reason: 'unusable-geometry' } : answer);
            }
        }
    }

    if (needWork.length > 0) {
        const failed = await recentlyFailedSettlements(needWork);
        const mark = (ekatte: string, state: IdState) => {
            for (const id of groups.get(ekatte) ?? []) states.set(id, state);
        };
        let started = 0;
        let atCapacity = false;
        let deferred = 0;
        for (const ekatte of needWork) {
            if (failed === null) {
                mark(ekatte, { kind: 'unavailable', reason: 'state-unavailable' });
                continue;
            }
            if (failed.has(ekatte)) {
                mark(ekatte, { kind: 'unavailable', reason: 'recent-failure' });
                continue;
            }
            // Over either bound: pending, NOT started — the client's next
            // request (Retry-After) is what picks it up.
            if (started >= CADASTRE_LOOKUP_MAX_NEW_FETCHES_PER_REQUEST || atCapacity) {
                if (atCapacity) deferred++;
                mark(ekatte, { kind: 'pending' });
                continue;
            }
            const claim = await claimSettlementFetch(ekatte, now);
            if (claim === null) {
                mark(ekatte, { kind: 'unavailable', reason: 'state-unavailable' });
                continue;
            }
            if (claim === 'at-capacity') {
                atCapacity = true;
                deferred++;
                mark(ekatte, { kind: 'pending' });
                continue;
            }
            if (claim === 'in-flight') {
                mark(ekatte, { kind: 'pending' });
                continue;
            }
            if (claim === 'recently-failed') {
                // Failed between the negative-cache read above and the claim.
                mark(ekatte, { kind: 'unavailable', reason: 'recent-failure' });
                continue;
            }
            const queued = await queueIndexJob(ekatte);
            if (queued === 'rejected') {
                await releaseSettlementFetch(ekatte);
                mark(ekatte, { kind: 'unavailable', reason: 'enqueue-failed' });
                continue;
            }
            // `queued`, or `timeout` — which may still land, so it counts.
            started++;
            logger.info('cadastre.lookup_fetch_queued', {
                component: 'cadastre',
                tenantId: ctx.tenantId,
                ekatte,
            });
            mark(ekatte, { kind: 'pending' });
        }
        if (deferred > 0) {
            // The deployment-wide slots are full. Logged with WHO asked, because
            // the slots are not shared per caller (see
            // CADASTRE_LOOKUP_MAX_FETCHES_IN_FLIGHT): one caller cycling unknown
            // codes can hold them, and this line is where that starvation shows.
            logger.info('cadastre.lookup_at_capacity', {
                component: 'cadastre',
                tenantId: ctx.tenantId,
                userId: ctx.userId,
                deferred,
            });
        }
    }

    const features: CadastreLookupFeature[] = [];
    const notFound: CadastreIdentifier[] = [];
    const pending: CadastreIdentifier[] = [];
    const reasons: Partial<Record<UnavailableReason, number>> = {};
    let unavailable = 0;
    for (const id of ids) {
        const state = states.get(id);
        if (!state) continue; // unreachable: every grouped id has a state
        if (state.kind === 'found') features.push(...state.features);
        else if (state.kind === 'notFound') notFound.push(id);
        else if (state.kind === 'pending') pending.push(id);
        else {
            unavailable++;
            const reason = 'reason' in state ? state.reason : 'unusable-geometry';
            reasons[reason] = (reasons[reason] ?? 0) + 1;
        }
    }
    if (unavailable > 0) {
        // Counts only: an operator needs the reasons, not the parcels.
        logger.warn('cadastre.lookup_unavailable', { component: 'cadastre', ids: unavailable, reasons });
    }

    return { configured: true, unavailable: unavailable > 0, features, notFound, pending };
}
