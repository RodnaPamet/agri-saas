/**
 * The cadastral имоти of the «Аренда» register (#3636; owner, 2026-12-21):
 * what owners hold ideal shares of (`land-owners.ts`), as аренда contracts
 * list land — by КИ number, with its area, местност and land category, and,
 * when known, the farm's field it lies in. A lease contract lists the имоти it
 * covers («contracts gain owners»); a lease made before the register keeps
 * its lessor name until someone links it.
 *
 * The КИ is checked as a cadastral number (ЕКАТТЕ.масив.имот) and stored in
 * its dotted form, so «20688-13-2» and «20688.13.2» are one имот. One farm
 * lists an имот once: a second one with the same КИ is refused while the
 * first is on the register.
 */
import type { RequestContext } from '../types';
import { assertCanRead, assertCanWrite } from '../policies/common';
import { runInTenantContext } from '@/lib/db-context';
import { createOnceInTenantContext } from '@/lib/db/create-once';
import { logEvent } from '../events/audit';
import { codedBadRequest, codedNotFound } from '@/lib/errors/types';
import { isValidCadastreIdentifier, normalizeCadastreIdentifier } from '@/lib/cadastre/identifier';
import type { LandPropertyInput, LandPropertyUpdateInput, LeasePropertiesInput } from '../schemas/land-property.schemas';

/** A register this size is a large estate; a bound keeps every read cheap. */
export const MAX_PROPERTIES = 5_000;

type Db = Parameters<Parameters<typeof runInTenantContext>[1]>[0];

export interface LandPropertyView {
    id: string;
    cadastralId: string;
    areaDca: number | null;
    locality: string | null;
    landCategory: string | null;
    parcelId: string | null;
    /** The owners on record and their deed shares (not read down the heirs). */
    shares: Array<{ ownerId: string; numerator: number; denominator: number }>;
    /** The lease contracts that list it. */
    leaseIds: string[];
}

const PROPERTY_SELECT = {
    id: true,
    cadastralId: true,
    areaDca: true,
    locality: true,
    landCategory: true,
    parcelId: true,
    shares: {
        where: { owner: { deletedAt: null } },
        select: { ownerId: true, shareNumerator: true, shareDenominator: true },
    },
    leases: { where: { lease: { deletedAt: null } }, select: { leaseId: true } },
} as const;

function toView(row: {
    id: string; cadastralId: string; areaDca: { toString(): string } | null; locality: string | null;
    landCategory: string | null; parcelId: string | null;
    shares: Array<{ ownerId: string; shareNumerator: number; shareDenominator: number }>;
    leases: Array<{ leaseId: string }>;
}): LandPropertyView {
    return {
        id: row.id,
        cadastralId: row.cadastralId,
        areaDca: row.areaDca == null ? null : Number(row.areaDca.toString()),
        locality: row.locality,
        landCategory: row.landCategory,
        parcelId: row.parcelId,
        shares: row.shares.map((s) => ({ ownerId: s.ownerId, numerator: s.shareNumerator, denominator: s.shareDenominator })),
        leaseIds: row.leases.map((l) => l.leaseId),
    };
}

function cadastralIdOf(raw: string): string {
    const id = normalizeCadastreIdentifier(raw.replace(/-/g, '.'));
    if (!isValidCadastreIdentifier(id)) {
        throw codedBadRequest('LAND_PROPERTY_CADASTRAL_ID_INVALID', 'A cadastral number reads ЕКАТТЕ.масив.имот.');
    }
    return id;
}

function trimmed(v: string | null | undefined): string | null {
    if (v == null) return null;
    const out = v.trim().replace(/\s+/g, ' ');
    return out || null;
}

async function assertField(db: Db, ctx: RequestContext, parcelId: string | null | undefined): Promise<void> {
    if (!parcelId) return;
    const field = await db.parcel.findFirst({
        where: { id: parcelId, tenantId: ctx.tenantId, deletedAt: null },
        select: { id: true },
    });
    if (!field) throw codedNotFound('LAND_PROPERTY_FIELD_NOT_FOUND', 'That field is not on this farm.');
}

