/**
 * One season's rent, line by line (#3636): who is owed what on which парцел
 * of which contract, and how much of it has been paid.
 *
 * Always computed for the WHOLE season, and filtered by the caller afterwards.
 * A payment belongs to a contract or to a person, never to one парцел, so
 * placing it on lines needs all of them: sharing it out among only the lines a
 * filter left in would show one землище as paid with another's money.
 *
 * Two kinds of payment land on a line:
 * - one recorded per CONTRACT (before payouts, or outside the register) is
 *   shared by rent over the WHOLE contract. Where part of a парцел has nobody
 *   on record, that part's money is not put on the people who are: it is
 *   named on the note instead;
 * - one recorded per PERSON (`OwnerRentPayout`) goes first to what that
 *   person's lines still lack, in proportion; anything above that is an
 *   overpayment and is spread by rent. A payout to somebody since recorded as
 *   deceased settles the rent that passed to their heirs, or it would be paid
 *   twice.
 *
 * Pure and at full precision: rounding is for whoever shows the figures.
 */
import { RENT_UNIT_EUR, RENT_UNIT_KG } from '@/lib/agro/rent-units';
import type { PropertyReading } from './ideal-shares';

export type PerDcaUnit = typeof RENT_UNIT_EUR | typeof RENT_UNIT_KG;

export type RentUnresolvedReason =
    | 'NO_RATE'
    | 'UNIT_NOT_PER_DCA'
    | 'NO_AREA'
    | 'SHARES_INCOMPLETE'
    | 'NO_HEIRS';

export interface SeasonProperty {
    id: string;
    cadastralId: string;
    locality: string | null;
    landCategory: string | null;
    areaDca: number | null;
    /** The парцел's own rate; null takes the contract's. */
    rate: number | null;
}

export interface SeasonLease {
    id: string;
    /** Null when the contract's unit is not one a rent per дка can be counted in. */
    unit: PerDcaUnit | null;
    rate: number | null;
    properties: SeasonProperty[];
    /** Paid on the contract itself for the season, in its own unit. */
    paid: number;
}

export interface SeasonPayout {
    ownerId: string;
    eur: number;
    /** Produce handed over plus produce paid in money: both settle kg. */
    kg: number;
}

export interface SeasonLine {
    ownerId: string;
    leaseId: string;
    propertyId: string;
    cadastralId: string;
    locality: string | null;
    landCategory: string | null;
    numerator: number;
    denominator: number;
    areaDca: number;
    rate: number;
    unit: PerDcaUnit;
    rent: number;
    contractPaid: number;
    /** Paid out to the person, and to those they inherited this rent from. */
    payoutPaid: number;
    /** The rent on this line that came through each deceased person. */
    inherited: Map<string, number>;
    /** The part of `payoutPaid` that was paid to each of them while alive. */
    paidToDeceased: Map<string, number>;
}

export interface SeasonNote {
    reason: RentUnresolvedReason;
    leaseId: string;
    /** Null for a note about the contract as a whole. */
    property: Pick<SeasonProperty, 'id' | 'cadastralId' | 'locality' | 'landCategory'> | null;
    ownerId: string | null;
    /** SHARES_INCOMPLETE: of the contract's own payments, what falls on the part nobody holds. */
    paid?: { amount: number; unit: PerDcaUnit };
}

export interface RentSeason {
    lines: SeasonLine[];
    notes: SeasonNote[];
    /** Each contract's rent for the season on every парцел that can be counted, held or not. */
    leaseRent: Map<string, number>;
    /** Paid to a person who has no rent in that unit this season (any more). */
    unplaced: Map<string, { eur: number; kg: number }>;
}

/** The rate a парцел is let at: its own, else the contract's. */
function effectiveRate(lease: Pick<SeasonLease, 'rate'>, property: Pick<SeasonProperty, 'rate'>): number | null {
    const rate = property.rate ?? lease.rate;
    return rate != null && Number.isFinite(rate) ? rate : null;
}

/**
 * Is this contract's rent paid out per person (owner, 2026-12-22)? Yes once
 * the register can say who is owed something on it. Otherwise nobody could be
 * paid through «Рента за година», so it keeps payments per contract.
 */
