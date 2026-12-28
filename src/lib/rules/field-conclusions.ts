/**
 * The rules' answers for people: what follows, and the records it rests on (#4041).
 */
import { addDays } from '@/lib/agriculture/waiting-period';
import type { RegisterFinding } from '@/lib/agro/register-check';

import { conclude, type Fact } from './engine';
import { FIELD_RULES } from './field-rules';

export interface SprayRecord {
    id: string;
    /** The diary's own page of it. Null for one still being written. */
    entryId: string | null;
    parcelId: string;
    parcel: string;
    product: string;
    day: string;
    periodDays: number | null;
    register: readonly RegisterFinding[];
}

export interface PlannedHarvestTask {
    id: string;
    title: string;
    parcelId: string;
    day: string;
}

export type Reason =
    | { kind: 'SPRAY'; entryId: string | null; product: string; day: string; periodDays: number | null; parcels: string[] }
    | { kind: 'TASK'; taskId: string; title: string; day: string };

export type FieldConclusion =
    /** Not to be harvested on the day asked about, and from which day it may be. */
    | { code: 'HARVEST_WAITS'; from: string; because: Reason[] }
    /** A harvest that is planned falls inside a waiting period. */
    | { code: 'PLAN_TOO_EARLY'; planned: string; from: string; because: Reason[] }
    /** Sprayed, and nothing says for how long to wait. */
    | { code: 'PERIOD_NOT_RECORDED'; because: Reason[] }
    /** A recorded spraying does not agree with the register. */
    | { code: 'NOT_IN_REGISTER'; findings: readonly RegisterFinding[]; because: Reason[] };

export interface FieldConclusions {
    day: string;
    conclusions: FieldConclusion[];
    /** The rules were stopped before their end, so there may be more. */
    cut: boolean;
}

const fact = (is: string, ...of: (string | number)[]): Fact => ({ is, of });

export function fieldConclusions(day: string, sprays: readonly SprayRecord[], plans: readonly PlannedHarvestTask[]): FieldConclusions {
    const byId = new Map(sprays.map((spray) => [spray.id, spray]));
    const planOf = new Map(plans.map((plan) => [plan.id, plan]));
    const known = conclude(
        [
            fact('asked', day),
            ...sprays.flatMap((s) => [
                fact('spray', s.id, s.parcelId, s.day),
                s.periodDays === null ? fact('noPeriod', s.id) : fact('period', s.id, s.periodDays),
            ]),
            ...plans.map((p) => fact('planned', p.id, p.parcelId, p.day)),
        ],
        FIELD_RULES,
    );
    const ends = (id: string) => { const s = byId.get(id)!; return addDays(s.day, s.periodDays ?? 0); };
    /** One product on one day is one spraying to a farmer, on however many parcels. */
    const said = (ids: readonly string[]): Reason[] => {
        const groups = new Map<string, Extract<Reason, { kind: 'SPRAY' }>>();
        for (const id of new Set(ids)) {
            const s = byId.get(id)!;
            const key = JSON.stringify([s.product, s.day, s.periodDays]);
            const group = groups.get(key) ?? { kind: 'SPRAY', entryId: s.entryId, product: s.product, day: s.day, periodDays: s.periodDays, parcels: [] };
            if (!group.parcels.includes(s.parcel)) group.parcels.push(s.parcel);
            groups.set(key, group);
        }
        return [...groups.values()];
    };
    const latest = (ids: readonly string[]) => ids.map(ends).sort().at(-1)!;

    const conclusions: FieldConclusion[] = [];
    const waits = known.all('waits').filter(({ of }) => of[1] === day).map(({ of }) => String(of[2]));
    if (waits.length > 0) conclusions.push({ code: 'HARVEST_WAITS', from: latest(waits), because: said(waits) });

    const early = new Map<string, string[]>();
    for (const found of known.all('planTooEarly')) {
        const task = String(found.of[0]);
        early.set(task, [...(early.get(task) ?? []), String(found.of[2])]);
    }
    for (const [taskId, ids] of early) {
        const plan = planOf.get(taskId)!;
        conclusions.push({
            code: 'PLAN_TOO_EARLY', planned: plan.day, from: latest(ids),
            because: [{ kind: 'TASK', taskId, title: plan.title, day: plan.day }, ...said(ids)],
        });
    }
    const unsure = known.all('unsure').map(({ of }) => String(of[2]));
    if (unsure.length > 0) conclusions.push({ code: 'PERIOD_NOT_RECORDED', because: said(unsure) });
    const notAgreed = new Map<string, { findings: readonly RegisterFinding[]; ids: string[] }>();
    for (const s of sprays) {
        if (s.register.length === 0) continue;
        const key = JSON.stringify([s.product, s.register]);
        notAgreed.set(key, { findings: s.register, ids: [...(notAgreed.get(key)?.ids ?? []), s.id] });
    }
    for (const { findings, ids } of notAgreed.values()) conclusions.push({ code: 'NOT_IN_REGISTER', findings, because: said(ids) });
    return { day, conclusions, cut: known.cut };
}

export interface HarvestLot {
    lotId: string;
    parcelId: string;
    parcel: string;
    /** The farm's day. */
    day: string;
}

/** Grain of a batch that was harvested before a waiting period had ended. */
export interface EarlyGrain {
    /** The harvest's own batch: the traced one, or one blended into it. */
    lotId: string;
    parcel: string;
    harvestedOn: string;
    /** From when it might have been harvested. */
    from: string;
    because: Extract<Reason, { kind: 'SPRAY' }>[];
}

/**
 * Which harvests in a batch were too early, through every blend (#4041). A seed
 * harvested too early is not in the grain grown from it, so only blends are followed.
 */
export function earlyGrainIn(
    lotId: string,
    harvests: readonly HarvestLot[],
    blends: readonly { from: string; into: string }[],
    sprays: readonly SprayRecord[],
): { found: EarlyGrain[]; cut: boolean } {
    const byId = new Map(sprays.map((spray) => [spray.id, spray]));
    const known = conclude(
        [
            ...harvests.map((h) => fact('harvested', h.lotId, h.parcelId, h.day)),
            ...blends.map((b) => fact('blended', b.from, b.into)),
            ...sprays.flatMap((s) => (s.periodDays === null ? [] : [fact('spray', s.id, s.parcelId, s.day), fact('period', s.id, s.periodDays)])),
        ],
        FIELD_RULES,
    );
    const bySource = new Map<string, string[]>();
    for (const { of } of known.all('holds')) {
        if (of[0] === lotId) bySource.set(String(of[2]), [...(bySource.get(String(of[2])) ?? []), String(of[1])]);
    }
    const found = harvests.filter((h) => bySource.has(h.lotId)).map((h): EarlyGrain => {
        const own = bySource.get(h.lotId)!.map((id) => byId.get(id)!);
        return {
            lotId: h.lotId, parcel: h.parcel, harvestedOn: h.day,
            from: own.map((s) => addDays(s.day, s.periodDays!)).sort().at(-1)!,
            because: own.map((s) => ({ kind: 'SPRAY', entryId: s.entryId, product: s.product, day: s.day, periodDays: s.periodDays, parcels: [s.parcel] })),
        };
    });
    return { found, cut: known.cut };
}