async function assertUnique(db: Db, ctx: RequestContext, cadastralId: string, exceptId?: string): Promise<void> {
    const clash = await db.landProperty.findFirst({
        where: { tenantId: ctx.tenantId, cadastralId, deletedAt: null, ...(exceptId ? { id: { not: exceptId } } : {}) },
        select: { id: true },
    });
    if (clash) {
        throw codedBadRequest('LAND_PROPERTY_EXISTS', 'This имот is already on the register.', { existingId: clash.id });
    }
}

export async function listLandProperties(ctx: RequestContext): Promise<LandPropertyView[]> {
    assertCanRead(ctx);
    const rows = await runInTenantContext(ctx, (db) =>
        db.landProperty.findMany({
            where: { tenantId: ctx.tenantId, deletedAt: null },
            select: PROPERTY_SELECT,
            orderBy: [{ cadastralId: 'asc' }, { id: 'asc' }],
            take: MAX_PROPERTIES,
        }),
    );
    return rows.map(toView);
}

export async function createLandProperty(
    ctx: RequestContext,
    input: LandPropertyInput,
    idempotencyKey?: string | null,
): Promise<LandPropertyView> {
    assertCanWrite(ctx);
    const cadastralId = cadastralIdOf(input.cadastralId);
    return createOnceInTenantContext(ctx, {
        key: idempotencyKey,
        kind: 'land-property',
        body: { ...input },
        read: async (db, id) => {
            const row = await db.landProperty.findFirst({
                where: { id, tenantId: ctx.tenantId, deletedAt: null },
                select: PROPERTY_SELECT,
            });
            return row && toView(row);
        },
        recordId: (row) => row.id,
    }, async (db) => {
        await assertUnique(db, ctx, cadastralId);
        await assertField(db, ctx, input.parcelId);
        const row = await db.landProperty.create({
            data: {
                tenantId: ctx.tenantId,
                cadastralId,
                areaDca: input.areaDca ?? null,
                locality: trimmed(input.locality),
                landCategory: trimmed(input.landCategory),
                parcelId: input.parcelId ?? null,
            },
            select: PROPERTY_SELECT,
        });
        await logEvent(db, ctx, {
            action: 'CREATE',
            entityType: 'LandProperty',
            entityId: row.id,
            details: 'Added an имот to the register',
            detailsJson: { category: 'entity_lifecycle', entityName: 'LandProperty', operation: 'created', summary: 'Added an имот' },
        });
        return toView(row);
    });
}

export async function updateLandProperty(
    ctx: RequestContext,
    propertyId: string,
    input: LandPropertyUpdateInput,
): Promise<LandPropertyView> {
    assertCanWrite(ctx);
    const cadastralId = input.cadastralId === undefined ? undefined : cadastralIdOf(input.cadastralId);
    return runInTenantContext(ctx, async (db) => {
        await requireProperty(db, ctx, propertyId);
        if (cadastralId) await assertUnique(db, ctx, cadastralId, propertyId);
        if (input.parcelId !== undefined) await assertField(db, ctx, input.parcelId);
        const row = await db.landProperty.update({
            where: { id: propertyId },
            data: {
                ...(cadastralId ? { cadastralId } : {}),
                ...(input.areaDca !== undefined ? { areaDca: input.areaDca } : {}),
                ...(input.locality !== undefined ? { locality: trimmed(input.locality) } : {}),
                ...(input.landCategory !== undefined ? { landCategory: trimmed(input.landCategory) } : {}),
                ...(input.parcelId !== undefined ? { parcelId: input.parcelId } : {}),
            },
            select: PROPERTY_SELECT,
        });
        await logEvent(db, ctx, {
            action: 'UPDATE',
            entityType: 'LandProperty',
            entityId: row.id,
            details: 'Changed an имот on the register',
            detailsJson: { category: 'entity_lifecycle', entityName: 'LandProperty', operation: 'updated', summary: 'Changed an имот' },
        });
        return toView(row);
    });
}

/**
 * Off the register. Soft: the row stays for the record, its shares and lease
 * links stop being read, and the same КИ may be added again.
 */
export async function deleteLandProperty(ctx: RequestContext, propertyId: string): Promise<{ id: string }> {
    assertCanWrite(ctx);
    return runInTenantContext(ctx, async (db) => {
        await requireProperty(db, ctx, propertyId);
        await db.landProperty.update({ where: { id: propertyId }, data: { deletedAt: new Date() } });
        await logEvent(db, ctx, {
            action: 'SOFT_DELETE',
            entityType: 'LandProperty',
            entityId: propertyId,
            details: 'Removed an имот from the register',
            detailsJson: { category: 'entity_lifecycle', entityName: 'LandProperty', operation: 'deleted', summary: 'Removed an имот' },
        });
        return { id: propertyId };
    });
}

