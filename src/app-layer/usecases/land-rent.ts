/**
 * «Рента за година» — each person's rent from the «Аренда» register (#3636;
 * owner decisions 2026-12-21):
 *
 * - The RATE is the contract's own rent per дка (`ParcelLease.rentAmount` in
 *   `€/дка` or `кг/дка`); an имот on the contract may carry its own
 *   (`LeaseProperty.rentAmount`), in the contract's unit.
 * - A person's rent = the имот's area × their share of it, read down the heirs
 *   (`holdingsByProperty`) × the rate.
 * - Rent in kind stays in kg; the farm may type a price per tonne for the
 *   season (`RentProducePrice`) to see it in EUR as well. Never a market price.
 * - What a person has been paid is what was paid out to them (`rent-payouts.ts`)
 *   and to anybody they have since inherited from, plus their part, by rent,
 *   of anything recorded on a contract before rent was paid per person (owner,
 *   2026-12-22). The arithmetic is `rent-season.ts`.
 *
 * Everything that cannot be counted is listed, never silently dropped: a
 * contract with no rate or a unit that is not per дка, an имот with no area,
 * an имот whose shares on record add up to less than the whole, and a deceased
 * owner with no heirs recorded (their share is counted to them, marked).
 */
import type { RequestContext } from '../types';
import { assertCanRead, assertCanWrite } from '../policies/common';
import type { Prisma } from '@prisma/client';
import { runInTenantContext, type PrismaTx } from '@/lib/db-context';
import { logEvent } from '../events/audit';
import { canonicalRentUnit, RENT_UNIT_EUR, RENT_UNIT_KG } from '@/lib/agro/rent-units';
import { holdingsByProperty, type HeirRow, type ShareRow } from '@/lib/arenda/ideal-shares';
import {
    computeRentSeason,
    isPaidPerPerson,
    kg,
    money,
    round,
    type PerDcaUnit,
    type RentSeason,
    type RentUnresolvedReason,
    type SeasonLine,
} from '@/lib/arenda/rent-season';
import type { RentPriceInput } from '../schemas/land-rent.schemas';

/** As the rent roll: a bound that is a CORRECTNESS bound, reported if hit. */
export const RENT_LEASE_CAP = 2000;
const MAX_OWNERS = 5_000;
/** One payout per person per season is the usual case; a few is common. */
const PAYOUT_CAP = 20_000;

export interface RentUnresolved {
    reason: RentUnresolvedReason | 'PAYMENT_NOT_SHARED';
    leaseId: string | null;
    lessorName: string | null;
    propertyId: string | null;
    cadastralId: string | null;
    ownerId: string | null;
    fullName: string | null;
    /** Paid on the contract itself for a part of the парцел nobody on record holds. */
    paidEur: number | null;
    paidKg: number | null;
    /** `PAYMENT_NOT_SHARED` only: how much, and in what unit. */
    amount: number | null;
    unit: string | null;
}

/** Part of what a person was paid that went to somebody they have since inherited from. */
export interface PaidToDeceased {
    ownerId: string;
    fullName: string;
    eur: number;
    kg: number;
}

export interface OwnerRentLine {
    leaseId: string;
    propertyId: string;
    cadastralId: string;
    locality: string | null;
    landCategory: string | null;
    numerator: number;
    denominator: number;
    /** The person's part of the имот's area: area × share. */
    areaDca: number;
    rate: number;
    unit: PerDcaUnit;
    rent: number;
}

export interface OwnerRent {
    ownerId: string;
    fullName: string;
    deceased: boolean;
    lines: OwnerRentLine[];
    areaDca: number;
    rentEur: number;
    rentKg: number;
    /** `rentKg` at the season's typed price; null when no price is typed. */
    rentKgInEur: number | null;
    paidEur: number;
    paidKg: number;
    dueEur: number;
    dueKg: number;
    /** Counted in `paidEur` / `paidKg`. */
    paidToDeceased: PaidToDeceased[];
}

export interface OwnerRentRoll {
    seasonYear: number;
    producePricePerTonneEur: number | null;
    owners: OwnerRent[];
    totals: {
        areaDca: number;
        rentEur: number;
        rentKg: number;
        rentKgInEur: number | null;
        paidEur: number;
        paidKg: number;
        dueEur: number;
        dueKg: number;
    };
    unresolved: RentUnresolved[];
    /** What the filters can be set to, from the whole season (not the filtered rows). */
    options: {
        leases: Array<{ id: string; lessorName: string }>;
        localities: string[];
        landCategories: string[];
    };
    truncated: boolean;
    /** The bound `truncated` refers to. */
    leaseCap: number;
}

