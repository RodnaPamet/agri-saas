/**
 * Rent roll & obligations (roadmap 3/3) — the tenant-wide aggregation over the
 * parcel lease register: how much land is leased, the rent due per lessor, and
 * which contracts are expiring soon. Rent is per DECARE, so a lease's seasonal
 * rent = rentAmount × (parcel areaHa × 10), except for a contract paid out per
 * person (#3636): its rent is what «Рента за година» counts on its парцели,
 * which is also what the payouts settle. Read-only; the daily
 * `lease-expiry-sweep` job reuses the expiry query for notifications.
 *
 * Raw SQL (RLS-scoped via runInTenantContext, with an explicit tenant barrier)
 * — the join + area math + GROUP BY don't fit a Prisma findMany, and staying in
 * SQL keeps it a single round-trip.
 */
import type { Prisma } from '@prisma/client';
import type { RequestContext } from '../types';
import { assertCanRead, assertNotWithheld } from '../policies/common';
import { runInTenantContext, type PrismaTx } from '@/lib/db-context';
import { REPORT_DAYS } from '@/lib/agro/lease-expiry';
import { RENT_UNIT_KG, canonicalRentUnit } from '@/lib/agro/rent-units';
import { kg, leasePaidPerPerson, loadRentSeason, money, PAID_PER_PERSON_SELECT, payoutsByLease } from './land-rent';

export interface RentRollLessor {
    lessorName: string;
    lessorEik: string | null;
    /**
     * The unit THIS row is denominated in. Rows are per (lessor × unit), so a
     * lessor renting some parcels in лв/дка and others in кг/дка gets one row
     * each — never a blended number stamped with one unit.
     */
    rentUnit: string | null;
    leaseCount: number;
    leasedDca: number;
    /** Seasonal rent total (Σ rentAmount × dca), or null when no lease priced. */
    rentTotal: number | null;
    /** Paid against this lessor+unit for the season (0 when nothing recorded). */
    paid: number;
    /** rentTotal − paid. Negative means overpaid. */
    outstanding: number;
    /**
     * Paid this season in a unit that is NOT `rentUnit`, per unit: kilograms
     * booked before the lease was changed to euro, say. Never part of `paid`,
     * which settles this row's own obligation, and never dropped either.
     */
    paidOther: Array<{ unit: string; amount: number }>;
}

/** A season total for ONE unit — the roll never sums across units. */
export interface RentRollUnitTotal {
    unit: string | null;
    total: number;
    paid: number;
    outstanding: number;
}

export interface RentRollExpiring {
    leaseId: string;
    parcelId: string;
    parcelName: string;
    lessorName: string;
    kind: 'ARENDA' | 'NAEM';
    endDate: string;
    daysLeft: number;
}

export interface RentRoll {
    totalLeasedDca: number;
    /** Season totals PER UNIT — replaces the old dimensionless `totalRent`. */
    totals: RentRollUnitTotal[];
    activeLeaseCount: number;
    lessorCount: number;
    /** The season the `paid` / `outstanding` figures settle. */
    seasonYear: number;
    /** True when the lease set hit the cap — totals cover the first N only. */
    truncated: boolean;
    /** The cap that applied, so surfaces can say "showing the first N". */
    leaseCap: number;
    byLessor: RentRollLessor[];
    expiringSoon: RentRollExpiring[];
}

// The roll's "expiring soon" horizon is the shared REPORT window (90d).
const DEFAULT_EXPIRING_WITHIN_DAYS = REPORT_DAYS;

/**
 * Correctness bound for the roll. Aggregation happens in this layer (the
 * lessor columns are encrypted, so SQL can't group them), which means a
 * truncated fetch would silently under-report totals. We read one past this
 * cap; going over sets `truncated` so every surface can say so out loud.
 */
export const ROLL_LEASE_CAP = 2000;

/** What `seasonReader` needs of a contract. */
const seasonSelect = (seasonYear: number) => ({
    id: true,
    ...PAID_PER_PERSON_SELECT,
    parcel: { select: { areaHa: true, deletedAt: true } },
    payments: { where: { deletedAt: null, seasonYear }, select: { amountPaid: true, unit: true } },
}) satisfies Prisma.ParcelLeaseSelect;
type SeasonLease = Prisma.ParcelLeaseGetPayload<{ select: ReturnType<typeof seasonSelect> }>;

/** One contract's season: what is owed on it (null when it has no price) and what was paid. */
interface LeaseSeason {
    dca: number;
    rent: number | null;
    paid: number;
    /** Paid in a unit that is not the contract's own. */
    paidOther: Map<string, number>;
}

/**
 * ONE rule for what a contract owes and was paid in a season, asked by the
 * roll and by the reminder about unpaid rent.
 */