export function isPaidPerPerson(
    lease: Pick<SeasonLease, 'unit' | 'rate'> & {
        properties: Array<Pick<SeasonProperty, 'areaDca' | 'rate'> & { hasOwner: boolean }>;
    },
): boolean {
    return (
        lease.unit != null &&
        lease.properties.some((p) => p.hasOwner && (p.areaDca ?? 0) > 0 && (effectiveRate(lease, p) ?? 0) > 0)
    );
}

export function computeRentSeason(input: {
    leases: SeasonLease[];
    readings: Map<string, PropertyReading>;
    /** Whoever is in the register today; a holding of anybody else is skipped. */
    people: ReadonlySet<string>;
    payouts: SeasonPayout[];
}): RentSeason {
    const lines: SeasonLine[] = [];
    const leaseRent: RentSeason['leaseRent'] = new Map();
    const passedOn = new Map<string, Record<PerDcaUnit, number>>();
    const notes: SeasonNote[] = [];
    const seen = new Set<string>();
    const note = (n: SeasonNote) => {
        const key = `${n.reason}\u0000${n.leaseId}\u0000${n.property?.id ?? ''}\u0000${n.ownerId ?? ''}`;
        if (seen.has(key)) return;
        seen.add(key);
        notes.push(n);
    };

    for (const lease of input.leases) {
        const { unit } = lease;
        if (unit == null) {
            note({ reason: 'UNIT_NOT_PER_DCA', leaseId: lease.id, property: null, ownerId: null });
            continue;
        }
        const onLease: SeasonLine[] = [];
        const missing: Array<{ note: SeasonNote; rent: number }> = [];
        let whole = 0;
        for (const p of lease.properties) {
            const at = {
                leaseId: lease.id,
                property: { id: p.id, cadastralId: p.cadastralId, locality: p.locality, landCategory: p.landCategory },
            };
            const rate = effectiveRate(lease, p);
            if (rate == null) {
                note({ reason: 'NO_RATE', ...at, ownerId: null });
                continue;
            }
            if (p.areaDca == null || !(p.areaDca > 0)) {
                note({ reason: 'NO_AREA', ...at, ownerId: null });
                continue;
            }
            const reading = input.readings.get(p.id);
            for (const id of reading?.unresolved ?? []) note({ reason: 'NO_HEIRS', ...at, ownerId: id });
            for (const [id, share] of reading?.passedOn ?? []) {
                const acc = passedOn.get(id) ?? { [RENT_UNIT_EUR]: 0, [RENT_UNIT_KG]: 0 };
                acc[unit] += (p.areaDca * rate * share.n) / share.d;
                passedOn.set(id, acc);
            }
            let held = 0;
            let complete = reading != null && reading.total.n >= reading.total.d;
            for (const h of reading?.holdings ?? []) {
                if (!input.people.has(h.ownerId)) {
                    complete = false;
                    continue;
                }
                held += (p.areaDca * rate * h.share.n) / h.share.d;
                const areaDca = (p.areaDca * h.share.n) / h.share.d;
                onLease.push({
                    ownerId: h.ownerId,
                    leaseId: lease.id,
                    propertyId: p.id,
                    cadastralId: p.cadastralId,
                    locality: p.locality,
                    landCategory: p.landCategory,
                    numerator: h.share.n,
                    denominator: h.share.d,
                    areaDca,
                    rate,
                    unit,
                    rent: areaDca * rate,
                    contractPaid: 0,
                    payoutPaid: 0,
                    inherited: new Map([...h.inherited].map(([id, s]) => [id, (p.areaDca! * rate * s.n) / s.d])),
                    paidToDeceased: new Map(),
                });
            }
            // Shares on record may come to more than the whole парцел, and are
            // then owed for all of it.
            const rent = Math.max(p.areaDca * rate, held);
            whole += rent;
            if (!complete) missing.push({ note: { reason: 'SHARES_INCOMPLETE', ...at, ownerId: null }, rent: rent - held });
        }
        for (const m of missing) {
            const amount = whole > 0 ? (lease.paid * m.rent) / whole : 0;
            note(amount > 0 ? { ...m.note, paid: { amount, unit } } : m.note);
        }
        if (whole > 0) {
            leaseRent.set(lease.id, whole);
            for (const l of onLease) l.contractPaid = (lease.paid * l.rent) / whole;
        }
        lines.push(...onLease);
    }

    return { lines, notes, leaseRent, unplaced: placePayouts(lines, passedOn, input.payouts) };
}

