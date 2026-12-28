/**
 * Rent paid out per PERSON for a season (#3636; owner decisions, 2026-12-22).
 *
 * - For a contract whose парцели and owners are in the register, this is where
 *   its rent is paid; `recordLeasePayment` refuses it there.
 * - Rent in kind may be paid in money at the season's typed price per tonne.
 *   The kg are what is settled; the server works out the EUR and saves the
 *   price beside it, so a later change of price never rewrites a receipt.
 * - Somebody else may take it in the owner's place: named on the receipt, and
 *   counted to the owner.
 * - More than is due may be paid (an advance, a rounding up) and shows as
 *   overpaid. A payout in a unit the person is owed nothing in is refused: it
 *   is the wrong person, the wrong season or the wrong field.
 * - A payment tried again under the key it was first sent with is the same
 *   payment: it returns the payout already recorded.
 */
import type { Prisma } from '@prisma/client';
import type { RequestContext } from '../types';
import { assertCanRead, assertCanWrite } from '../policies/common';
import { sanitizePlainText } from '@/lib/security/sanitize';
import { runInTenantContext } from '@/lib/db-context';
import { logEvent } from '../events/audit';
import { codedBadRequest, codedNotFound } from '@/lib/errors/types';
import { RENT_UNIT_EUR, RENT_UNIT_KG } from '@/lib/agro/rent-units';
import type { RentPayoutInput } from '../schemas/land-rent.schemas';
import { lockLandRegister, requireOwner } from './land-owners';
import { inEur, loadRentSeason } from './land-rent';

const PAYOUT_SELECT = {
    id: true,
    number: true,
    ownerId: true,
    seasonYear: true,
    amountEur: true,
    amountKg: true,
    convertedKg: true,
    convertedEur: true,
    pricePerTonneEur: true,
    method: true,
    cadastralIds: true,
    paidAt: true,
    receivedBy: true,
    note: true,
} satisfies Prisma.OwnerRentPayoutSelect;

export interface RentPayout {
    id: string;
    /** «Разписка №», continuous per farm. */
    number: number;
    ownerId: string;
    seasonYear: number;
    amountEur: number;
    amountKg: number;
    convertedKg: number;
    convertedEur: number;
    pricePerTonneEur: number | null;
    method: 'CASH' | 'BANK' | null;
    cadastralIds: string[];
    paidAt: string;
    receivedBy: string | null;
    note: string | null;
}

function toPayout(row: Prisma.OwnerRentPayoutGetPayload<{ select: typeof PAYOUT_SELECT }>): RentPayout {
    return {
        ...row,
        amountEur: Number(row.amountEur),
        amountKg: Number(row.amountKg),
        convertedKg: Number(row.convertedKg),
        convertedEur: Number(row.convertedEur),
        pricePerTonneEur: row.pricePerTonneEur != null ? Number(row.pricePerTonneEur) : null,
        paidAt: row.paidAt.toISOString(),
    };
}

/** A season's payouts, newest first; one person's when `ownerId` is given. */
export async function listRentPayouts(
    ctx: RequestContext,
    filters: { seasonYear: number; ownerId?: string },
): Promise<RentPayout[]> {
    assertCanRead(ctx);
    const rows = await runInTenantContext(ctx, (db) =>
        db.ownerRentPayout.findMany({
            where: {
                tenantId: ctx.tenantId,
                deletedAt: null,
                seasonYear: filters.seasonYear,
                ...(filters.ownerId ? { ownerId: filters.ownerId } : {}),
            },
            select: PAYOUT_SELECT,
            orderBy: [{ paidAt: 'desc' }, { number: 'desc' }],
            take: 1000,
        }),
    );
    return rows.map(toPayout);
}