async function seasonReader(db: PrismaTx, ctx: RequestContext, seasonYear: number, leases: readonly SeasonLease[]): Promise<(l: SeasonLease) => LeaseSeason> {
    // Rent on a register contract is paid out per PERSON (#3636), so both its
    // rent and what was paid on it come from the register's season: the field
    // on the map and the парцели in the deed rarely have the same area. Asked
    // of the contract and not of the payouts, or the rent would change with
    // the first one. Five more queries, so only when there is such a contract.
    const perPerson = new Set(leases.filter(leasePaidPerPerson).map((l) => l.id));
    const season = perPerson.size > 0 ? await loadRentSeason(db, ctx, seasonYear) : null;
    const paidOut = season ? payoutsByLease(season) : new Map<string, number>();
    return (l) => {
        const dca = Number(l.parcel?.areaHa ?? 0) * 10;
        const amount = l.rentAmount != null ? Number(l.rentAmount) : null;
        // Not in the register's season (it ran in another year): the contract's own figures.
        const rent = (perPerson.has(l.id) ? season?.leaseRent.get(l.id) : undefined) ?? (amount != null ? amount * dca : null);
        // Paid out per person, which is always in the contract's own unit.
        let paid = paidOut.get(l.id) ?? 0;
        // A payment settles the lease only in the lease's own unit. The two
        // can differ: editing a lease's unit leaves its payments as they were
        // booked, and a payment may name another recordable unit. One with no
        // unit was booked in whatever the lease said.
        const paidOther = new Map<string, number>();
        const leaseUnit = canonicalRentUnit(l.rentUnit);
        for (const p of l.payments) {
            const unit = canonicalRentUnit(p.unit) ?? leaseUnit;
            if (unit === null || unit === leaseUnit) paid += Number(p.amountPaid);
            else paidOther.set(unit, (paidOther.get(unit) ?? 0) + Number(p.amountPaid));
        }
        return { dca, rent, paid, paidOther };
    };
}

/**
 * How many аренда contracts still in force have rent left unpaid for the
 * farming year that ended on 1 October of `seasonYear` (#4110). Not counted: a
 * contract that began after it, one with no price, and one paid partly in
 * another unit, where nobody can say what is left.
 */
export async function countUnpaidArenda(ctx: RequestContext, seasonYear: number, now: Date): Promise<number> {
    assertCanRead(ctx);
    return runInTenantContext(ctx, async (db) => {
        const leases = await db.parcelLease.findMany({
            where: {
                tenantId: ctx.tenantId,
                deletedAt: null,
                kind: 'ARENDA',
                parcel: { deletedAt: null },
                AND: [
                    { OR: [{ startDate: null }, { startDate: { lt: new Date(Date.UTC(seasonYear, 9, 1)) } }] },
                    { OR: [{ endDate: null }, { endDate: { gte: now } }] },
                ],
            },
            select: seasonSelect(seasonYear),
            take: ROLL_LEASE_CAP,
        });
        const seasonOf = await seasonReader(db, ctx, seasonYear, leases);
        return leases.filter((l) => {
            const { rent, paid, paidOther } = seasonOf(l);
            const places = canonicalRentUnit(l.rentUnit) === RENT_UNIT_KG ? kg : money;
            return rent != null && paidOther.size === 0 && places(rent - paid) > 0;
        }).length;
    });
}

