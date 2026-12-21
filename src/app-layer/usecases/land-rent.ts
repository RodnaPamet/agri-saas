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
 * - Payments are still entered per CONTRACT (until the payouts part), so what
 *   a person has been paid is the contract's payments for the season shared
 *   out in proportion to each holder's rent on it — said so on the page.
 *
 * Everything that cannot be counted is listed, never silently dropped: a
 * contract with no rate or a unit that is not per дка, an имот with no area,
 * an имот whose shares on record add up to less than the whole, and a deceased
 * owner with no heirs recorded (their share is counted to them, marked).
 */
import type { RequestContext } from '../types';
import { assertCanRead, assertCanWrite } from '../policies/common';
import { runInTenantContext } from '@/lib/db-context';
import { logEvent } from '../events/audit';
import { canonicalRentUnit, RENT_UNIT_EUR, RENT_UNIT_KG } from '@/lib/agro/rent-units';
import { holdingsByProperty, type HeirRow, type ShareRow } from '@/lib/arenda/ideal-shares';
import type { RentPriceInput } from '../schemas/land-rent.schemas';

/** As the rent roll: a bound that is a CORRECTNESS bound, reported if hit. */
export const RENT_LEASE_CAP = 2000;
const MAX_OWNERS = 5_000;

export type RentUnresolvedReason =
    | 'NO_RATE'
    | 'UNIT_NOT_PER_DCA'
    | 'NO_AREA'
    | 'SHARES_INCOMPLETE'
    | 'NO_HEIRS';

