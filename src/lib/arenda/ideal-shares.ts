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
}

export interface PropertyReading {
    holdings: Holding[];
    /** The имот's total as recorded: 1/1 when the deeds and heirs are complete. */
    total: Fraction;
    /** A deceased owner with no heirs recorded: their part has nobody to pass to. */
    unresolved: string[];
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
 * How many (holder, deceased) sums one reading may do. A family register is a
 * few per имот; past this the records describe something that is not one, and
 * this runs on the thread every farm's requests share. The budget covers the
 * whole register, so it leaves room for a land company whose lessors are mostly
 * deceased (25,000 имоти of ten heirs each) and still ends well under a second.
 */
export const MAX_INHERITANCE_STEPS = 500_000;

/** Longest line of deaths followed; each generation is a stack frame. */
export const MAX_INHERITANCE_DEPTH = 1_000;

const tooComplex = () =>
    codedBadRequest('INHERITANCE_TOO_COMPLEX', 'The recorded inheritance is too complex to divide.');

interface Part {
    share: Fraction;
    via: string[];
}

/**
 * Who holds each имот today, and how much. Shares of the same person
 * reached by two paths (a deed AND an inheritance, or two inheritances) are
 * summed into one holding per (owner, имот), keeping the first path.
 *
 * Each deceased person's estate is divided ONCE and reused, so the work follows
 * the number of heirs recorded. Following every path instead multiplies with
 * each generation in which the same people inherit from several relatives.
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
    const put = (into: Map<string, Part>, ownerId: string, share: Fraction, via: string[]) => {
        const existing = into.get(ownerId);
        if (existing) existing.share = add(existing.share, share);
        else into.set(ownerId, { share, via });
    };

    /** Who a whole share of this person's comes to. */
    const estates = new Map<string, Map<string, Part>>();
    const dividing = new Set<string>();
    const estateOf = (personId: string): Map<string, Part> => {
        const known = estates.get(personId);
        if (known) return known;
        const rows = deceased.has(personId) ? heirsOf.get(personId) ?? [] : [];
        const parts = new Map<string, Part>();
        // Alive, or nobody recorded to pass to, or a cycle in the records: the
        // share stays with this person.
        if (rows.length === 0 || dividing.has(personId)) {
            parts.set(personId, { share: { n: 1, d: 1 }, via: [] });
            return parts;
        }
        if (dividing.size >= MAX_INHERITANCE_DEPTH) throw tooComplex();
        dividing.add(personId);
        for (const h of rows) {
            for (const [ownerId, part] of estateOf(h.heirId)) {
                spend();
                put(parts, ownerId, multiply({ n: h.n, d: h.d }, part.share), [...part.via, personId].slice(0, MAX_VIA));
            }
        }
        dividing.delete(personId);
        estates.set(personId, parts);
        return parts;
    };
    const spend = () => {
        if (++steps > MAX_INHERITANCE_STEPS) {
            throw tooComplex();
        }
    };

    const held = new Map<string, Map<string, Part>>();
    for (const s of shares) {
        let parts = held.get(s.propertyId);
        if (!parts) held.set(s.propertyId, (parts = new Map()));
        const share = reduce({ n: s.n, d: s.d });
        for (const [ownerId, part] of estateOf(s.ownerId)) {
            if (ownerId !== s.ownerId) spend();
            put(parts, ownerId, multiply(share, part.share), part.via);
        }
    }

    const out = new Map<string, PropertyReading>();
    for (const [propertyId, parts] of held) {
        const holdings = [...parts].map(([ownerId, p]) => ({ ownerId, propertyId, share: p.share, via: p.via }));
        out.set(propertyId, {
            holdings,
            total: settle(holdings.reduce((acc, h) => add(acc, h.share), { n: 0, d: 1 })),
            unresolved: holdings.filter((h) => deceased.has(h.ownerId)).map((h) => h.ownerId),
        });
    }
    return out;
}

/** «1/3» — how a deed writes a share. */
export function formatFraction(f: Fraction): string {
    return `${f.n}/${f.d}`;
}