/** A lease contract's имоти, with their deed shares and this contract's own rate for each. */
export async function getLeaseProperties(
    ctx: RequestContext,
    leaseId: string,
): Promise<Array<LandPropertyView & { leaseRentAmount: number | null }>> {
    assertCanRead(ctx);
    return runInTenantContext(ctx, async (db) => {
        await requireLease(db, ctx, leaseId);
        const rows = await db.landProperty.findMany({
            where: { tenantId: ctx.tenantId, deletedAt: null, leases: { some: { leaseId } } },
            select: { ...PROPERTY_SELECT, leases: { where: { lease: { deletedAt: null } }, select: { leaseId: true, rentAmount: true } } },
            orderBy: [{ cadastralId: 'asc' }, { id: 'asc' }],
            take: MAX_PROPERTIES,
        });
        return rows.map((row) => {
            const own = row.leases.find((l) => l.leaseId === leaseId)?.rentAmount;
            return { ...toView(row), leaseRentAmount: own == null ? null : Number(own) };
        });
    });
}

/** Replace the имоти a lease contract covers. */
export async function setLeaseProperties(
    ctx: RequestContext,
    leaseId: string,
    input: LeasePropertiesInput,
): Promise<{ leaseId: string; properties: number }> {
    assertCanWrite(ctx);
    const propertyIds = [...new Set(input.propertyIds)];
    return runInTenantContext(ctx, async (db) => {
        await requireLease(db, ctx, leaseId);
        const found = await db.landProperty.findMany({
            where: { tenantId: ctx.tenantId, id: { in: propertyIds }, deletedAt: null },
            select: { id: true },
            take: propertyIds.length,
        });
        if (found.length !== propertyIds.length) {
            throw codedNotFound('LAND_PROPERTY_NOT_FOUND', 'An имот in the list is not on this farm\'s register.');
        }
        // An имот's own rate survives a list edit unless the caller restates
        // the overrides (#3636): the form that only adds an имот must not
        // wipe the rate set on another.
        const kept = input.rates
            ? new Map(input.rates.map((r) => [r.propertyId, r.rentAmount] as const))
            : new Map(
                  (
                      await db.leaseProperty.findMany({
                          where: { tenantId: ctx.tenantId, leaseId, rentAmount: { not: null } },
                          select: { propertyId: true, rentAmount: true },
                          take: MAX_PROPERTIES,
                      })
                  ).map((r) => [r.propertyId, Number(r.rentAmount)] as const),
              );
        await db.leaseProperty.deleteMany({ where: { tenantId: ctx.tenantId, leaseId } });
        if (propertyIds.length > 0) {
            await db.leaseProperty.createMany({
                data: propertyIds.map((propertyId) => ({
                    tenantId: ctx.tenantId,
                    leaseId,
                    propertyId,
                    rentAmount: kept.get(propertyId) ?? null,
                })),
            });
        }
        await logEvent(db, ctx, {
            action: 'LEASE_PROPERTIES_SET',
            entityType: 'ParcelLease',
            entityId: leaseId,
            details: `Listed ${propertyIds.length} имот(и) on the lease`,
            detailsJson: { category: 'entity_lifecycle', entityName: 'ParcelLease', operation: 'updated', summary: 'Listed the lease\'s имоти' },
        });
        return { leaseId, properties: propertyIds.length };
    });
}

async function requireProperty(db: Db, ctx: RequestContext, propertyId: string): Promise<void> {
    const row = await db.landProperty.findFirst({
        where: { id: propertyId, tenantId: ctx.tenantId, deletedAt: null },
        select: { id: true },
    });
    if (!row) throw codedNotFound('LAND_PROPERTY_NOT_FOUND', 'This имот is not on the register.');
}

async function requireLease(db: Db, ctx: RequestContext, leaseId: string): Promise<void> {
    const row = await db.parcelLease.findFirst({
        where: { id: leaseId, tenantId: ctx.tenantId, deletedAt: null },
        select: { id: true },
    });
    if (!row) throw codedNotFound('LEASE_NOT_FOUND', 'This lease contract was not found.');
}
