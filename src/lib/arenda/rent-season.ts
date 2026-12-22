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
 *   deceased settles the rent that came to their heirs through them, or it
 *   would be paid twice.
 *
 * Pure, and at full precision: rounding is for whoever shows the figures. The
 * one exception is `settles`: a rent paid to the last cent shown is paid.
 */
import { RENT_UNIT_EUR, RENT_UNIT_KG } from '@/lib/agro/rent-units';
import { MAX_INHERITANCE_STEPS, tooComplex, type PropertyReading } from './ideal-shares';

export const round = (v: number, places: number) => {
    const f = 10 ** places;
    // 1e-6 so that half a cent reached by two different sums rounds one way:
    // floating point leaves one a hair above the half and the other below.
    // `+ 0` turns a rounded -0 into 0, which would print as «-0».
    return Math.round(v * f + 1e-6) / f + 0;
};
/** How a sum of rent is shown and paid: EUR to a cent, kg to a tenth. */
export const money = (v: number) => round(v, 2);
export const kg = (v: number) => round(v, 1);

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

/** The rent on a line that came by one path: by deed (`via` empty) or through those who died. */
export interface SeasonPart {
    rent: number;
    /** What the contract and payouts to the people in `via` have settled of it. */
    paid: number;
    /** Nearest first, as in `Holding`. */
    via: string[];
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
    /** `rent`, split by how the person came to it. */
    parts: SeasonPart[];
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
    let steps = 0;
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
            steps += reading ? reading.passedOn.size + reading.holdings.reduce((n, h) => n + h.parts.length, 0) : 0;
            if (steps > MAX_INHERITANCE_STEPS) throw tooComplex();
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
                    parts: h.parts.map(({ share, via }) => ({ rent: (p.areaDca! * rate * share.n) / share.d, paid: 0, via })),
                    paidToDeceased: new Map(),
                });
            }
            // Shares on record may come to more than the whole парцел, and are
            // then owed for all of it.
            const rent = Math.max(p.areaDca * rate, held);
            whole += rent;
            if (!complete) missing.push({ note: { reason: 'SHARES_INCOMPLETE', ...at, ownerId: null }, rent: rent - held });
        }
        // As in `split`: paid in full on paper is paid in full.
        const paid = settles(whole, lease.paid, unit) ? whole : lease.paid;
        for (const m of missing) {
            const amount = whole > 0 ? (paid * m.rent) / whole : 0;
            note(amount > 0 ? { ...m.note, paid: { amount, unit } } : m.note);
        }
        if (whole > 0) {
            leaseRent.set(lease.id, whole);
            for (const l of onLease) {
                l.contractPaid = (paid * l.rent) / whole;
                for (const part of l.parts) part.paid = (paid * part.rent) / whole;
            }
        }
        lines.push(...onLease);
    }

    return { lines, notes, leaseRent, unplaced: placePayouts(lines, passedOn, input.payouts) };
}

