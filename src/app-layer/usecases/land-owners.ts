/**
 * The «Аренда» owners and heirs register (#3636, owner 2026-12-20: the
 * register first, then rent calculation, then payouts and «декларация по
 * чл. 70»).
 *
 * A person is a name, an address and an optional phone — no ЕГН, which the
 * product never stores (owner 2026-10-24, re-confirmed 2026-12-20). Without a
 * unique identifier two records can be the same person, so the list FLAGS a
 * likely duplicate (the same name, ignoring case, spacing and punctuation)
 * for the farmer to look at, rather than refusing it: namesakes are common in
 * a village, and a refusal would stop the farmer recording the second one.
 * The comparison runs over the decrypted names in memory — a farm's register
 * is hundreds of people — so no blind index on a name is introduced.
 *
 * Shares are exact fractions (`lib/arenda/ideal-shares.ts`) of a cadastral
 * ИМОТ (owner, 2026-12-21 — not of a field: one field often spans several
 * имоти with different owners), and an имот's holders today are read down the
 * inheritance chain. The имоти themselves are `land-properties.ts`.
 */
import type { RequestContext } from '../types';
import { assertCanRead, assertCanWrite } from '../policies/common';
import { runInTenantContext, type PrismaTx } from '@/lib/db-context';
import { createOnceInTenantContext } from '@/lib/db/create-once';
import { logEvent } from '../events/audit';
import { sanitizePlainText } from '@/lib/security/sanitize';
import { codedBadRequest, codedNotFound } from '@/lib/errors/types';
import { add, holdingsByProperty, reduce, type Fraction, type HeirRow, type ShareRow } from '@/lib/arenda/ideal-shares';
import type { LandOwnerHeirsInput, LandOwnerInput, LandOwnerSharesInput } from '../schemas/land-owner.schemas';

/** A register this size is a large estate; a bound keeps every read cheap. */
const MAX_OWNERS = 2_000;

export interface LandOwnerView {
    id: string;
    fullName: string;
    address: string | null;
    phone: string | null;
    notes: string | null;
    deceasedAt: string | null;
    /** Another record with the same name, for the farmer to compare. */
    possibleDuplicateOf: string[];
    shares: Array<{ propertyId: string; cadastralId: string; locality: string | null; numerator: number; denominator: number }>;
    heirs: Array<{ heirId: string; numerator: number; denominator: number }>;
    heirOf: Array<{ deceasedId: string; numerator: number; denominator: number }>;
}

export interface PropertyOwnersView {
    propertyId: string;
    holders: Array<{
        ownerId: string;
        fullName: string;
        numerator: number;
        denominator: number;
        /** The deceased owners this came through, nearest first. */
        via: Array<{ ownerId: string; fullName: string }>;
    }>;
    total: { numerator: number; denominator: number };
    /** Deceased owners whose part has no heirs recorded. */
    unresolved: Array<{ ownerId: string; fullName: string }>;
}

/** «Иван  Петров-Иванов» and «иван петров иванов» are one name. */
export function nameKey(name: string): string {
    return name
        .toLocaleLowerCase('bg')
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .trim();
}

function sanitizeBounded(v: string | null | undefined, max: number): string | null {
    if (v == null) return null;
    const out = sanitizePlainText(v).slice(0, max);
    return out || null;
}

function toDate(v: string | null | undefined): Date | null {
    return v ? new Date(v) : null;
}

const OWNER_SELECT = {
    id: true,
    fullName: true,
    address: true,
    phone: true,
    notes: true,
    deceasedAt: true,
    shares: {
        // A deleted имот's shares are not read: its row stays for the record.
        where: { property: { deletedAt: null } },
        select: {
            propertyId: true,
            shareNumerator: true,
            shareDenominator: true,
            property: { select: { cadastralId: true, locality: true } },
        },
    },
    heirs: { select: { heirId: true, shareNumerator: true, shareDenominator: true } },
    inherits: { select: { deceasedId: true, shareNumerator: true, shareDenominator: true } },
} as const;

