/**
 * An evaluation arm by name, and what "right" means for one question of a
 * record. Pure, so the tests can hold them.
 */
import type { RetrievalRecallOptions } from './retrieval-recall';

type ArmOptions = Pick<RetrievalRecallOptions, 'prefixLength' | 'languageBonus' | 'applicability' | 'preference'>;

/**
 * `default` is what the product runs. The others change ONE thing:
 *   filter-off   without the crop, stage and region filter
 *   bonus-0.05   that language bonus
 *   prefix-4     that keyword prefix; prefix-none, no cut
 *   prefer-bg    Bulgarian preferred whatever the question's language, as the
 *                live route does (only the English set can differ)
 */
export function parseArm(arm: string): ArmOptions {
    if (arm === 'default') return {};
    if (arm === 'filter-off') return { applicability: false };
    if (arm === 'prefer-bg') return { preference: 'route' };
    const [, what, value] = /^(bonus|prefix)-(.+)$/.exec(arm) ?? [];
    if (what === 'bonus') {
        const n = Number(value);
        if (Number.isFinite(n) && n >= 0 && n <= 1) return { languageBonus: n };
    }
    if (what === 'prefix') {
        if (value === 'none') return { prefixLength: null };
        const n = Number(value);
        if (Number.isInteger(n) && n >= 1 && n <= 20) return { prefixLength: n };
    }
    throw new Error(`unknown arm: ${arm}`);
}

/** Each question's result under a metric: `at1` / `at3` / `at5`, `passed`, or a yes/no field of the case. */
export function passedOn(cases: ReadonlyArray<{ id: string }>, metric: string): Map<string, boolean> {
    const k = /^at([135])$/.exec(metric)?.[1];
    return new Map(
        cases.map((row) => {
            const c = row as { id: string } & Record<string, unknown>;
            if (k) {
                if (!('rank' in c)) throw new Error(`${c.id} has no rank: this record is not a retrieval run`);
                return [c.id, typeof c.rank === 'number' && c.rank <= Number(k)];
            }
            if (metric === 'passed') return [c.id, c.agrees === true && c.supported === true && c.cites === true];
            if (typeof c[metric] !== 'boolean') throw new Error(`${c.id} has no ${metric}`);
            return [c.id, c[metric] as boolean];
        }),
    );
}