export async function getRentRoll(
    ctx: RequestContext,
    opts: { expiringWithinDays?: number; locationId?: string; seasonYear?: number } = {},
): Promise<RentRoll> {
    assertCanRead(ctx);
    assertNotWithheld(ctx, 'reports.view');
    const withinDays = opts.expiringWithinDays ?? DEFAULT_EXPIRING_WITHIN_DAYS;
    const seasonYear = opts.seasonYear ?? new Date().getUTCFullYear();

    return runInTenantContext(ctx, async (db) => {
        // ── Why this is NOT raw SQL ───────────────────────────────────────
        // `lessorName` / `lessorEik` are encrypted at rest (Epic B manifest).
        // Raw SQL bypasses the decryption extension, and AES-GCM is
        // randomised — two leases from the same landlord yield DIFFERENT
        // ciphertexts, so `GROUP BY "lessorName"` would emit one group per
        // lease instead of one per landlord. The grouping therefore happens
        // here, over rows Prisma has decrypted.
        //
        // That makes the fetch bound a CORRECTNESS bound, not just a page
        // size: aggregating a truncated set would silently under-report the
        // totals. We read one row past the cap so truncation is detectable,
        // and report it rather than quietly lying.
        const rows = await db.parcelLease.findMany({
            where: {
                tenantId: ctx.tenantId,
                deletedAt: null,
                OR: [{ endDate: null }, { endDate: { gte: new Date() } }],
                parcel: {
                    deletedAt: null,
                    ...(opts.locationId ? { locationId: opts.locationId } : {}),
                },
            },
            select: { lessorName: true, lessorEik: true, ...seasonSelect(seasonYear) },
            take: ROLL_LEASE_CAP + 1,
        });
        const truncated = rows.length > ROLL_LEASE_CAP;
        const leases = truncated ? rows.slice(0, ROLL_LEASE_CAP) : rows;

        const seasonOf = await seasonReader(db, ctx, seasonYear, leases);

        // Aggregate per (lessor × unit) — each lease has exactly one unit, so
        // the groups partition the leases and summing across them never
        // double-counts area or lease counts.
        interface Acc {
            lessorName: string;
            lessorEik: string | null;
            rentUnit: string | null;
            leaseCount: number;
            leasedDca: number;
            rentTotal: number;
            hasRent: boolean;
            paid: number;
            paidOther: Map<string, number>;
        }
        const groups = new Map<string, Acc>();
        for (const l of leases) {
            const { dca, rent, paid, paidOther } = seasonOf(l);
            const key = `${l.lessorName}\u0000${l.lessorEik ?? ''}\u0000${l.rentUnit ?? ''}`;
            const acc = groups.get(key) ?? {
                lessorName: l.lessorName,
                lessorEik: l.lessorEik,
                rentUnit: l.rentUnit,
                leaseCount: 0,
                leasedDca: 0,
                rentTotal: 0,
                hasRent: false,
                paid: 0,
                paidOther: new Map<string, number>(),
            };
            acc.leaseCount += 1;
            acc.leasedDca += dca;
            acc.rentTotal += rent ?? 0;
            acc.hasRent = acc.hasRent || rent != null;
            acc.paid += paid;
            for (const [unit, amount] of paidOther) acc.paidOther.set(unit, (acc.paidOther.get(unit) ?? 0) + amount);
            groups.set(key, acc);
        }

        const byLessor: RentRollLessor[] = [...groups.values()]
            .map((g) => {
                const rentTotal = g.hasRent ? g.rentTotal : null;
                const places = canonicalRentUnit(g.rentUnit) === RENT_UNIT_KG ? kg : money;
                return {
                    lessorName: g.lessorName,
                    lessorEik: g.lessorEik,
                    rentUnit: g.rentUnit,
                    leaseCount: g.leaseCount,
                    leasedDca: g.leasedDca,
                    rentTotal,
                    paid: places(g.paid),
                    outstanding: places((rentTotal ?? 0) - g.paid),
                    paidOther: [...g.paidOther].map(([unit, amount]) => ({ unit, amount: places(amount) })),
                };
            })
            .sort(
                (a, b) =>
                    a.lessorName.localeCompare(b.lessorName, 'bg') ||
                    (a.rentUnit ?? '').localeCompare(b.rentUnit ?? '', 'bg'),
            );

        // Season totals per unit — money and produce are never summed together.
        const totalsByUnit = new Map<string, RentRollUnitTotal>();
        for (const l of byLessor) {
            const key = l.rentUnit ?? '';
            const acc = totalsByUnit.get(key) ?? { unit: l.rentUnit, total: 0, paid: 0, outstanding: 0 };
            acc.total += l.rentTotal ?? 0;
            acc.paid += l.paid;
            acc.outstanding += l.outstanding;
            totalsByUnit.set(key, acc);
        }
        const totals = [...totalsByUnit.values()].filter((t) => t.total !== 0 || t.paid !== 0);

        // Expiring contracts — also Prisma (it selects the encrypted lessor).
        const now = new Date();
        const windowEnd = new Date(now.getTime() + withinDays * 86_400_000);
        const expiringRows = await db.parcelLease.findMany({
            where: {
                tenantId: ctx.tenantId,
                deletedAt: null,
                endDate: { gte: now, lte: windowEnd },
                parcel: {
                    deletedAt: null,
                    ...(opts.locationId ? { locationId: opts.locationId } : {}),
                },
            },
            select: {
                id: true,
                parcelId: true,
                lessorName: true,
                kind: true,
                endDate: true,
                parcel: { select: { name: true } },
            },
            orderBy: { endDate: 'asc' },
            take: 200,
        });

        return {
            totalLeasedDca: byLessor.reduce((s, l) => s + l.leasedDca, 0),
            totals,
            activeLeaseCount: byLessor.reduce((s, l) => s + l.leaseCount, 0),
            // Groups are per (lessor × unit) — count DISTINCT lessors.
            lessorCount: new Set(byLessor.map((l) => `${l.lessorName}\u0000${l.lessorEik ?? ''}`)).size,
            seasonYear,
            truncated,
            leaseCap: ROLL_LEASE_CAP,
            byLessor,
            expiringSoon: expiringRows.map((r) => ({
                leaseId: r.id,
                parcelId: r.parcelId,
                parcelName: r.parcel?.name ?? '',
                lessorName: r.lessorName,
                kind: r.kind as 'ARENDA' | 'NAEM',
                endDate: r.endDate!.toISOString().slice(0, 10),
                daysLeft: Math.ceil((r.endDate!.getTime() - now.getTime()) / 86_400_000),
            })),
        };
    });
}