export interface OwnerRentFilters {
    seasonYear: number;
    leaseId?: string;
    locality?: string;
    landCategory?: string;
}

export { kg, money };
const dca = (v: number) => round(v, 4);

/** A lease runs in a season when it has started by its end and not ended before its start. */
function seasonWindow(year: number) {
    return { start: new Date(Date.UTC(year, 0, 1)), end: new Date(Date.UTC(year, 11, 31, 23, 59, 59, 999)) };
}

/** The contract's unit when a rent per дка can be counted in it, else null. */
function perDcaUnit(lease: { rentUnit: string | null; rentUnitRaw: string | null }): PerDcaUnit | null {
    const unit = canonicalRentUnit(lease.rentUnit ?? lease.rentUnitRaw);
    return unit === RENT_UNIT_EUR || unit === RENT_UNIT_KG ? unit : null;
}

/** What `leasePaidPerPerson` reads, for a contract any caller is selecting. */
export const PAID_PER_PERSON_SELECT = {
    rentAmount: true,
    rentUnit: true,
    rentUnitRaw: true,
    properties: {
        where: { property: { deletedAt: null } },
        select: {
            rentAmount: true,
            property: {
                select: {
                    areaDca: true,
                    shares: { where: { owner: { deletedAt: null } }, select: { id: true }, take: 1 },
                },
            },
        },
    },
} satisfies Prisma.ParcelLeaseSelect;

/**
 * Whether this contract's rent is paid out per person in «Рента за година»
 * rather than on the contract. ONE rule, asked by the write that refuses a
 * payment and by the list that hides the form for it.
 */
export function leasePaidPerPerson(
    lease: Prisma.ParcelLeaseGetPayload<{ select: typeof PAID_PER_PERSON_SELECT }> & { parcel: { deletedAt: Date | null } },
): boolean {
    if (lease.parcel.deletedAt) return false;
    return isPaidPerPerson({
        unit: perDcaUnit(lease),
        rate: lease.rentAmount != null ? Number(lease.rentAmount) : null,
        properties: lease.properties.map((lp) => ({
            areaDca: lp.property.areaDca != null ? Number(lp.property.areaDca) : null,
            rate: lp.rentAmount != null ? Number(lp.rentAmount) : null,
            hasOwner: lp.property.shares.length > 0,
        })),
    });
}

export interface LoadedRentSeason extends RentSeason {
    leases: Array<{ id: string; lessorName: string; properties: Array<{ locality: string | null; landCategory: string | null }> }>;
    /** Everyone with a line or a payout, including people since removed from the register. */
    people: Map<string, { fullName: string; deceased: boolean }>;
    /** Paid on a contract in a unit its rent is not counted in: on nobody's line, so named. */
    otherPayments: Array<{ leaseId: string; amount: number; unit: string | null }>;
    pricePerTonneEur: number | null;
    truncated: boolean;
}

/**
 * Read one season and place every payment on it. Takes the caller's
 * transaction: recording a payout reads the season it is about to write to.
 */