export async function recordRentPayout(
    ctx: RequestContext,
    input: RentPayoutInput,
    clientMutationId: string | null = null,
): Promise<RentPayout> {
    assertCanWrite(ctx);
    return runInTenantContext(ctx, async (db) => {
        // A merge moves a person's payouts and removes the entry (#3765). One
        // recorded meanwhile would stay behind on it and count for nobody.
        await lockLandRegister(db, ctx.tenantId);
        const recorded = async () => {
            if (!clientMutationId) return null;
            return db.ownerRentPayout.findFirst({
                where: { tenantId: ctx.tenantId, clientMutationId, deletedAt: null },
                select: PAYOUT_SELECT,
            });
        };
        // Before the refusals: a price changed since must not refuse a
        // payment that is already on record.
        const before = await recorded();
        if (before) return toPayout(before);

        await requireOwner(db, ctx, input.ownerId);

        const season = await loadRentSeason(db, ctx, input.seasonYear);
        const own = season.lines.filter((l) => l.ownerId === input.ownerId && l.rent > 0);
        const kgPaid = input.amountKg + input.convertedKg;
        if (input.amountEur > 0 && !own.some((l) => l.unit === RENT_UNIT_EUR)) {
            throw codedBadRequest('RENT_PAYOUT_NO_MONEY_RENT', 'This person has no rent in money for this season.');
        }
        if (kgPaid > 0 && !own.some((l) => l.unit === RENT_UNIT_KG)) {
            throw codedBadRequest('RENT_PAYOUT_NO_RENT_IN_KIND', 'This person has no rent in kind for this season.');
        }
        const price = input.convertedKg > 0 ? season.pricePerTonneEur : null;
        if (input.convertedKg > 0 && price == null) {
            throw codedBadRequest('RENT_PRICE_NOT_SET', 'Set the season\'s price per tonne first.');
        }
        if (input.convertedKg > 0 && price !== input.pricePerTonneEur) {
            throw codedBadRequest('RENT_PRICE_CHANGED', 'The price for rent in kind has changed. Check the sum and record it again.');
        }

        // Two people recording at once must not read the same highest number.
        // Transaction-scoped, released on commit or rollback.
        await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`${ctx.tenantId}:rent-payout-number`}))`;
        // The first attempt may have been holding it.
        const meanwhile = await recorded();
        if (meanwhile) return toPayout(meanwhile);
        // Removed payouts count too: their receipt may already be on paper.
        const last = await db.ownerRentPayout.aggregate({ where: { tenantId: ctx.tenantId }, _max: { number: true } });

        const row = await db.ownerRentPayout.create({
            data: {
                tenantId: ctx.tenantId,
                ownerId: input.ownerId,
                seasonYear: input.seasonYear,
                number: (last._max.number ?? 0) + 1,
                amountEur: input.amountEur,
                amountKg: input.amountKg,
                convertedKg: input.convertedKg,
                convertedEur: inEur(input.convertedKg, price) ?? 0,
                pricePerTonneEur: price,
                method: input.amountEur + input.convertedKg > 0 ? input.method : null,
                cadastralIds: [
                    ...new Set(
                        own
                            .filter((l) => (l.unit === RENT_UNIT_EUR ? input.amountEur > 0 : kgPaid > 0))
                            .map((l) => l.cadastralId),
                    ),
                ].sort((a, b) => a.localeCompare(b)),
                paidAt: new Date(input.paidAt),
                receivedBy: sanitizePlainText(input.receivedBy ?? '') || null,
                note: sanitizePlainText(input.note ?? '') || null,
                clientMutationId,
            },
            select: PAYOUT_SELECT,
        });
        await logEvent(db, ctx, {
            action: 'RENT_PAYOUT_RECORDED',
            entityType: 'OwnerRentPayout',
            entityId: row.id,
            details: `Recorded rent payout No ${row.number} for season ${row.seasonYear}`,
            detailsJson: {
                category: 'entity_lifecycle',
                entityName: 'OwnerRentPayout',
                operation: 'created',
                summary: `Recorded a rent payout for season ${row.seasonYear}`,
            },
        });
        return toPayout(row);
    });
}

/** Take a mis-keyed payout out of the figures. Its receipt number is not reused. */
export async function deleteRentPayout(ctx: RequestContext, payoutId: string): Promise<{ id: string }> {
    assertCanWrite(ctx);
    return runInTenantContext(ctx, async (db) => {
        const existing = await db.ownerRentPayout.findFirst({
            where: { id: payoutId, tenantId: ctx.tenantId, deletedAt: null },
            select: { id: true, number: true, seasonYear: true },
        });
        if (!existing) throw codedNotFound('RENT_PAYOUT_NOT_FOUND', 'This payout was not found.');
        await db.ownerRentPayout.update({ where: { id: payoutId }, data: { deletedAt: new Date(), clientMutationId: null } });
        await logEvent(db, ctx, {
            action: 'RENT_PAYOUT_DELETED',
            entityType: 'OwnerRentPayout',
            entityId: payoutId,
            details: `Removed rent payout No ${existing.number} for season ${existing.seasonYear}`,
            detailsJson: {
                category: 'entity_lifecycle',
                entityName: 'OwnerRentPayout',
                operation: 'deleted',
                summary: 'Removed a rent payout',
            },
        });
        return { id: payoutId };
    });
}

export interface RentPayer {
    name: string;
    eik: string | null;
}

/** Who pays, as printed on a receipt: the farm's registered name, else its name here. */
export async function getRentPayer(ctx: RequestContext): Promise<RentPayer> {
    assertCanRead(ctx);
    return runInTenantContext(ctx, async (db) => {
        const [profile, tenant] = await Promise.all([
            db.farmProfile.findUnique({ where: { tenantId: ctx.tenantId }, select: { producerName: true, eik: true } }),
            db.tenant.findUnique({ where: { id: ctx.tenantId }, select: { name: true } }),
        ]);
        return { name: profile?.producerName || tenant?.name || '', eik: profile?.eik || null };
    });
}

/**
 * One payout with its owner's name, for «Разписка». After a merge that is the
 * name on the entry it was issued to, as on the paper already signed.
 */
export async function getRentPayoutReceipt(
    ctx: RequestContext,
    payoutId: string,
): Promise<{ payout: RentPayout; ownerName: string }> {
    assertCanRead(ctx);
    return runInTenantContext(ctx, async (db) => {
        const row = await db.ownerRentPayout.findFirst({
            where: { id: payoutId, tenantId: ctx.tenantId, deletedAt: null },
            select: {
                ...PAYOUT_SELECT,
                owner: { select: { fullName: true } },
                receiptOwner: { select: { fullName: true } },
            },
        });
        if (!row) throw codedNotFound('RENT_PAYOUT_NOT_FOUND', 'This payout was not found.');
        const { owner, receiptOwner, ...payout } = row;
        return { payout: toPayout(payout), ownerName: (receiptOwner ?? owner).fullName };
    });
}
