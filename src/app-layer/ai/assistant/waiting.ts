/**
 * «Мога ли да жъна Юг 1?» (#4036). The answer is the rule's and not the model's:
 * it gets the first allowed day and the sprays behind it, worked out.
 */
import { listParcelPlaceOptions } from '@/app-layer/usecases/parcel';
import { waitingPeriods } from '@/app-layer/usecases/waiting-period';
import type { RequestContext } from '@/app-layer/types';
import { earliestOf } from '@/lib/agriculture/waiting-period';
import { farmToday } from '@/lib/calendar-day-key';

import { resolveAgainst, type Unresolved } from './place';

export interface HarvestAnswer {
    /**
     * WAIT: not yet. `harvestFrom` is the first allowed day; it is null when another
     * spray has no period recorded, and `notBefore` is then the most that is known.
     * UNKNOWN: a spray has no period recorded. NOTHING_RECORDED: no recorded spray stands in the way.
     */
    readonly answer: 'WAIT' | 'UNKNOWN' | 'NOTHING_RECORDED' | 'WHICH_FIELD';
    readonly day?: string;
    readonly fields?: readonly string[];
    readonly harvestFrom?: string | null;
    readonly notBefore?: string | null;
    readonly because?: readonly Record<string, unknown>[];
    readonly periodNotRecorded?: readonly Record<string, unknown>[];
    readonly unresolved?: readonly Unresolved[];
}

export async function mayHarvest(
    ctx: RequestContext,
    words: { block?: string; parcels?: readonly string[]; crop?: string; day?: string },
): Promise<HarvestAnswer> {
    const { day = farmToday(), ...place } = words;
    const found = resolveAgainst(await listParcelPlaceOptions(ctx), place);
    if (found.parcels.length === 0 || found.unresolved.length > 0) return { answer: 'WHICH_FIELD', unresolved: found.unresolved };
    const { harvestFrom, waiting, unknown } = await waitingPeriods(ctx, { parcelIds: found.parcels.map((p) => p.id) }, day);
    const said = ({ product, sprayedOn, periodDays, harvestFrom: from, parcels }: (typeof waiting)[number]) => ({
        product, sprayedOn, periodDays, notBefore: from, parcels: parcels.map((p) => p.name),
    });
    return {
        answer: waiting.length > 0 ? 'WAIT' : unknown.length > 0 ? 'UNKNOWN' : 'NOTHING_RECORDED',
        day,
        fields: found.parcels.map((p) => p.label),
        harvestFrom,
        ...(unknown.length > 0 && waiting.length > 0 ? { notBefore: earliestOf(waiting) } : {}),
        because: waiting.map(said),
        ...(unknown.length > 0 ? { periodNotRecorded: unknown.map(said) } : {}),
    };
}
