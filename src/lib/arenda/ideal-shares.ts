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

export function multiply(a: Fraction, b: Fraction): Fraction {
    // Cross-reduce first so the products stay small.
    const g1 = gcd(a.n, b.d);
    const g2 = gcd(b.n, a.d);
    return reduce({ n: (a.n / g1) * (b.n / g2), d: (a.d / g2) * (b.d / g1) });
}

export function add(a: Fraction, b: Fraction): Fraction {
    const g = gcd(a.d, b.d);
    return reduce({ n: a.n * (b.d / g) + b.n * (a.d / g), d: (a.d / g) * b.d });
}

/** A chain longer than this is a cycle in the records, not a family. */
const MAX_DEPTH = 12;

/**
 * Who holds each имот today, and how much. Shares of the same person
 * reached by two paths (a deed AND an inheritance, or two inheritances) are
 * summed into one holding per (owner, имот), keeping the first path.
 */
export function holdingsByProperty(
    owners: OwnerNode[],
    shares: ShareRow[],
    heirs: HeirRow[],
): Map<string, PropertyReading> {
    const deceased = new Set(owners.filter((o) => o.deceased).map((o) => o.id));
    const heirsOf = new Map<string, HeirRow[]>();
    for (const h of heirs) heirsOf.set(h.deceasedId, [...(heirsOf.get(h.deceasedId) ?? []), h]);

    const addTo = (m: Map<string, Fraction>, id: string, f: Fraction) => m.set(id, add(m.get(id) ?? { n: 0, d: 1 }, f));

    const out = new Map<string, PropertyReading>();
    const reading = (propertyId: string): PropertyReading => {
        let r = out.get(propertyId);
        if (!r) {
            r = { holdings: [], total: { n: 0, d: 1 }, unresolved: [], passedOn: new Map() };
            out.set(propertyId, r);
        }
        return r;
    };

    const place = (ownerId: string, propertyId: string, share: Fraction, via: string[], depth: number) => {
        const r = reading(propertyId);
        const passes = deceased.has(ownerId) && depth < MAX_DEPTH;
        const next = passes ? heirsOf.get(ownerId) ?? [] : [];
        if (passes && next.length > 0) {
            addTo(r.passedOn, ownerId, share);
            for (const h of next) {
                place(h.heirId, propertyId, multiply(share, { n: h.n, d: h.d }), [ownerId, ...via], depth + 1);
            }
            return;
        }
        if (deceased.has(ownerId) && !r.unresolved.includes(ownerId)) r.unresolved.push(ownerId);
        const existing = r.holdings.find((x) => x.ownerId === ownerId);
        if (!existing) {
            r.holdings.push({ ownerId, propertyId, share, via, parts: [{ share, via }] });
            return;
        }
        existing.share = add(existing.share, share);
        const path = via.join('\u0000');
        const part = existing.parts.find((x) => x.via.join('\u0000') === path);
        if (part) part.share = add(part.share, share);
        else existing.parts.push({ share, via });
    };

    for (const s of shares) place(s.ownerId, s.propertyId, reduce({ n: s.n, d: s.d }), [], 0);
    for (const r of out.values()) {
        r.total = r.holdings.reduce((acc, h) => add(acc, h.share), { n: 0, d: 1 });
    }
    return out;
}

/** «1/3» — how a deed writes a share. */
export function formatFraction(f: Fraction): string {
    return `${f.n}/${f.d}`;
}