export async function loadRentSeason(db: PrismaTx, ctx: RequestContext, seasonYear: number): Promise<LoadedRentSeason> {
    const { start, end } = seasonWindow(seasonYear);
    // Not raw SQL: `lessorName` and the register's names are decrypted by
    // the Prisma extension (see `rent-roll.ts`).
    const [rows, owners, shares, heirs, price, payoutRows] = await Promise.all([
        db.parcelLease.findMany({
            where: {
                tenantId: ctx.tenantId,
                deletedAt: null,
                parcel: { deletedAt: null },
                properties: { some: { property: { deletedAt: null } } },
                AND: [
                    { OR: [{ startDate: null }, { startDate: { lte: end } }] },
                    { OR: [{ endDate: null }, { endDate: { gte: start } }] },
                ],
            },
            select: {
                id: true,
                lessorName: true,
                rentAmount: true,
                rentUnit: true,
                rentUnitRaw: true,
                properties: {
                    where: { property: { deletedAt: null } },
                    select: {
                        rentAmount: true,
                        property: {
                            select: { id: true, cadastralId: true, areaDca: true, locality: true, landCategory: true },
                        },
                    },
                },
                payments: {
                    where: { deletedAt: null, seasonYear },
                    select: { amountPaid: true, unit: true },
                },
            },
            orderBy: { id: 'asc' },
            take: RENT_LEASE_CAP + 1,
        }),
        db.landOwner.findMany({
            where: { tenantId: ctx.tenantId, deletedAt: null },
            select: { id: true, fullName: true, deceasedAt: true },
            take: MAX_OWNERS,
        }),
        db.landOwnerShare.findMany({
            where: { tenantId: ctx.tenantId, owner: { deletedAt: null }, property: { deletedAt: null } },
            select: { ownerId: true, propertyId: true, shareNumerator: true, shareDenominator: true },
            take: 50_000,
        }),
        db.landOwnerHeir.findMany({
            where: { tenantId: ctx.tenantId },
            select: { deceasedId: true, heirId: true, shareNumerator: true, shareDenominator: true },
            take: 10_000,
        }),
        db.rentProducePrice.findUnique({
            where: { tenantId_seasonYear: { tenantId: ctx.tenantId, seasonYear } },
            select: { pricePerTonneEur: true },
        }),
        db.ownerRentPayout.findMany({
            where: { tenantId: ctx.tenantId, seasonYear, deletedAt: null },
            select: {
                ownerId: true,
                amountEur: true,
                amountKg: true,
                convertedKg: true,
                // Not limited to people still in the register: money that was
                // paid stays paid when its owner's card is removed.
                owner: { select: { fullName: true, deceasedAt: true } },
            },
            orderBy: { id: 'asc' },
            take: PAYOUT_CAP + 1,
        }),
    ]);
    const leases = rows.slice(0, RENT_LEASE_CAP);
    const payouts = payoutRows.slice(0, PAYOUT_CAP);

    const otherPayments = leases.flatMap((l) => {
        const own = perDcaUnit(l);
        const byUnit = new Map<string | null, number>();
        for (const pay of l.payments) {
            const unit = canonicalRentUnit(pay.unit) ?? own;
            if (unit === null || unit !== own) byUnit.set(unit, (byUnit.get(unit) ?? 0) + Number(pay.amountPaid));
        }
        return [...byUnit].map(([unit, amount]) => ({ leaseId: l.id, unit, amount: unit === RENT_UNIT_KG ? kg(amount) : money(amount) }));
    });
    const season = computeRentSeason({
        leases: leases.map((l) => {
            const unit = perDcaUnit(l);
            return {
                id: l.id,
                unit,
                rate: l.rentAmount != null ? Number(l.rentAmount) : null,
                properties: l.properties.map((lp) => ({
                    id: lp.property.id,
                    cadastralId: lp.property.cadastralId,
                    locality: lp.property.locality,
                    landCategory: lp.property.landCategory,
                    areaDca: lp.property.areaDca != null ? Number(lp.property.areaDca) : null,
                    rate: lp.rentAmount != null ? Number(lp.rentAmount) : null,
                })),
                paid: l.payments
                    .filter((pay) => (canonicalRentUnit(pay.unit) ?? unit) === unit)
                    .reduce((sum, pay) => sum + Number(pay.amountPaid), 0),
            };
        }),
        readings: holdingsByProperty(
            owners.map((o) => ({ id: o.id, deceased: o.deceasedAt != null })),
            shares.map<ShareRow>((s) => ({ ownerId: s.ownerId, propertyId: s.propertyId, n: s.shareNumerator, d: s.shareDenominator })),
            heirs.map<HeirRow>((h) => ({ deceasedId: h.deceasedId, heirId: h.heirId, n: h.shareNumerator, d: h.shareDenominator })),
        ),
        people: new Set(owners.map((o) => o.id)),
        payouts: payouts.map((p) => ({
            ownerId: p.ownerId,
            eur: Number(p.amountEur),
            kg: Number(p.amountKg) + Number(p.convertedKg),
        })),
    });

    const people: LoadedRentSeason['people'] = new Map();
    for (const p of payouts) people.set(p.ownerId, { fullName: p.owner.fullName, deceased: p.owner.deceasedAt != null });
    for (const o of owners) people.set(o.id, { fullName: o.fullName, deceased: o.deceasedAt != null });

    return {
        ...season,
        leases: leases.map((l) => ({
            id: l.id,
            lessorName: l.lessorName,
            properties: l.properties.map((lp) => ({ locality: lp.property.locality, landCategory: lp.property.landCategory })),
        })),
        people,
        otherPayments: otherPayments.filter((p) => p.amount > 0),
        pricePerTonneEur: price ? Number(price.pricePerTonneEur) : null,
        truncated: rows.length > RENT_LEASE_CAP || payoutRows.length > PAYOUT_CAP,
    };
}

