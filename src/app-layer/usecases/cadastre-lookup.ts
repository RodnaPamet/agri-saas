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
import { ekatteOf } from '@/lib/cadastre/identifier';
import { answerFromIndex, type LookupIdAnswer } from '@/lib/cadastre/lookup-index';
import {
    resolveSettlementIndexes,
    type SettlementUnavailableReason,
} from '@/app-layer/usecases/cadastre-settlement-index';
import type { CadastreIdentifier } from '@/lib/geo/cadastre-parcel-lookup';
import type { CadastreLookupFeature } from '@/lib/dto/cadastre-lookup.dto';
import type { RequestContext } from '../types';

/**
 * The most index rows one lookup reads. Twenty ids normally match twenty rows;
 * the headroom allows a parcel stored as several. Reaching it means the answer
 * may be cut short, so it is reported `unavailable` rather than trusted.
 */
const MAX_INDEX_ROWS = 200;

/**
 * Why an id could not be answered. Logged as counts; never sent to a client.
 * The settlement-level reasons come from the shared resolver; the two below it
 * are the lookup's own, and belong to an id rather than to a settlement.
 */
type UnavailableReason = SettlementUnavailableReason | 'unusable-geometry' | 'index-rows-capped';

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

    // Which settlements can be read, which are being built, which cannot be
    // answered — and the bounded fetches that go with that, all in the shared
    // resolver so the viewport overlay (#3325) obeys the same bounds.
    const settlements = await resolveSettlementIndexes(ctx, ekattes, now);

    const indexedIds = ids.filter((id) => settlements.fresh.has(ekatteOf(id) ?? ''));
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
    for (const [ekatte, groupIds] of groups) {
        // Exactly one of the four holds this settlement, so each id gets
        // exactly one state and no id can fall through unanswered.
        const reason = settlements.unavailable.get(ekatte);
        const state: IdState | null = settlements.fresh.has(ekatte)
            ? null
            : settlements.absent.has(ekatte)
              ? { kind: 'notFound' }
              : settlements.pending.has(ekatte)
                ? { kind: 'pending' }
                : { kind: 'unavailable', reason: reason ?? 'state-unavailable' };
        for (const id of groupIds) {
            if (state) {
                states.set(id, state);
            } else if (rowsCapped) {
                states.set(id, { kind: 'unavailable', reason: 'index-rows-capped' });
            } else {
                const answer = answerFromIndex(id, ekatte, rows);
                states.set(id, answer.kind === 'unavailable' ? { kind: 'unavailable', reason: 'unusable-geometry' } : answer);
            }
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
