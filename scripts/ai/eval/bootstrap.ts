/**
 * Two runs compared question by question.
 *
 * Totals hide what moved: 38 and 40 of 44 can be two wins, or nine wins and
 * seven losses. So the arms are paired by question id, and the difference
 * carries a 95% interval from a paired bootstrap: the questions are resampled
 * with replacement, both arms' results for a question moving together. The
 * resampling is seeded, so the same two records always give the same interval.
 *
 * An interval that includes zero means these questions do not show a
 * difference, not that there is none.
 */
export interface PairedComparison {
    /** Questions both runs measured. */
    questions: number;
    /** Measured by one run alone, by id; left out of every figure. */
    unpaired: string[];
    a: number;
    b: number;
    /** Ids b got right and a did not. */
    wins: string[];
    /** Ids a got right and b did not. */
    losses: string[];
    /** (b - a) / questions; null over no question. */
    difference: number | null;
    /** 95% interval of `difference`; null over no question. */
    ci95: [number, number] | null;
    resamples: number;
    seed: number;
}

export const BOOTSTRAP_RESAMPLES = 10_000;
export const BOOTSTRAP_SEED = 20261224;

/** mulberry32: a small seeded generator, so an interval can be recomputed. */
export function seededRandom(seed: number): () => number {
    let s = seed >>> 0;
    return () => {
        s = (s + 0x6d2b79f5) >>> 0;
        let t = s;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
    };
}

const round = (v: number) => Math.round(v * 10_000) / 10_000;

export function comparePaired(
    a: ReadonlyMap<string, boolean>,
    b: ReadonlyMap<string, boolean>,
    { resamples = BOOTSTRAP_RESAMPLES, seed = BOOTSTRAP_SEED }: { resamples?: number; seed?: number } = {},
): PairedComparison {
    const ids = [...a.keys()].filter((id) => b.has(id)).sort();
    const unpaired = [...a.keys()].filter((id) => !b.has(id)).concat([...b.keys()].filter((id) => !a.has(id))).sort();
    const deltas = ids.map((id) => Number(b.get(id)) - Number(a.get(id)));
    let ci95: PairedComparison['ci95'] = null;
    if (ids.length > 0) {
        const random = seededRandom(seed);
        const means = new Float64Array(resamples);
        for (let r = 0; r < resamples; r++) {
            let sum = 0;
            for (let i = 0; i < deltas.length; i++) sum += deltas[Math.floor(random() * deltas.length)];
            means[r] = sum / deltas.length;
        }
        means.sort();
        ci95 = [round(means[Math.floor(0.025 * resamples)]), round(means[Math.ceil(0.975 * resamples) - 1])];
    }
    const right = (m: ReadonlyMap<string, boolean>) => ids.filter((id) => m.get(id)).length;
    return {
        questions: ids.length,
        unpaired,
        a: right(a),
        b: right(b),
        wins: ids.filter((_, i) => deltas[i] > 0),
        losses: ids.filter((_, i) => deltas[i] < 0),
        difference: ids.length === 0 ? null : round((right(b) - right(a)) / ids.length),
        ci95,
        resamples,
        seed,
    };
}