export async function getOwnerRentRoll(ctx: RequestContext, filters: OwnerRentFilters): Promise<OwnerRentRoll> {
    assertCanRead(ctx);
    const { seasonYear } = filters;
    const season = await runInTenantContext(ctx, (db) => loadRentSeason(db, ctx, seasonYear));
    const { people, pricePerTonneEur } = season;

    const keepLease = (id: string) => !filters.leaseId || id === filters.leaseId;
    const keepProperty = (p: { locality: string | null; landCategory: string | null }) =>
        (!filters.locality || p.locality === filters.locality) &&
        (!filters.landCategory || p.landCategory === filters.landCategory);
    const unfiltered = !filters.leaseId && !filters.locality && !filters.landCategory;

    const linesOf = new Map<string, SeasonLine[]>();
    for (const line of season.lines) {
        if (!keepLease(line.leaseId) || !keepProperty(line)) continue;
        const own = linesOf.get(line.ownerId);
        if (own) own.push(line);
        else linesOf.set(line.ownerId, [line]);
    }
    // Paid, but with no rent in that unit this season: nothing to filter it
    // by, so it shows only when everything does.
    if (unfiltered) for (const id of season.unplaced.keys()) if (!linesOf.has(id)) linesOf.set(id, []);

    const owners = [...linesOf].map(([ownerId, lines]): OwnerRent => {
        const extra = (unfiltered && season.unplaced.get(ownerId)) || { eur: 0, kg: 0 };
        const sum = (unit: PerDcaUnit, pick: (l: SeasonLine) => number) =>
            lines.reduce((s, l) => (l.unit === unit ? s + pick(l) : s), 0);
        const paid = (l: SeasonLine) => l.contractPaid + l.payoutPaid;
        const deceasedPaid = new Map<string, { eur: number; kg: number }>();
        for (const l of lines) {
            for (const [id, amount] of l.paidToDeceased) {
                const acc = deceasedPaid.get(id) ?? { eur: 0, kg: 0 };
                acc[l.unit === RENT_UNIT_EUR ? 'eur' : 'kg'] += amount;
                deceasedPaid.set(id, acc);
            }
        }
        const rentEur = money(sum(RENT_UNIT_EUR, (l) => l.rent));
        const rentKg = kg(sum(RENT_UNIT_KG, (l) => l.rent));
        const paidEur = money(sum(RENT_UNIT_EUR, paid) + extra.eur);
        const paidKg = kg(sum(RENT_UNIT_KG, paid) + extra.kg);
        return {
            ownerId,
            fullName: people.get(ownerId)?.fullName ?? '',
            deceased: people.get(ownerId)?.deceased ?? false,
            lines: lines
                .map((l) => ({
                    leaseId: l.leaseId,
                    propertyId: l.propertyId,
                    cadastralId: l.cadastralId,
                    locality: l.locality,
                    landCategory: l.landCategory,
                    numerator: l.numerator,
                    denominator: l.denominator,
                    areaDca: dca(l.areaDca),
                    rate: l.rate,
                    unit: l.unit,
                    rent: l.unit === RENT_UNIT_EUR ? money(l.rent) : kg(l.rent),
                }))
                .sort((a, b) => a.cadastralId.localeCompare(b.cadastralId) || a.leaseId.localeCompare(b.leaseId)),
            areaDca: dca(lines.reduce((s, l) => s + l.areaDca, 0)),
            rentEur,
            rentKg,
            rentKgInEur: inEur(rentKg, pricePerTonneEur),
            paidEur,
            paidKg,
            // From the rounded figures beside it, so the three add up on the
            // page and paying exactly what is due leaves nothing.
            dueEur: money(rentEur - paidEur),
            dueKg: kg(rentKg - paidKg),
            paidToDeceased: [...deceasedPaid].map(([id, sums]) => ({
                ownerId: id,
                fullName: people.get(id)?.fullName ?? '',
                eur: money(sums.eur),
                kg: kg(sums.kg),
            })),
        };
    });
    owners.sort((a, b) => a.fullName.localeCompare(b.fullName, 'bg') || a.ownerId.localeCompare(b.ownerId));

    const total = (pick: (o: OwnerRent) => number) => owners.reduce((s, o) => s + pick(o), 0);
    const rentKgTotal = kg(total((o) => o.rentKg));
    const lessorOf = new Map(season.leases.map((l) => [l.id, l.lessorName]));
    const shownLeases = new Set(season.leases.filter((l) => l.properties.some(keepProperty)).map((l) => l.id));
    const distinct = (values: Array<string | null>) =>
        [...new Set(values.filter((v): v is string => !!v))].sort((a, b) => a.localeCompare(b, 'bg'));
    const properties = season.leases.flatMap((l) => l.properties);
    return {
        seasonYear,
        producePricePerTonneEur: pricePerTonneEur,
        owners,
        totals: {
            areaDca: dca(total((o) => o.areaDca)),
            rentEur: money(total((o) => o.rentEur)),
            rentKg: rentKgTotal,
            rentKgInEur: inEur(rentKgTotal, pricePerTonneEur),
            paidEur: money(total((o) => o.paidEur)),
            paidKg: kg(total((o) => o.paidKg)),
            dueEur: money(total((o) => o.dueEur)),
            dueKg: kg(total((o) => o.dueKg)),
        },
        unresolved: [
            ...season.notes.filter((n) => keepLease(n.leaseId) && (!n.property || keepProperty(n.property))).map((n) => ({
                reason: n.reason,
                leaseId: n.leaseId,
                lessorName: lessorOf.get(n.leaseId) ?? null,
                propertyId: n.property?.id ?? null,
                cadastralId: n.property?.cadastralId ?? null,
                ownerId: n.ownerId,
                fullName: n.ownerId ? (people.get(n.ownerId)?.fullName ?? '') : null,
                paidEur: n.paid?.unit === RENT_UNIT_EUR ? money(n.paid.amount) : null,
                paidKg: n.paid?.unit === RENT_UNIT_KG ? kg(n.paid.amount) : null,
                amount: null,
                unit: null,
            })),
            ...season.otherPayments
                .filter((p) => keepLease(p.leaseId) && shownLeases.has(p.leaseId))
                .map((p) => ({
                    reason: 'PAYMENT_NOT_SHARED' as const,
                    leaseId: p.leaseId,
                    lessorName: lessorOf.get(p.leaseId) ?? null,
                    propertyId: null,
                    cadastralId: null,
                    ownerId: null,
                    fullName: null,
                    paidEur: null,
                    paidKg: null,
                    amount: p.amount,
                    unit: p.unit,
                })),
        ],
        options: {
            leases: season.leases
                .map(({ id, lessorName }) => ({ id, lessorName }))
                .sort((a, b) => a.lessorName.localeCompare(b.lessorName, 'bg') || a.id.localeCompare(b.id)),
            localities: distinct(properties.map((p) => p.locality)),
            landCategories: distinct(properties.map((p) => p.landCategory)),
        },
        truncated: season.truncated,
        leaseCap: RENT_LEASE_CAP,
    };
}