export interface RentUnresolved {
    reason: RentUnresolvedReason;
    leaseId: string | null;
    lessorName: string | null;
    propertyId: string | null;
    cadastralId: string | null;
    ownerId: string | null;
    fullName: string | null;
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
    unit: typeof RENT_UNIT_EUR | typeof RENT_UNIT_KG;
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

const round = (v: number, places: number) => {
    const f = 10 ** places;
    return Math.round(v * f) / f;
};
const money = (v: number) => round(v, 2);
const kg = (v: number) => round(v, 1);
const dca = (v: number) => round(v, 4);

/** A lease runs in a season when it has started by its end and not ended before its start. */
function seasonWindow(year: number) {
    return { start: new Date(Date.UTC(year, 0, 1)), end: new Date(Date.UTC(year, 11, 31, 23, 59, 59, 999)) };
}

export async function getOwnerRentRoll(ctx: RequestContext, filters: OwnerRentFilters): Promise<OwnerRentRoll> {
    assertCanRead(ctx);
    const { seasonYear } = filters;
    const { start, end } = seasonWindow(seasonYear);

    return runInTenantContext(ctx, async (db) => {
        // Not raw SQL: `lessorName` and the register's names are decrypted by
        // the Prisma extension (see `rent-roll.ts`).
        const [rows, owners, shares, heirs, price] = await Promise.all([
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
        ]);
        const truncated = rows.length > RENT_LEASE_CAP;
        const leases = truncated ? rows.slice(0, RENT_LEASE_CAP) : rows;
        const pricePerTonne = price ? Number(price.pricePerTonneEur) : null;

        const person = new Map(owners.map((o) => [o.id, o]));
        const readings = holdingsByProperty(
            owners.map((o) => ({ id: o.id, deceased: o.deceasedAt != null })),
            shares.map<ShareRow>((s) => ({ ownerId: s.ownerId, propertyId: s.propertyId, n: s.shareNumerator, d: s.shareDenominator })),
            heirs.map<HeirRow>((h) => ({ deceasedId: h.deceasedId, heirId: h.heirId, n: h.shareNumerator, d: h.shareDenominator })),
        );

        const localities = new Set<string>();
        const categories = new Set<string>();
        for (const l of leases) {
            for (const lp of l.properties) {
                if (lp.property.locality) localities.add(lp.property.locality);
                if (lp.property.landCategory) categories.add(lp.property.landCategory);
            }
        }

        const unresolved: RentUnresolved[] = [];
        const seenUnresolved = new Set<string>();
        const note = (u: RentUnresolved) => {
            const key = `${u.reason}\u0000${u.leaseId ?? ''}\u0000${u.propertyId ?? ''}\u0000${u.ownerId ?? ''}`;
            if (seenUnresolved.has(key)) return;
            seenUnresolved.add(key);
            unresolved.push(u);
        };
        const byOwner = new Map<string, OwnerRent>();
        const paidShares = new Map<string, { eur: number; kg: number }>();

        for (const lease of leases) {
            if (filters.leaseId && lease.id !== filters.leaseId) continue;
            const unit = canonicalRentUnit(lease.rentUnit ?? lease.rentUnitRaw);
            const leaseNote = { leaseId: lease.id, lessorName: lease.lessorName };
            if (unit !== RENT_UNIT_EUR && unit !== RENT_UNIT_KG) {
                note({ reason: 'UNIT_NOT_PER_DCA', ...leaseNote, propertyId: null, cadastralId: null, ownerId: null, fullName: null });
                continue;
            }
            // Each holder's rent on THIS lease, to share its payments out.
            const onLease = new Map<string, number>();
            for (const lp of lease.properties) {
                const p = lp.property;
                if (filters.locality && p.locality !== filters.locality) continue;
                if (filters.landCategory && p.landCategory !== filters.landCategory) continue;
                const where = { ...leaseNote, propertyId: p.id, cadastralId: p.cadastralId };
                const rate = lp.rentAmount != null ? Number(lp.rentAmount) : lease.rentAmount != null ? Number(lease.rentAmount) : null;
                if (rate == null || !Number.isFinite(rate)) {
                    note({ reason: 'NO_RATE', ...where, ownerId: null, fullName: null });
                    continue;
                }
                const area = p.areaDca != null ? Number(p.areaDca) : null;
                if (area == null || !(area > 0)) {
                    note({ reason: 'NO_AREA', ...where, ownerId: null, fullName: null });
                    continue;
                }
                const reading = readings.get(p.id);
                if (!reading || reading.total.n < reading.total.d) {
                    note({ reason: 'SHARES_INCOMPLETE', ...where, ownerId: null, fullName: null });
                }
                for (const id of reading?.unresolved ?? []) {
                    note({ reason: 'NO_HEIRS', ...where, ownerId: id, fullName: person.get(id)?.fullName ?? '' });
                }
                for (const h of reading?.holdings ?? []) {
                    const who = person.get(h.ownerId);
                    if (!who) continue;
                    const part = (area * h.share.n) / h.share.d;
                    const rent = part * rate;
                    const row = byOwner.get(h.ownerId) ?? blankOwner(h.ownerId, who.fullName, who.deceasedAt != null);
                    row.lines.push({
                        leaseId: lease.id,
                        propertyId: p.id,
                        cadastralId: p.cadastralId,
                        locality: p.locality,
                        landCategory: p.landCategory,
                        numerator: h.share.n,
                        denominator: h.share.d,
                        areaDca: dca(part),
                        rate,
                        unit,
                        rent: unit === RENT_UNIT_EUR ? money(rent) : kg(rent),
                    });
                    row.areaDca += part;
                    if (unit === RENT_UNIT_EUR) row.rentEur += rent;
                    else row.rentKg += rent;
                    byOwner.set(h.ownerId, row);
                    onLease.set(h.ownerId, (onLease.get(h.ownerId) ?? 0) + rent);
                }
            }

            // The lease's payments, in its own unit, shared out by rent.
            const leaseRent = [...onLease.values()].reduce((a, b) => a + b, 0);
            if (leaseRent > 0) {
                const paid = lease.payments
                    .filter((pay) => (canonicalRentUnit(pay.unit) ?? unit) === unit)
                    .reduce((sum, pay) => sum + Number(pay.amountPaid), 0);
                for (const [ownerId, rent] of onLease) {
                    const acc = paidShares.get(ownerId) ?? { eur: 0, kg: 0 };
                    if (unit === RENT_UNIT_EUR) acc.eur += (paid * rent) / leaseRent;
                    else acc.kg += (paid * rent) / leaseRent;
                    paidShares.set(ownerId, acc);
                }
            }
        }

        const result: OwnerRent[] = [...byOwner.values()].map((o) => {
            const paid = paidShares.get(o.ownerId) ?? { eur: 0, kg: 0 };
            return {
                ...o,
                lines: o.lines.sort((a, b) => a.cadastralId.localeCompare(b.cadastralId) || a.leaseId.localeCompare(b.leaseId)),
                areaDca: dca(o.areaDca),
                rentEur: money(o.rentEur),
                rentKg: kg(o.rentKg),
                rentKgInEur: pricePerTonne != null ? money((o.rentKg / 1000) * pricePerTonne) : null,
                paidEur: money(paid.eur),
                paidKg: kg(paid.kg),
                dueEur: money(o.rentEur - paid.eur),
                dueKg: kg(o.rentKg - paid.kg),
            };
        });
        result.sort((a, b) => a.fullName.localeCompare(b.fullName, 'bg') || a.ownerId.localeCompare(b.ownerId));

        const sum = (pick: (o: OwnerRent) => number) => result.reduce((s, o) => s + pick(o), 0);
        const rentKgTotal = sum((o) => o.rentKg);
        return {
            seasonYear,
            producePricePerTonneEur: pricePerTonne,
            owners: result,
            totals: {
                areaDca: dca(sum((o) => o.areaDca)),
                rentEur: money(sum((o) => o.rentEur)),
                rentKg: kg(rentKgTotal),
                rentKgInEur: pricePerTonne != null ? money((rentKgTotal / 1000) * pricePerTonne) : null,
                paidEur: money(sum((o) => o.paidEur)),
                paidKg: kg(sum((o) => o.paidKg)),
                dueEur: money(sum((o) => o.dueEur)),
                dueKg: kg(sum((o) => o.dueKg)),
            },
            unresolved,
            options: {
                leases: leases
                    .map((l) => ({ id: l.id, lessorName: l.lessorName }))
                    .sort((a, b) => a.lessorName.localeCompare(b.lessorName, 'bg') || a.id.localeCompare(b.id)),
                localities: [...localities].sort((a, b) => a.localeCompare(b, 'bg')),
                landCategories: [...categories].sort((a, b) => a.localeCompare(b, 'bg')),
            },
            truncated,
            leaseCap: RENT_LEASE_CAP,
        };
    });
}

function blankOwner(ownerId: string, fullName: string, deceased: boolean): OwnerRent {
    return {
        ownerId,
        fullName,
        deceased,
        lines: [],
        areaDca: 0,
        rentEur: 0,
        rentKg: 0,
        rentKgInEur: null,
        paidEur: 0,
        paidKg: 0,
        dueEur: 0,
        dueKg: 0,
    };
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