/** Put each person's payouts on their lines; returns what had no line to go on. */
function placePayouts(
    lines: SeasonLine[],
    passedOn: Map<string, Record<PerDcaUnit, number>>,
    payouts: SeasonPayout[],
): RentSeason['unplaced'] {
    const unplaced: RentSeason['unplaced'] = new Map();
    if (payouts.length === 0) return unplaced;

    const paid = new Map<string, Record<PerDcaUnit, number>>();
    for (const p of payouts) {
        const acc = paid.get(p.ownerId) ?? { [RENT_UNIT_EUR]: 0, [RENT_UNIT_KG]: 0 };
        acc[RENT_UNIT_EUR] += p.eur;
        acc[RENT_UNIT_KG] += p.kg;
        paid.set(p.ownerId, acc);
    }
    const linesOf = new Map<string, SeasonLine[]>();
    const heirLinesOf = new Map<string, SeasonLine[]>();
    const push = (m: Map<string, SeasonLine[]>, id: string, l: SeasonLine) => {
        const at = m.get(id);
        if (at) at.push(l);
        else m.set(id, [l]);
    };
    for (const l of lines) {
        push(linesOf, l.ownerId, l);
        for (const id of l.inherited.keys()) push(heirLinesOf, id, l);
    }

    const keep = (ownerId: string, unit: PerDcaUnit, left: number) => {
        // A remainder of floating point, not of money.
        if (left < 1e-6) return;
        const acc = unplaced.get(ownerId) ?? { eur: 0, kg: 0 };
        acc[unit === RENT_UNIT_EUR ? 'eur' : 'kg'] += left;
        unplaced.set(ownerId, acc);
    };

    const own: Array<[string, PerDcaUnit, number, SeasonLine[]]> = [];
    for (const [ownerId, amounts] of paid) {
        for (const unit of [RENT_UNIT_EUR, RENT_UNIT_KG] as const) {
            const amount = amounts[unit];
            if (!(amount > 0)) continue;
            const ownLines = (linesOf.get(ownerId) ?? []).filter((l) => l.unit === unit);
            const passed = passedOn.get(ownerId)?.[unit] ?? 0;
            if (ownLines.some((l) => l.rent > 0) || !(passed > 0)) {
                own.push([ownerId, unit, amount, ownLines]);
                continue;
            }
            // Paid while the owner was alive. The heirs' lines take it before
            // their own payouts; the part passed to nobody on record stays with
            // the deceased until that heir is entered.
            const heirs = (heirLinesOf.get(ownerId) ?? []).filter((l) => l.unit === unit);
            const weights = heirs.map((l) => l.inherited.get(ownerId) ?? 0);
            const reached = weights.reduce((a, b) => a + b, 0);
            const share = amount * Math.min(1, reached / passed);
            const left = placeAmount(heirs, weights, share, (l, part) =>
                l.paidToDeceased.set(ownerId, (l.paidToDeceased.get(ownerId) ?? 0) + part),
            );
            keep(ownerId, unit, amount - share + left);
        }
    }
    for (const [ownerId, unit, amount, ownLines] of own) {
        keep(ownerId, unit, placeAmount(ownLines, ownLines.map((l) => l.rent), amount));
    }
    return unplaced;
}

/**
 * Spread one amount over lines, each counted for its weight (the rent on it
 * this payment can settle): first by what still lacks, then what is over by
 * weight. Returns the amount when there is nothing to put it on.
 */
function placeAmount(
    lines: SeasonLine[],
    weights: number[],
    amount: number,
    placed?: (line: SeasonLine, part: number) => void,
): number {
    if (!(amount > 0)) return 0;
    const weight = weights.reduce((a, b) => a + b, 0);
    if (!(weight > 0)) return amount;
    const lacks = lines.map((l, i) =>
        l.rent > 0 ? (Math.max(0, l.rent - l.contractPaid - l.payoutPaid) * weights[i]) / l.rent : 0,
    );
    const lacking = lacks.reduce((a, b) => a + b, 0);
    const covered = Math.min(amount, lacking);
    const over = amount - covered;
    lines.forEach((l, i) => {
        const part = (lacking > 0 ? (covered * lacks[i]) / lacking : 0) + (over * weights[i]) / weight;
        l.payoutPaid += part;
        placed?.(l, part);
    });
    return 0;
}