/**
 * Put each person's payouts on the rent they settle; returns what had none.
 *
 * A payout to somebody since recorded as deceased settles the rent that came
 * through them and nothing else its holder has. Ancestors go first: what
 * passed from a grandparent through a parent can be settled by either's
 * payouts, and the parent's have their own rent to go to.
 */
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
    const through = new Map<string, Array<{ line: SeasonLine; part: SeasonPart }>>();
    const ancestors = new Map<string, number>();
    const push = <T>(m: Map<string, T[]>, id: string, v: T) => {
        const at = m.get(id);
        if (at) at.push(v);
        else m.set(id, [v]);
    };
    for (const line of lines) {
        push(linesOf, line.ownerId, line);
        for (const part of line.parts) {
            for (const id of new Set(part.via)) {
                push(through, id, { line, part });
                ancestors.set(id, Math.max(ancestors.get(id) ?? 0, part.via.length - 1 - part.via.indexOf(id)));
            }
        }
    }

    const keep = (ownerId: string, unit: PerDcaUnit, left: number) => {
        // A remainder of floating point, not of money.
        if (left < 1e-6) return;
        const acc = unplaced.get(ownerId) ?? { eur: 0, kg: 0 };
        acc[unit === RENT_UNIT_EUR ? 'eur' : 'kg'] += left;
        unplaced.set(ownerId, acc);
    };

    const own: Array<[string, PerDcaUnit, number, SeasonLine[]]> = [];
    const inherited: Array<[string, PerDcaUnit, number, number]> = [];
    for (const [ownerId, amounts] of paid) {
        for (const unit of [RENT_UNIT_EUR, RENT_UNIT_KG] as const) {
            const amount = amounts[unit];
            if (!(amount > 0)) continue;
            const ownLines = (linesOf.get(ownerId) ?? []).filter((l) => l.unit === unit);
            const passed = passedOn.get(ownerId)?.[unit] ?? 0;
            if (ownLines.some((l) => l.rent > 0) || !(passed > 0)) own.push([ownerId, unit, amount, ownLines]);
            else inherited.push([ownerId, unit, amount, passed]);
        }
    }
    inherited.sort(([a], [b]) => (ancestors.get(a) ?? 0) - (ancestors.get(b) ?? 0));
    for (const [ownerId, unit, amount, passed] of inherited) {
        const at = (through.get(ownerId) ?? []).filter(({ line }) => line.unit === unit);
        // The part passed to nobody on record stays with the deceased until
        // that heir is entered.
        const reached = at.reduce((s, { part }) => s + part.rent, 0);
        const whole = settles(passed, amount, unit) ? passed : amount;
        const share = whole * Math.min(1, reached / passed);
        const placed = split(at.map(({ part }) => part), share, unit);
        if (!placed) {
            keep(ownerId, unit, amount);
            continue;
        }
        at.forEach(({ line, part }, i) => {
            part.paid += placed[i];
            line.payoutPaid += placed[i];
            line.paidToDeceased.set(ownerId, (line.paidToDeceased.get(ownerId) ?? 0) + placed[i]);
        });
        keep(ownerId, unit, whole - share);
    }
    for (const [ownerId, unit, amount, ownLines] of own) {
        const placed = split(ownLines.map((l) => ({ rent: l.rent, paid: l.contractPaid + l.payoutPaid })), amount, unit);
        if (!placed) keep(ownerId, unit, amount);
        else ownLines.forEach((l, i) => { l.payoutPaid += placed[i]; });
    }
    return unplaced;
}

/**
 * Split one amount over what it can settle: first by what each still lacks,
 * then what is over by rent. Null when there is no rent to put it on.
 *
 * An amount that brings the paid figure to the rent figure, both as shown, is
 * taken for exactly what lacks. Whole cents rarely are, and the part of a cent
 * left would come back as 0,01 due once the page is narrowed to one местност
 * or the rent passes to heirs.
 */
function split(items: Array<{ rent: number; paid: number }>, amount: number, unit: PerDcaUnit): number[] | null {
    const rent = items.reduce((s, x) => s + x.rent, 0);
    if (!(rent > 0)) return null;
    const paid = items.reduce((s, x) => s + x.paid, 0);
    const exact = settles(rent, paid + amount, unit) ? Math.max(0, rent - paid) : amount;
    const lacks = items.map((x) => Math.max(0, x.rent - x.paid));
    const lacking = lacks.reduce((a, b) => a + b, 0);
    const covered = Math.min(exact, lacking);
    return items.map((x, i) => (lacking > 0 ? (covered * lacks[i]) / lacking : 0) + ((exact - covered) * x.rent) / rent);
}

/**
 * Is this paid the whole rent? Yes when the two figures are shown the same, and
 * when what is between them is what rounding one payment leaves: rent paid in
 * full to two people, and since passed to one, differs by that much.
 */
function settles(rent: number, paid: number, unit: PerDcaUnit): boolean {
    if (!(paid > 0)) return false;
    const [shown, half] = unit === RENT_UNIT_EUR ? [money, 0.005] : [kg, 0.05];
    const over = paid - rent;
    return shown(rent) === shown(paid) || (over > -half + 1e-6 && over < half + 1e-6);
}