/** The farm's whole register, each person with their likely duplicates. */
export async function listLandOwners(ctx: RequestContext): Promise<LandOwnerView[]> {
    assertCanRead(ctx);
    const rows = await runInTenantContext(ctx, (db) =>
        db.landOwner.findMany({
            where: { tenantId: ctx.tenantId, deletedAt: null },
            select: OWNER_SELECT,
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            take: MAX_OWNERS,
        }),
    );
    const byKey = new Map<string, string[]>();
    for (const r of rows) {
        const key = nameKey(r.fullName);
        byKey.set(key, [...(byKey.get(key) ?? []), r.id]);
    }
    return rows
        .map((r) => ({
            id: r.id,
            fullName: r.fullName,
            address: r.address,
            phone: r.phone,
            notes: r.notes,
            deceasedAt: r.deceasedAt?.toISOString() ?? null,
            possibleDuplicateOf: (byKey.get(nameKey(r.fullName)) ?? []).filter((id) => id !== r.id),
            shares: r.shares.map((s) => ({
                propertyId: s.propertyId,
                cadastralId: s.property.cadastralId,
                locality: s.property.locality,
                numerator: s.shareNumerator,
                denominator: s.shareDenominator,
            })),
            heirs: r.heirs.map((h) => ({ heirId: h.heirId, numerator: h.shareNumerator, denominator: h.shareDenominator })),
            heirOf: r.inherits.map((h) => ({
                deceasedId: h.deceasedId,
                numerator: h.shareNumerator,
                denominator: h.shareDenominator,
            })),
        }))
        .sort((a, b) => a.fullName.localeCompare(b.fullName, 'bg'));
}

export async function createLandOwner(
    ctx: RequestContext,
    input: LandOwnerInput,
    idempotencyKey?: string | null,
): Promise<{ id: string }> {
    assertCanWrite(ctx);
    const fullName = sanitizeBounded(input.fullName, 200);
    if (!fullName) throw codedBadRequest('LAND_OWNER_NAME_REQUIRED', 'An owner needs a name.');
    return createOnceInTenantContext(ctx, {
        key: idempotencyKey,
        kind: 'land-owner',
        body: { ...input },
        read: (db, id) => db.landOwner.findFirst({ where: { id, tenantId: ctx.tenantId, deletedAt: null }, select: { id: true } }),
        recordId: (row) => row.id,
    }, async (db) => {
        const row = await db.landOwner.create({
            data: {
                tenantId: ctx.tenantId,
                fullName,
                address: sanitizeBounded(input.address, 300),
                phone: sanitizeBounded(input.phone, 40),
                notes: sanitizeBounded(input.notes, 1000),
                deceasedAt: toDate(input.deceasedAt),
            },
            select: { id: true },
        });
        await logEvent(db, ctx, {
            action: 'LAND_OWNER_CREATED',
            entityType: 'LandOwner',
            entityId: row.id,
            details: 'Added a person to the land register',
            detailsJson: {
                category: 'entity_lifecycle',
                entityName: 'LandOwner',
                operation: 'created',
                summary: 'Added a person to the land register',
            },
        });
        return row;
    });
}

/**
 * One writer at a time on a farm's shares and heirs, for the rest of the
 * transaction. Each of these checks a rule across SEVERAL people's rows (an
 * имот's shares fit in the whole, no inheritance leads back to its start), so
 * two saves that both read first could each pass and break it together.
 *
 * Taken first, before any read and before the audit lock, so every writer
 * takes the locks in the same order.
 */
