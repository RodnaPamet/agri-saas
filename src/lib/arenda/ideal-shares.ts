/**
 * Ideal shares in a cadastral имот, read down the inheritance chain (#3636).
 *
 * A deed gives each owner an exact fraction of an имот — 1/3, 2/9 — and a
 * deceased owner's fraction passes to the heirs at the fractions recorded for
 * them: a child of three inherits 1/3 OF EACH of the parent's shares. So the
 * holder of record of an имот today is whoever is at the end of that chain,
 * and the parts must still add up exactly, which is why this works in
 * integer fractions and never in decimals (0.333… × 3 is not 1).
 *
 * Pure: the usecase reads the rows and this does the arithmetic, so the
 * rules are tested without a database.
 */
import { codedBadRequest } from '@/lib/errors/types';

export interface Fraction {
    n: number;
    d: number;
}

export interface OwnerNode {
    id: string;
    deceased: boolean;
}

export interface ShareRow {
    ownerId: string;
    propertyId: string;
    n: number;
    d: number;
}

export interface HeirRow {
    deceasedId: string;
    heirId: string;
    n: number;
    d: number;
}

export interface Holding {
    ownerId: string;
    propertyId: string;
    share: Fraction;
    /** The deceased owners the share came through, nearest first; empty when held by deed. */
    via: string[];
    /**
     * The share split by how it was reached: one entry per path, `via` as
     * above. They add up to `share`.
     */
    parts: Array<{ share: Fraction; via: string[] }>;
}

export interface PropertyReading {
    holdings: Holding[];
    /** The имот's total as recorded: 1/1 when the deeds and heirs are complete. */
    total: Fraction;
    /** A deceased owner with no heirs recorded: their part has nobody to pass to. */
    unresolved: string[];
    /** What each deceased owner with heirs passed on, whoever holds it now. */
    passedOn: Map<string, Fraction>;
}

function gcd(a: number, b: number): number {
    let x = Math.abs(a);
    let y = Math.abs(b);
    while (y) [x, y] = [y, x % y];
    return x || 1;
}

export function reduce(f: Fraction): Fraction {
    const g = gcd(f.n, f.d);
    return { n: f.n / g, d: f.d / g };
}

/**
 * The fraction this repo falls back to when an exact one no longer fits a
 * JavaScript integer: the value to twelve decimals. Reached only after several
 * inheritances with unrelated denominators, where the alternative is a product
 * past 2^53 that looks exact and is not.
 */
const APPROX_DENOMINATOR = 1_000_000_000_000;

function fit(n: number, d: number, value: number): Fraction {
    if (Number.isSafeInteger(n) && Number.isSafeInteger(d)) return reduce({ n, d });
    return reduce({ n: Math.round(value * APPROX_DENOMINATOR), d: APPROX_DENOMINATOR });
}

export function multiply(a: Fraction, b: Fraction): Fraction {
    // Cross-reduce first so the products stay small.
    const g1 = gcd(a.n, b.d);
    const g2 = gcd(b.n, a.d);
    return fit((a.n / g1) * (b.n / g2), (a.d / g2) * (b.d / g1), (a.n / a.d) * (b.n / b.d));
}

export function add(a: Fraction, b: Fraction): Fraction {
    const g = gcd(a.d, b.d);
    return fit(a.n * (b.d / g) + b.n * (a.d / g), (a.d / g) * b.d, a.n / a.d + b.n / b.d);
}

/** Rounding above must not turn a complete имот into one that is a hair short. */
function settle(total: Fraction): Fraction {
    return Math.abs(total.n / total.d - 1) < 1e-9 ? { n: 1, d: 1 } : total;
}

/** How many names of the chain a holding carries; the arithmetic has no such limit. */
const MAX_VIA = 12;

/**
 * How many (path, holder) and (deceased, passed on) sums one reading may do. A
 * family register is a few per имот; past this the records describe something
 * that is not one, and this runs on the thread every farm's requests share. The
 * budget covers the whole register, so it leaves room for a land company whose
 * lessors are mostly deceased (25,000 имоти of ten heirs each). A season's rent
 * has the same budget (`rent-season.ts`), because an имот is read again on
 * every contract that names it.
 */
export const MAX_INHERITANCE_STEPS = 300_000;

/** Longest line of deaths followed; each generation is a stack frame. */
export const MAX_INHERITANCE_DEPTH = 1_000;

export const tooComplex = () =>
    codedBadRequest('INHERITANCE_TOO_COMPLEX', 'The recorded inheritance is too complex to divide.');

/** One route a share came by, and how much came by it. */
interface Part {
    share: Fraction;
    via: string[];
}

/** What a share of somebody comes to: who holds it, by which routes, and what each deceased person passed on. */
interface Estate {
    holders: Map<string, Map<string, Part>>;
    passedOn: Map<string, Fraction>;
}

