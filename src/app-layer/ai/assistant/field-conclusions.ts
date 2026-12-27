/**
 * «Какво пречи на Юг 1?», «Има ли нещо за Север?» (#4042): the rules' conclusions
 * with the records behind them. The model says them and works nothing out.
 */
import { fieldConclusionsFor } from '@/app-layer/usecases/field-conclusions';
import { listParcelPlaceOptions } from '@/app-layer/usecases/parcel';
import type { RequestContext } from '@/app-layer/types';
import { farmToday } from '@/lib/calendar-day-key';

import { resolveAgainst } from './place';

export async function whatFollows(ctx: RequestContext, words: { block?: string; parcels?: readonly string[]; crop?: string; day?: string }) {
    const { day = farmToday(), ...place } = words;
    const found = resolveAgainst(await listParcelPlaceOptions(ctx), place);
    if (found.parcels.length === 0 || found.unresolved.length > 0) return { answer: 'WHICH_FIELD' as const, unresolved: found.unresolved };
    const { conclusions, cut, registerOf } = await fieldConclusionsFor(ctx, { parcelIds: found.parcels.map((p) => p.id) }, day);
    return {
        answer: conclusions.length > 0 ? ('FOLLOWS' as const) : ('NOTHING_RECORDED' as const),
        day,
        fields: found.parcels.map((p) => p.label),
        conclusions,
        registerOf,
        ...(cut ? { notAllChecked: true } : {}),
    };
}