async function lockLandRegister(db: PrismaTx, tenantId: string): Promise<void> {
    await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`land-register:${tenantId}`}))`;
}

export async function updateLandOwner(
    ctx: RequestContext,
    ownerId: string,
    input: Partial<LandOwnerInput>,
): Promise<{ id: string }> {
    assertCanWrite(ctx);
    return runInTenantContext(ctx, async (db) => {
        await lockLandRegister(db, ctx.tenantId);
        await requireOwner(db, ctx, ownerId);
        const data: Record<string, unknown> = {};
        if (input.fullName !== undefined) {
            const fullName = sanitizeBounded(input.fullName, 200);
            if (!fullName) throw codedBadRequest('LAND_OWNER_NAME_REQUIRED', 'An owner needs a name.');
            data.fullName = fullName;
        }
        if (input.address !== undefined) data.address = sanitizeBounded(input.address, 300);
        if (input.phone !== undefined) data.phone = sanitizeBounded(input.phone, 40);
        if (input.notes !== undefined) data.notes = sanitizeBounded(input.notes, 1000);
        if (input.deceasedAt !== undefined) data.deceasedAt = toDate(input.deceasedAt);
        await db.landOwner.update({ where: { id: ownerId }, data });
        await logEvent(db, ctx, {
            action: 'LAND_OWNER_UPDATED',
            entityType: 'LandOwner',
            entityId: ownerId,
            details: 'Changed a person in the land register',
            detailsJson: {
                category: 'entity_lifecycle',
                entityName: 'LandOwner',
                operation: 'updated',
                changedFields: Object.keys(data),
                summary: 'Changed a person in the land register',
            },
        });
        return { id: ownerId };
    });
}

/**
 * Soft-delete. Their shares and inheritance rows go with them: a register
 * that still counted a removed person's 1/3 would not add up.
 *
 * Refused while rent paid to them is on record (#3636): of somebody entered
 * twice, the record without payouts is the one to remove. With the other gone,
 * its payouts would count for nobody and the rent would be paid again.
 */
export async function deleteLandOwner(ctx: RequestContext, ownerId: string): Promise<{ id: string }> {
    assertCanWrite(ctx);
    return runInTenantContext(ctx, async (db) => {
        await lockLandRegister(db, ctx.tenantId);
        await requireOwner(db, ctx, ownerId);
        const payout = await db.ownerRentPayout.findFirst({
            where: { tenantId: ctx.tenantId, ownerId, deletedAt: null },
            select: { id: true },
        });
        if (payout) {
            throw codedBadRequest(
                'LAND_OWNER_HAS_PAYOUTS',
                'Rent paid to this person is on record. If they were entered twice, remove the other record.',
            );
        }
        await db.landOwnerShare.deleteMany({ where: { tenantId: ctx.tenantId, ownerId } });
        await db.landOwnerHeir.deleteMany({
            where: { tenantId: ctx.tenantId, OR: [{ deceasedId: ownerId }, { heirId: ownerId }] },
        });
        await db.landOwner.update({ where: { id: ownerId }, data: { deletedAt: new Date() } });
        await logEvent(db, ctx, {
            action: 'LAND_OWNER_DELETED',
            entityType: 'LandOwner',
            entityId: ownerId,
            details: 'Removed a person from the land register',
            detailsJson: {
                category: 'entity_lifecycle',
                entityName: 'LandOwner',
                operation: 'deleted',
                summary: 'Removed a person from the land register',
            },
        });
        return { id: ownerId };
    });
}

/**
 * Replace an owner's deed shares. Each имот's recorded shares, this owner's
 * new ones included, may not exceed the whole имот.
 */
export async function setLandOwnerShares(
    ctx: RequestContext,
    ownerId: string,
    input: LandOwnerSharesInput,
): Promise<{ id: string; shares: number }> {
    assertCanWrite(ctx);
    const propertyIds = [...new Set(input.shares.map((s) => s.propertyId))];
    if (propertyIds.length !== input.shares.length) {
        throw codedBadRequest('LAND_SHARE_PROPERTY_TWICE', 'An имот is listed twice for the same owner.');
    }
    for (const s of input.shares) {
        if (s.numerator > s.denominator) {
            throw codedBadRequest('LAND_SHARE_OVER_WHOLE', 'A share cannot be more than the whole имот.');
        }
    }
    return runInTenantContext(ctx, async (db) => {
        await lockLandRegister(db, ctx.tenantId);
        await requireOwner(db, ctx, ownerId);
        const properties = await db.landProperty.findMany({
            where: { tenantId: ctx.tenantId, id: { in: propertyIds }, deletedAt: null },
            select: { id: true, cadastralId: true },
            take: propertyIds.length,
        });
        if (properties.length !== propertyIds.length) {
            throw codedNotFound('LAND_PROPERTY_NOT_FOUND', 'An имот in the list is not on this farm\'s register.');
        }
        // Everybody else's shares of the same имоти, to check the sum.
        const others = await db.landOwnerShare.findMany({
            where: {
                tenantId: ctx.tenantId,
                propertyId: { in: propertyIds },
                ownerId: { not: ownerId },
                owner: { deletedAt: null },
            },
            select: { propertyId: true, shareNumerator: true, shareDenominator: true },
            take: 5_000,
        });
        for (const p of properties) {
            const mine = input.shares.find((s) => s.propertyId === p.id)!;
            const total = others
                .filter((o) => o.propertyId === p.id)
                .reduce<Fraction>((acc, o) => add(acc, { n: o.shareNumerator, d: o.shareDenominator }),
                    reduce({ n: mine.numerator, d: mine.denominator }));
            if (total.n > total.d) {
                throw codedBadRequest('LAND_SHARES_EXCEED_PROPERTY', 'The shares of an имот add up to more than the whole.', {
                    property: p.cadastralId,
                    total: `${total.n}/${total.d}`,
                });
            }
        }
        await db.landOwnerShare.deleteMany({ where: { tenantId: ctx.tenantId, ownerId } });
        if (input.shares.length > 0) {
            await db.landOwnerShare.createMany({
                data: input.shares.map((s) => {
                    const f = reduce({ n: s.numerator, d: s.denominator });
                    return { tenantId: ctx.tenantId, ownerId, propertyId: s.propertyId, shareNumerator: f.n, shareDenominator: f.d };
                }),
            });
        }
        await logEvent(db, ctx, {
            action: 'LAND_OWNER_SHARES_SET',
            entityType: 'LandOwner',
            entityId: ownerId,
            details: `Recorded ${input.shares.length} имот share(s)`,
            detailsJson: { category: 'entity_lifecycle', entityName: 'LandOwner', operation: 'updated', summary: 'Recorded имот shares' },
        });
        return { id: ownerId, shares: input.shares.length };
    });
}

/**
 * Replace a deceased owner's heirs. The parts may not exceed the whole
 * estate, an heir must be on this farm's register, and nobody may inherit
 * from themselves down the line — a cycle would make the shares endless.
 */
export async function setLandOwnerHeirs(
    ctx: RequestContext,
    deceasedId: string,
    input: LandOwnerHeirsInput,
): Promise<{ id: string; heirs: number }> {
    assertCanWrite(ctx);
    const heirIds = [...new Set(input.heirs.map((h) => h.heirId))];
    if (heirIds.length !== input.heirs.length) {
        throw codedBadRequest('LAND_HEIR_TWICE', 'An heir is listed twice.');
    }
    if (heirIds.includes(deceasedId)) {
        throw codedBadRequest('LAND_HEIR_CYCLE', 'A person cannot inherit from themselves.');
    }
    const total = input.heirs.reduce<Fraction>((acc, h) => add(acc, { n: h.numerator, d: h.denominator }), { n: 0, d: 1 });
    if (total.n > total.d) {
        throw codedBadRequest('LAND_HEIRS_EXCEED_ESTATE', "The heirs' parts add up to more than the whole estate.", {
            total: `${total.n}/${total.d}`,
        });
    }
    return runInTenantContext(ctx, async (db) => {
        await lockLandRegister(db, ctx.tenantId);
        const deceased = await requireOwner(db, ctx, deceasedId);
        if (!deceased.deceasedAt && input.heirs.length > 0) {
            throw codedBadRequest('LAND_HEIR_OWNER_ALIVE', 'Record the date of death before the heirs.');
        }
        const known = await db.landOwner.findMany({
            where: { tenantId: ctx.tenantId, id: { in: heirIds }, deletedAt: null },
            select: { id: true },
            take: heirIds.length,
        });
        if (known.length !== heirIds.length) {
            throw codedNotFound('LAND_OWNER_NOT_FOUND', 'An heir is not on this farm’s register.');
        }
        // Would any heir, down the line, lead back to the deceased?
        const links = await db.landOwnerHeir.findMany({
            where: { tenantId: ctx.tenantId, deceasedId: { not: deceasedId } },
            select: { deceasedId: true, heirId: true },
            take: 10_000,
        });
        const next = new Map<string, string[]>();
        for (const l of links) next.set(l.deceasedId, [...(next.get(l.deceasedId) ?? []), l.heirId]);
        const seen = new Set<string>();
        const stack = [...heirIds];
        while (stack.length) {
            const id = stack.pop()!;
            if (id === deceasedId) {
                throw codedBadRequest('LAND_HEIR_CYCLE', 'A person cannot inherit from themselves.');
            }
            if (seen.has(id)) continue;
            seen.add(id);
            stack.push(...(next.get(id) ?? []));
        }
        await db.landOwnerHeir.deleteMany({ where: { tenantId: ctx.tenantId, deceasedId } });
        if (input.heirs.length > 0) {
            await db.landOwnerHeir.createMany({
                data: input.heirs.map((h) => {
                    const f = reduce({ n: h.numerator, d: h.denominator });
                    return { tenantId: ctx.tenantId, deceasedId, heirId: h.heirId, shareNumerator: f.n, shareDenominator: f.d };
                }),
            });
        }
        await logEvent(db, ctx, {
            action: 'LAND_OWNER_HEIRS_SET',
            entityType: 'LandOwner',
            entityId: deceasedId,
            details: `Recorded ${input.heirs.length} heir(s)`,
            detailsJson: { category: 'entity_lifecycle', entityName: 'LandOwner', operation: 'updated', summary: 'Recorded heirs' },
        });
        return { id: deceasedId, heirs: input.heirs.length };
    });
}

/** Who holds an имот today, read down the inheritance chain. */
export async function getPropertyOwners(ctx: RequestContext, propertyId: string): Promise<PropertyOwnersView> {
    assertCanRead(ctx);
    return runInTenantContext(ctx, async (db) => {
        const property = await db.landProperty.findFirst({
            where: { id: propertyId, tenantId: ctx.tenantId, deletedAt: null },
            select: { id: true },
        });
        if (!property) throw codedNotFound('LAND_PROPERTY_NOT_FOUND', 'This имот is not on the register.');
        const [owners, shares, heirs] = await Promise.all([
            db.landOwner.findMany({
                where: { tenantId: ctx.tenantId, deletedAt: null },
                select: { id: true, fullName: true, deceasedAt: true },
                take: MAX_OWNERS,
            }),
            db.landOwnerShare.findMany({
                where: { tenantId: ctx.tenantId, propertyId, owner: { deletedAt: null } },
                select: { ownerId: true, propertyId: true, shareNumerator: true, shareDenominator: true },
                take: 500,
            }),
            db.landOwnerHeir.findMany({
                where: { tenantId: ctx.tenantId },
                select: { deceasedId: true, heirId: true, shareNumerator: true, shareDenominator: true },
                take: 10_000,
            }),
        ]);
        const name = new Map(owners.map((o) => [o.id, o.fullName]));
        const reading = holdingsByProperty(
            owners.map((o) => ({ id: o.id, deceased: o.deceasedAt != null })),
            shares.map<ShareRow>((s) => ({ ownerId: s.ownerId, propertyId: s.propertyId, n: s.shareNumerator, d: s.shareDenominator })),
            heirs.map<HeirRow>((h) => ({ deceasedId: h.deceasedId, heirId: h.heirId, n: h.shareNumerator, d: h.shareDenominator })),
        ).get(propertyId);
        const who = (id: string) => ({ ownerId: id, fullName: name.get(id) ?? '' });
        return {
            propertyId,
            holders: (reading?.holdings ?? []).map((h) => ({
                ownerId: h.ownerId,
                fullName: name.get(h.ownerId) ?? '',
                numerator: h.share.n,
                denominator: h.share.d,
                via: h.via.map(who),
            })),
            total: { numerator: reading?.total.n ?? 0, denominator: reading?.total.d ?? 1 },
            unresolved: (reading?.unresolved ?? []).map(who),
        };
    });
}

export async function requireOwner(
    db: Parameters<Parameters<typeof runInTenantContext>[1]>[0],
    ctx: RequestContext,
    ownerId: string,
) {
    const row = await db.landOwner.findFirst({
        where: { id: ownerId, tenantId: ctx.tenantId, deletedAt: null },
        select: { id: true, deceasedAt: true },
    });
    if (!row) throw codedNotFound('LAND_OWNER_NOT_FOUND', 'This person is not on the register.');
    return row;
}
