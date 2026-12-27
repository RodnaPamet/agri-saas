/**
 * Facts, rules, and what follows from them, with the reasons (#4041).
 *
 * A fact is a name and its values: `spray(S1, P1, 2026-06-01)`. A rule says that
 * when some facts hold together, another does. Rules are run until nothing new
 * follows, so one may build on another, or on itself: a blend of a blend.
 *
 * Every conclusion keeps the facts it was first drawn from, so `because` walks back
 * to the records. This is the useful part of «Tensor Logic» (Domingos, arXiv
 * 2510.12269) without its tensors: the joins are ordinary ones.
 *
 * Bounded. A run that was cut says so (`cut`), and then only what it found is known,
 * never that there is no more.
 */
export type Value = string | number;

export interface Fact {
    readonly is: string;
    readonly of: readonly Value[];
}

/** A variable of a rule: the same name is the same value everywhere in it. */
export interface Variable {
    readonly v: string;
}
export const v = (name: string): Variable => ({ v: name });

export interface Pattern {
    readonly is: string;
    readonly of: readonly (Value | Variable)[];
}

export type Bound = Readonly<Record<string, Value>>;

export interface Rule {
    readonly then: Pattern;
    readonly when: readonly Pattern[];
    /** What must also be true of the values, a comparison of two days for example. */
    readonly where?: (bound: Bound) => boolean;
}

export interface Conclusions {
    /** Every fact of this name, given and concluded, in the order found. */
    readonly all: (is: string) => readonly Fact[];
    /** The given facts it rests on, each once, in the order of the rule. A given fact rests on itself. */
    readonly because: (fact: Fact) => readonly Fact[];
    readonly cut: boolean;
}

/** Joins tried in one run. Far over what a farm's records need. */
export const MOST_STEPS = 400_000;

const keyOf = (fact: Fact) => JSON.stringify([fact.is, ...fact.of]);
const isVariable = (term: Value | Variable): term is Variable => typeof term === 'object';

function bind(pattern: Pattern, fact: Fact, bound: Bound): Bound | null {
    if (pattern.is !== fact.is || pattern.of.length !== fact.of.length) return null;
    const next: Record<string, Value> = { ...bound };
    for (const [i, term] of pattern.of.entries()) {
        const value = fact.of[i]!;
        const wanted = isVariable(term) ? next[term.v] : term;
        if (wanted === undefined && isVariable(term)) next[term.v] = value;
        else if (wanted !== value) return null;
    }
    return next;
}

export function conclude(given: readonly Fact[], rules: readonly Rule[], most = MOST_STEPS): Conclusions {
    const byName = new Map<string, Fact[]>();
    const from = new Map<string, readonly Fact[]>();
    /** `name|place|value` → the facts with that value there, so a join does not read them all. */
    const byValue = new Map<string, Fact[]>();
    const add = (fact: Fact, reasons: readonly Fact[]): boolean => {
        const key = keyOf(fact);
        if (from.has(key)) return false;
        from.set(key, reasons);
        byName.set(fact.is, [...(byName.get(fact.is) ?? []), fact]);
        fact.of.forEach((value, i) => {
            const at = JSON.stringify([fact.is, i, value]);
            const held = byValue.get(at);
            if (held) held.push(fact);
            else byValue.set(at, [fact]);
        });
        return true;
    };
    const candidates = (pattern: Pattern, bound: Bound): readonly Fact[] => {
        for (const [i, term] of pattern.of.entries()) {
            const value = isVariable(term) ? bound[term.v] : term;
            if (value !== undefined) return byValue.get(JSON.stringify([pattern.is, i, value])) ?? [];
        }
        return byName.get(pattern.is) ?? [];
    };

    let fresh = given.filter((fact) => add(fact, []));
    let steps = 0;
    let cut = false;
    while (fresh.length > 0 && !cut) {
        const next: Fact[] = [];
        for (const rule of rules) {
            // Something new has to take part, or it was concluded a round ago.
            for (const [at, first] of rule.when.entries()) {
                const rest = rule.when.map((pattern, i) => ({ pattern, i })).filter(({ i }) => i !== at);
                const join = (i: number, bound: Bound, used: readonly (readonly [number, Fact])[]): void => {
                    if (cut) return;
                    if (i === rest.length) {
                        if (rule.where && !rule.where(bound)) return;
                        const fact: Fact = { is: rule.then.is, of: rule.then.of.map((term) => (isVariable(term) ? bound[term.v]! : term)) };
                        if (add(fact, [...used].sort((a, b) => a[0] - b[0]).map(([, reason]) => reason))) next.push(fact);
                        return;
                    }
                    for (const fact of [...candidates(rest[i]!.pattern, bound)]) {
                        if (++steps > most) return void (cut = true);
                        const more = bind(rest[i]!.pattern, fact, bound);
                        if (more) join(i + 1, more, [...used, [rest[i]!.i, fact]]);
                    }
                };
                for (const fact of fresh) {
                    if (cut || ++steps > most) { cut = true; break; }
                    const bound = bind(first, fact, {});
                    if (bound) join(0, bound, [[at, fact]]);
                }
            }
        }
        fresh = next;
    }

    return {
        cut,
        all: (is) => byName.get(is) ?? [],
        because: (fact) => {
            const leaves = new Map<string, Fact>();
            const seen = new Set<string>();
            const walk = (one: Fact) => {
                const key = keyOf(one);
                if (seen.has(key)) return;
                seen.add(key);
                const reasons = from.get(key) ?? [];
                if (reasons.length === 0) leaves.set(key, one);
                else reasons.forEach(walk);
            };
            walk(fact);
            return [...leaves.values()];
        },
    };
}
