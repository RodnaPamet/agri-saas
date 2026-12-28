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

/**
 * `periodUnknown`: another spray there has no period recorded, so `from` is a «not
 * before» and not permission (#4060). It is among the reasons.
 */
export type FieldConclusion =
    /** Not to be harvested on the day asked about, and from which day it may be. */
    | { code: 'HARVEST_WAITS'; from: string; periodUnknown: boolean; because: Reason[] }
    /** A harvest that is planned falls inside a waiting period. */
    | { code: 'PLAN_TOO_EARLY'; planned: string; from: string; periodUnknown: boolean; because: Reason[] }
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
    /** Sprays with no period that stand on a day, on these parcels or on all. */
    const unsureOn = (when: string, parcelIds?: ReadonlySet<string>) => known.all('unsure')
        .filter(({ of }) => of[1] === when && (parcelIds?.has(String(of[0])) ?? true)).map(({ of }) => String(of[2]));
    if (waits.length > 0) {
        const open = unsureOn(day);
        conclusions.push({ code: 'HARVEST_WAITS', from: latest(waits), periodUnknown: open.length > 0, because: said([...waits, ...open]) });
    }

    const early = new Map<string, string[]>();
    for (const found of known.all('planTooEarly')) {
        const task = String(found.of[0]);
        early.set(task, [...(early.get(task) ?? []), String(found.of[2])]);
    }
    for (const [taskId, ids] of early) {
        const plan = planOf.get(taskId)!;
        const open = unsureOn(plan.day, new Set(plans.filter((p) => p.id === taskId).map((p) => p.parcelId)));
        conclusions.push({
            code: 'PLAN_TOO_EARLY', planned: plan.day, from: latest(ids), periodUnknown: open.length > 0,
            because: [{ kind: 'TASK', taskId, title: plan.title, day: plan.day }, ...said([...ids, ...open])],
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
    /** Not before this day, by the periods recorded. */
    from: string;
    /** A spray before it has no period recorded, so nobody can say that it was late enough. */
    periodUnknown: boolean;
    because: Extract<Reason, { kind: 'SPRAY' }>[];
}

/** A harvest nobody can judge: only sprays with no period recorded stood before it. */
export type UnclearGrain = Omit<EarlyGrain, 'from' | 'periodUnknown'>;

/**
 * Which harvests in a batch were too early, through every blend (#4041). A seed
 * harvested too early is not in the grain grown from it, so only blends are followed.
 */
export function earlyGrainIn(
    lotId: string,
    harvests: readonly HarvestLot[],
    blends: readonly { from: string; into: string }[],
    sprays: readonly SprayRecord[],
): { found: EarlyGrain[]; unclear: UnclearGrain[]; cut: boolean } {
    const byId = new Map(sprays.map((spray) => [spray.id, spray]));
    const known = conclude(
        [
            ...harvests.map((h) => fact('harvested', h.lotId, h.parcelId, h.day)),
            ...blends.map((b) => fact('blended', b.from, b.into)),
            ...sprays.flatMap((s) => [fact('spray', s.id, s.parcelId, s.day), s.periodDays === null ? fact('noPeriod', s.id) : fact('period', s.id, s.periodDays)]),
        ],
        FIELD_RULES,
    );
    const bySource = new Map<string, string[]>();
    for (const { of } of [...known.all('holds'), ...known.all('mayHold')]) {
        if (of[0] === lotId) bySource.set(String(of[2]), [...(bySource.get(String(of[2])) ?? []), String(of[1])]);
    }
    const found: EarlyGrain[] = [];
    const unclear: UnclearGrain[] = [];
    for (const h of harvests) {
        const own = (bySource.get(h.lotId) ?? []).map((id) => byId.get(id)!);
        if (own.length === 0) continue;
        const harvest: UnclearGrain = {
            lotId: h.lotId, parcel: h.parcel, harvestedOn: h.day,
            because: own.map((s) => ({ kind: 'SPRAY', entryId: s.entryId, product: s.product, day: s.day, periodDays: s.periodDays, parcels: [s.parcel] })),
        };
        const from = own.flatMap((s) => (s.periodDays === null ? [] : [addDays(s.day, s.periodDays)])).sort().at(-1);
        if (from === undefined) unclear.push(harvest);
        else found.push({ ...harvest, from, periodUnknown: own.some((s) => s.periodDays === null) });
    }
    return { found, unclear, cut: known.cut };
}
