/**
 * Getting a settlement's КАИС OpenData index ready — shared by BOTH cadastre
 * surfaces: the lookup by identifier (#3307) and the viewport overlay (#3325).
 *
 * Each asks the same question of a set of ЕКАТТЕ codes — is this settlement's
 * index fresh, is КАИС saying there is no such settlement, is one being built,
 * or can nothing be said — and each then maps those verdicts onto its own
 * answer shape: per id for the lookup, one pair of booleans for the overlay.
 *
 * It lives here rather than in either caller because the bounds are the part
 * that must not be duplicated. Three new settlement fetches per request, three
 * in flight across the deployment, one job per ЕКАТТЕ, a ten-minute negative
 * cache — a second spelling of that loop is a second set of bounds on a public
 * portal, and the one that gets relaxed is whichever its author was reading.
 * (`#1664` is this repo's instance of two spellings of one rule, where the
 * divergence was a disclosure rather than a wrong sentence.)
 *
 * It does NOT read parcels. A caller gets verdicts and reads its own rows,
 * because the two read completely different keys off the same table: an exact
 * identifier, or a bounding box.
 *
 * @module app-layer/usecases/cadastre-settlement-index
 */
import { prisma } from '@/lib/prisma';
import { logger } from '@/lib/observability/logger';
import { enqueue } from '@/app-layer/jobs/queue';
import {
    CADASTRE_LOOKUP_MAX_NEW_FETCHES_PER_REQUEST,
    cadastreLookupIndexJobKey,
    isLookupIndexFresh,
    type LookupSettlementMarker,
} from '@/lib/cadastre/lookup-index';
import {
    claimSettlementFetch,
    recentlyFailedSettlements,
    releaseSettlementFetch,
    withinBudget,
} from '@/lib/cadastre/lookup-state';
import type { RequestContext } from '../types';

/** How long queueing one job may take before the caller gives up on it. */
const ENQUEUE_BUDGET_MS = 2_000;

/** Why a settlement could not be answered. Logged as counts; never sent to a client. */
export type SettlementUnavailableReason = 'recent-failure' | 'state-unavailable' | 'enqueue-failed';

/**
 * What is known about each requested settlement. Every ЕКАТТЕ asked about ends
 * up in exactly ONE of the four, which is what lets a caller answer per id (or
 * per viewport) without re-deriving the rule.
 */
export interface SettlementIndexState {
    /** A fresh index holding parcels — read its rows. */
    fresh: Map<string, LookupSettlementMarker>;
    /** A fresh marker saying КАИС publishes no such settlement — a definite answer. */
    absent: Set<string>;
    /** Being fetched or indexed, or waiting its turn. Ask again shortly. */
    pending: Set<string>;
    /** Nothing can be said — NEVER to be reported as "no parcels". */
    unavailable: Map<string, SettlementUnavailableReason>;
}

/**
 * Queue one settlement's index job, deduplicated by its ЕКАТТЕ.
 *
 *   queued   — BullMQ took it;
 *   rejected — BullMQ refused it (the add threw): nothing will run, so the
 *              caller gives the claim back and the settlement is `unavailable`;
 *   timeout  — no answer within the budget. The add is NOT cancelled and may
 *              still land, so the job may well run: the claim is KEPT (the
 *              job's `finally` releases it, or it goes stale if the add never
 *              landed) and the settlement is `pending`. Releasing here would
 *              let the job run uncounted, and calling a settlement unavailable
 *              while it is being fetched is a wrong answer.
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
 * Classify `ekattes`, queueing at most
 * `CADASTRE_LOOKUP_MAX_NEW_FETCHES_PER_REQUEST` new settlement fetches and
 * never more than the deployment-wide slots allow.
 *
 * Reads a GLOBAL table with the global client — there is no tenant to bind
 * (see `tests/guards/no-direct-prisma.test.ts`); the caller authenticates
 * first, and `ctx` is here for the log lines, which is where a starved
 * deployment-wide slot pool becomes visible.
 */
export async function resolveSettlementIndexes(
    ctx: RequestContext,
    ekattes: readonly string[],
    now: number = Date.now(),
): Promise<SettlementIndexState> {
    const state: SettlementIndexState = {
        fresh: new Map(),
        absent: new Set(),
        pending: new Set(),
        unavailable: new Map(),
    };
    if (ekattes.length === 0) return state;

    const markers = await prisma.cadastreLookupSettlement.findMany({
        where: { ekatte: { in: [...ekattes] } },
        select: { ekatte: true, absent: true, archiveFetchedAt: true, indexedAt: true },
        take: ekattes.length,
    });
    const freshMarkers = new Map(markers.filter((m) => isLookupIndexFresh(m, now)).map((m) => [m.ekatte, m]));

    const needWork: string[] = [];
    for (const ekatte of ekattes) {
        const marker = freshMarkers.get(ekatte);
        if (!marker) needWork.push(ekatte);
        else if (marker.absent) state.absent.add(ekatte);
        else state.fresh.set(ekatte, marker);
    }
    if (needWork.length === 0) return state;

    const failed = await recentlyFailedSettlements(needWork);
    let started = 0;
    let atCapacity = false;
    let deferred = 0;
    for (const ekatte of needWork) {
        // The negative cache itself could not be read: nothing is known, and
        // guessing "not failed" would start a fetch the bounds cannot see.
        if (failed === null) {
            state.unavailable.set(ekatte, 'state-unavailable');
            continue;
        }
        if (failed.has(ekatte)) {
            state.unavailable.set(ekatte, 'recent-failure');
            continue;
        }
        // Over either bound: pending, NOT started — the caller's next request
        // (Retry-After) is what picks it up.
        if (started >= CADASTRE_LOOKUP_MAX_NEW_FETCHES_PER_REQUEST || atCapacity) {
            if (atCapacity) deferred++;
            state.pending.add(ekatte);
            continue;
        }
        const claim = await claimSettlementFetch(ekatte, now);
        if (claim === null) {
            state.unavailable.set(ekatte, 'state-unavailable');
            continue;
        }
        if (claim === 'at-capacity') {
            atCapacity = true;
            deferred++;
            state.pending.add(ekatte);
            continue;
        }
        if (claim === 'in-flight') {
            state.pending.add(ekatte);
            continue;
        }
        if (claim === 'recently-failed') {
            // Failed between the negative-cache read above and the claim.
            state.unavailable.set(ekatte, 'recent-failure');
            continue;
        }
        const queued = await queueIndexJob(ekatte);
        if (queued === 'rejected') {
            await releaseSettlementFetch(ekatte);
            state.unavailable.set(ekatte, 'enqueue-failed');
            continue;
        }
        // `queued`, or `timeout` — which may still land, so it counts.
        started++;
        logger.info('cadastre.lookup_fetch_queued', {
            component: 'cadastre',
            tenantId: ctx.tenantId,
            ekatte,
        });
        state.pending.add(ekatte);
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
    return state;
}