const ZERO: Fraction = { n: 0, d: 1 };

/**
 * Who holds each имот today, and how much. Shares of the same person
 * reached by two paths (a deed AND an inheritance, or two inheritances) are
 * summed into one holding per (owner, имот), keeping the first path as its
 * `via` and every path in `parts`.
 *
 * Each deceased person's estate is divided ONCE and reused. The paths
 * themselves are part of the answer, because rent already paid to somebody who
 * died settles only what came through them, and they multiply with each
 * generation in which the same people inherit from several relatives. So every
 * one is counted against `MAX_INHERITANCE_STEPS`, and records past it are
 * refused rather than followed.
 */
export function holdingsByProperty(
    owners: OwnerNode[],
    shares: ShareRow[],
    heirs: HeirRow[],
): Map<string, PropertyReading> {
    const deceased = new Set(owners.filter((o) => o.deceased).map((o) => o.id));
    const heirsOf = new Map<string, HeirRow[]>();
    for (const h of heirs) {
        const rows = heirsOf.get(h.deceasedId);
        if (rows) rows.push(h);
        else heirsOf.set(h.deceasedId, [h]);
    }

    let steps = 0;
    const spend = () => {
        if (++steps > MAX_INHERITANCE_STEPS) throw tooComplex();
    };
    const blank = (): Estate => ({ holders: new Map(), passedOn: new Map() });

    /** Add `share` of an estate to another, `through` being whose estate the sum is. */
    const pour = (into: Estate, from: Estate, share: Fraction, through: string | null) => {
        for (const [ownerId, parts] of from.holders) {
            let mine = into.holders.get(ownerId);
            if (!mine) into.holders.set(ownerId, (mine = new Map()));
            for (const part of parts.values()) {
                spend();
                const via = through == null ? part.via : [...part.via, through].slice(0, MAX_VIA);
                const key = via.join('\u0000');
                const existing = mine.get(key);
                const amount = multiply(share, part.share);
                if (existing) existing.share = add(existing.share, amount);
                else mine.set(key, { share: amount, via });
            }
        }
        for (const [id, passed] of from.passedOn) {
            spend();
            into.passedOn.set(id, add(into.passedOn.get(id) ?? ZERO, multiply(share, passed)));
        }
    };

    /** Who a whole share of this person's comes to. */
    const estates = new Map<string, Estate>();
    const dividing = new Set<string>();
    const estateOf = (personId: string): Estate => {
        const known = estates.get(personId);
        if (known) return known;
        const rows = deceased.has(personId) ? heirsOf.get(personId) ?? [] : [];
        const estate = blank();
        // Alive, or nobody recorded to pass to, or a cycle in the records: the
        // share stays with this person.
        if (rows.length === 0 || dividing.has(personId)) {
            estate.holders.set(personId, new Map([['', { share: { n: 1, d: 1 }, via: [] }]]));
            return estate;
        }
        if (dividing.size >= MAX_INHERITANCE_DEPTH) throw tooComplex();
        dividing.add(personId);
        for (const h of rows) pour(estate, estateOf(h.heirId), { n: h.n, d: h.d }, personId);
        estate.passedOn.set(personId, add(estate.passedOn.get(personId) ?? ZERO, { n: 1, d: 1 }));
        dividing.delete(personId);
        estates.set(personId, estate);
        return estate;
    };

    const held = new Map<string, Estate>();
    for (const s of shares) {
        let at = held.get(s.propertyId);
        if (!at) held.set(s.propertyId, (at = blank()));
        const share = reduce({ n: s.n, d: s.d });
        if (!deceased.has(s.ownerId)) {
            // Held by a living person: a row of the register, not a step down it.
            let mine = at.holders.get(s.ownerId);
            if (!mine) at.holders.set(s.ownerId, (mine = new Map()));
            mine.set('', { share: add(mine.get('')?.share ?? ZERO, share), via: [] });
        } else {
            pour(at, estateOf(s.ownerId), share, null);
        }
    }

    const out = new Map<string, PropertyReading>();
    for (const [propertyId, { holders, passedOn }] of held) {
        const holdings = [...holders].map(([ownerId, byPath]) => {
            const parts = [...byPath.values()];
            return { ownerId, propertyId, share: parts.reduce((acc, p) => add(acc, p.share), ZERO), via: parts[0].via, parts };
        });
        out.set(propertyId, {
            holdings,
            total: settle(holdings.reduce((acc, h) => add(acc, h.share), ZERO)),
            unresolved: holdings.filter((h) => deceased.has(h.ownerId)).map((h) => h.ownerId),
            passedOn,
        });
    }
    return out;
}

/** «1/3» — how a deed writes a share. */
export function formatFraction(f: Fraction): string {
    return `${f.n}/${f.d}`;
}