/**
 * What each contract's rent took of the season's payouts, for whoever compares
 * it with the contract's rent (the rent roll).
 */
export function payoutsByLease(season: Pick<RentSeason, 'lines'>): Map<string, number> {
    const out = new Map<string, number>();
    for (const l of season.lines) out.set(l.leaseId, (out.get(l.leaseId) ?? 0) + l.payoutPaid);
    return out;
}

/** Rent in kind at a price per tonne; null when no price is typed. */
export function inEur(kilograms: number, pricePerTonneEur: number | null): number | null {
    return pricePerTonneEur != null ? money((kilograms / 1000) * pricePerTonneEur) : null;
}

/** Set, or clear with null, the season's price per tonne for rent in kind. */
export async function setRentProducePrice(
    ctx: RequestContext,
    input: RentPriceInput,
): Promise<{ seasonYear: number; pricePerTonneEur: number | null }> {
    assertCanWrite(ctx);
    return runInTenantContext(ctx, async (db) => {
        const key = { tenantId_seasonYear: { tenantId: ctx.tenantId, seasonYear: input.seasonYear } };
        if (input.pricePerTonneEur == null) {
            await db.rentProducePrice.deleteMany({ where: { tenantId: ctx.tenantId, seasonYear: input.seasonYear } });
        } else {
            await db.rentProducePrice.upsert({
                where: key,
                create: { tenantId: ctx.tenantId, seasonYear: input.seasonYear, pricePerTonneEur: input.pricePerTonneEur },
                update: { pricePerTonneEur: input.pricePerTonneEur },
            });
        }
        await logEvent(db, ctx, {
            action: 'RENT_PRODUCE_PRICE_SET',
            entityType: 'RentProducePrice',
            entityId: String(input.seasonYear),
            details: `Rent in kind price for ${input.seasonYear}: ${input.pricePerTonneEur ?? 'cleared'}`,
            detailsJson: { category: 'entity_lifecycle', entityName: 'RentProducePrice', operation: 'updated', summary: 'Set the rent in kind price' },
        });
        return { seasonYear: input.seasonYear, pricePerTonneEur: input.pricePerTonneEur ?? null };
    });
}
