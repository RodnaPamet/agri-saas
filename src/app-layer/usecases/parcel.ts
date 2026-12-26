import { Prisma } from '@prisma/client';
import { RequestContext } from '../types';
import { assertCanRead, assertCanWrite } from '../policies/common';
import { logEvent } from '../events/audit';
import { badRequest, codedNotFound } from '@/lib/errors/types';
import { runInTenantContext } from '@/lib/db-context';
import { createOnceInTenantContext } from '@/lib/db/create-once';
import type { PrismaTx } from '@/lib/db-context';
import { sanitizePlainText } from '@/lib/security/sanitize';
import { ParcelRepository } from '../repositories/ParcelRepository';
import { enqueueParcelSoilFetch } from './soil';
import { assertParcelComplexity } from '@/lib/spatial/limits';
import {
    normalizeCadastreIdentifier,
    isValidCadastreIdentifier,
    ekatteOf,
} from '@/lib/cadastre/identifier';
import type { Polygon, MultiPolygon, LineString } from 'geojson';

/**
 * In-map parcel authoring — the create / edit / delete write paths behind
 * the terra-draw drawing + vertex-editing UI on the Location map. The
 * spatial-import path (addParcelsForLocation) stays the bulk channel; these
 * are the single-parcel hand-drawn operations.
 *
 * Geometry I/O still goes exclusively through the geo helpers (the
 * ParcelRepository methods); areaHa is re-derived server-side from the
 * geometry (never trusted from the client), and the Location's cached
 * bounding box is recomputed after every shape change so the map re-fits.
 */

export interface CreateParcelInput {
    name: string;
    cropType?: string | null;
    geometry: Polygon | MultiPolygon;
}

export interface UpdateParcelInput {
    name?: string;
    /** The farmer's nickname (#3169); null or blank clears it. */
    displayName?: string | null;
    cropType?: string | null;
    /**
     * КАИ cadastral identifier (`ЕКАТТЕ.масив.парцел`). A non-empty value is
     * normalized + format-validated and its 5-digit ЕКАТТЕ derived; an empty
     * string / null clears the link. Setting it lights up the КАИС link, area
     * reconciliation, and the legal-entity owner (via the ownership fetch).
     */
    cadastralId?: string | null;
    /** Землище — the ДНЕВНИК per-field header. Empty string clears it. */
    landDistrict?: string | null;
    /** Местност — the traditional field name. Empty string clears it. */
    locality?: string | null;
    /** Склад за растителна продукция. Operator-entered; no import carries it. */
    produceStore?: string | null;
    geometry?: Polygon | MultiPolygon;
}

/**
 * The importer's per-parcel ceiling, for a shape that arrives in a request.
 * Asked BEFORE PostGIS reads the shape, because validating it is the cost.
 */
function assertShapeWithinLimits(...shapes: Array<Polygon | MultiPolygon>): void {
    assertParcelComplexity(shapes.map((shape) => ({
        name: 'this parcel',
        properties: {},
        geometry: shape.type === 'MultiPolygon'
            ? shape
            : { type: 'MultiPolygon', coordinates: [shape.coordinates] },
    })));
}

/** Re-derive + persist the location's bounding box from its parcels. */
async function refreshLocationBounds(db: PrismaTx, ctx: RequestContext, locationId: string): Promise<void> {
    const bounds = await ParcelRepository.boundsForLocation(db, ctx, locationId);
    await db.location.update({
        where: { id: locationId },
        data: {
            boundsJson: bounds ? (bounds as unknown as Prisma.InputJsonValue) : Prisma.JsonNull,
        },
    });
}

export async function createParcel(
    ctx: RequestContext,
    locationId: string,
    input: CreateParcelInput,
    idempotencyKey?: string | null,
) {
    assertCanWrite(ctx);
    const name = sanitizePlainText((input.name ?? '').trim());
    if (!name) throw badRequest('Parcel name is required.');
    assertShapeWithinLimits(input.geometry);

    const created = await createOnceInTenantContext(ctx, {
        key: idempotencyKey,
        kind: 'parcel',
        body: { locationId, ...input },
        read: (db, id) => ParcelRepository.createdOne(db, ctx, id),
        recordId: (row) => row.id,
    }, async (db) => {
        const location = await db.location.findFirst({
            where: { id: locationId, tenantId: ctx.tenantId, deletedAt: null },
            select: { id: true },
        });
        if (!location) throw codedNotFound('LOCATION_NOT_FOUND', 'Location not found');

        if (!(await ParcelRepository.isValidGeometry(db, input.geometry))) {
            throw badRequest('Parcel shape is invalid (edges cross). Redraw it without self-intersections.');
        }

        const created = await ParcelRepository.createOne(db, ctx, locationId, {
            name,
            cropType: input.cropType ? sanitizePlainText(input.cropType.trim()) : null,
            geometry: input.geometry,
        });
        await refreshLocationBounds(db, ctx, locationId);

        await logEvent(db, ctx, {
            action: 'PARCEL_CREATED',
            entityType: 'Parcel',
            entityId: created.id,
            details: `Drew parcel ${name} (${created.areaHa ?? '?'} ha)`,
            detailsJson: {
                category: 'entity_lifecycle',
                entityName: 'Parcel',
                operation: 'created',
                after: { locationId, name, areaHa: created.areaHa },
                summary: `Drew parcel ${name}`,
            },
        });
        return created;
    });

    // Trigger the async soil fetch (best-effort, non-blocking) once the
    // parcel + its geometry are committed.
    await enqueueParcelSoilFetch(ctx, [created.id]);
    return created;
}

export async function updateParcel(ctx: RequestContext, parcelId: string, input: UpdateParcelInput) {
    assertCanWrite(ctx);
    if (input.geometry) assertShapeWithinLimits(input.geometry);
    const result = await runInTenantContext(ctx, async (db) => {
        const parcel = await ParcelRepository.getOne(db, ctx, parcelId);
        if (!parcel) throw codedNotFound('PARCEL_NOT_FOUND', 'Parcel not found');

        if (input.geometry && !(await ParcelRepository.isValidGeometry(db, input.geometry))) {
            throw badRequest('Parcel shape is invalid (edges cross). Redraw it without self-intersections.');
        }

        // Resolve a cadastral-identifier edit (link or clear). A non-empty value
        // is normalized + format-validated; the 5-digit ЕКАТТЕ is derived so the
        // ownership join + read hydration light up. `linkedEkatte` (set only on a
        // valid link) drives the best-effort ownership fetch after commit.
        let cadastralUpdate: { cadastralId: string | null; ekatte: string | null } | undefined;
        if (input.cadastralId !== undefined) {
            const raw = (input.cadastralId ?? '').trim();
            if (!raw) {
                cadastralUpdate = { cadastralId: null, ekatte: null };
            } else {
                const norm = normalizeCadastreIdentifier(raw);
                if (!isValidCadastreIdentifier(norm)) {
                    throw badRequest(
                        'Invalid cadastral identifier. Expected ЕКАТТЕ.масив.парцел (e.g. 68134.8360.729).',
                    );
                }
                cadastralUpdate = { cadastralId: norm, ekatte: ekatteOf(norm) };
            }
        }

        // The three ДНЕВНИК header fields are free text printed verbatim onto
        // a legal register: sanitize, and treat blank as "clear" so an
        // operator can empty a cell they filled by mistake.
        const headerField = (v: string | null | undefined): string | null | undefined =>
            v === undefined ? undefined : v && v.trim() ? sanitizePlainText(v.trim()) : null;

        const res = await ParcelRepository.updateOne(db, ctx, parcelId, {
            name: input.name !== undefined ? sanitizePlainText(input.name.trim()) : undefined,
            // The nickname (#3169): sanitized, and blank clears it — the same
            // rule as the header fields, since it is free text a farmer types.
            displayName: headerField(input.displayName),
            landDistrict: headerField(input.landDistrict),
            locality: headerField(input.locality),
            produceStore: headerField(input.produceStore),
            cropType:
                input.cropType !== undefined
                    ? input.cropType
                        ? sanitizePlainText(input.cropType.trim())
                        : null
                    : undefined,
            ...(cadastralUpdate ?? {}),
            geometry: input.geometry,
        });
        if (input.geometry) await refreshLocationBounds(db, ctx, parcel.locationId);

        // A geometry change is a distinct, audit-relevant event (the
        // parcel's boundary — and therefore its area, its overlap with
        // application records, and its compliance footprint — moved). It
        // gets its own action so the audit stream + ag dashboards can
        // separate boundary edits from metadata-only edits.
        const reshaped = Boolean(input.geometry);
        await logEvent(db, ctx, {
            action: reshaped ? 'GEOMETRY_UPDATED' : 'PARCEL_UPDATED',
            entityType: 'Parcel',
            entityId: parcelId,
            details: `Edited parcel ${parcel.name}${reshaped ? ' (reshaped)' : ''}`,
            detailsJson: {
                category: reshaped ? 'data_lifecycle' : 'entity_lifecycle',
                entityName: 'Parcel',
                operation: 'updated',
                after: { reshaped, areaHa: res.areaHa },
                summary: reshaped ? `Reshaped parcel ${parcel.name}` : `Edited parcel ${parcel.name}`,
            },
        });
        return { res, reshaped, linkedEkatte: cadastralUpdate?.ekatte ?? null };
    });

    // A boundary change moves the centroid → re-fetch soil (best-effort).
    if (result.reshaped) await enqueueParcelSoilFetch(ctx, [parcelId]);

    // A newly-linked cadastral identifier → queue the settlement's
    // legal-entity owners so the parcel's owner surfaces (best-effort, global
    // cache, TTL-guarded — a no-op when the feature is off or already fresh).
    if (result.linkedEkatte) {
        try {
            const { requestCadastreOwners } = await import('./cadastre-owners');
            await requestCadastreOwners(result.linkedEkatte);
        } catch {
            /* ownership population is best-effort */
        }
    }
    return result.res;
}

export async function deleteParcel(ctx: RequestContext, parcelId: string) {
    assertCanWrite(ctx);
    return runInTenantContext(ctx, async (db) => {
        const parcel = await ParcelRepository.getOne(db, ctx, parcelId);
        if (!parcel) throw codedNotFound('PARCEL_NOT_FOUND', 'Parcel not found');

        await ParcelRepository.softDeleteOne(db, ctx, parcelId);
        await refreshLocationBounds(db, ctx, parcel.locationId);

        await logEvent(db, ctx, {
            action: 'PARCEL_DELETED',
            entityType: 'Parcel',
            entityId: parcelId,
            details: `Deleted parcel ${parcel.name}`,
            detailsJson: {
                category: 'entity_lifecycle',
                entityName: 'Parcel',
                operation: 'deleted',
                before: { name: parcel.name },
                summary: `Deleted parcel ${parcel.name}`,
            },
        });
        return { success: true };
    });
}

/**
 * Merge ≥2 parcels of a location into ONE new parcel (their geometric
 * union). The originals are soft-deleted; the union becomes a fresh parcel
 * named `name`. All geometry I/O is server-side + tenant/location-scoped
 * (a caller can never union across a tenant or field); areaHa is
 * re-derived from the union.
 */
export async function mergeParcels(
    ctx: RequestContext,
    locationId: string,
    parcelIds: string[],
    name: string,
) {
    assertCanWrite(ctx);
    const cleanName = sanitizePlainText((name ?? '').trim());
    if (!cleanName) throw badRequest('Merged parcel name is required.');
    // De-dupe defensively so a repeated id can't undercount the validation.
    const ids = [...new Set(parcelIds)];
    if (ids.length < 2) throw badRequest('Select at least two parcels to merge.');

    return runInTenantContext(ctx, async (db) => {
        const location = await db.location.findFirst({
            where: { id: locationId, tenantId: ctx.tenantId, deletedAt: null },
            select: { id: true },
        });
        if (!location) throw codedNotFound('LOCATION_NOT_FOUND', 'Location not found');

        const valid = await ParcelRepository.validIdsForLocation(db, ctx, locationId, ids);
        if (valid.size !== ids.length) {
            throw badRequest('One or more parcels were not found in this field.');
        }

        const merged = await ParcelRepository.unionForLocation(db, ctx, locationId, ids);
        if (!merged) throw badRequest('Could not merge the selected parcels.');
        if (!(await ParcelRepository.isValidGeometry(db, merged))) {
            throw badRequest('The merged shape is invalid. Check the selected parcels do not overlap badly.');
        }

        const created = await ParcelRepository.createOne(db, ctx, locationId, {
            name: cleanName,
            geometry: merged,
        });
        for (const id of ids) {
            await ParcelRepository.softDeleteOne(db, ctx, id);
        }
        await refreshLocationBounds(db, ctx, locationId);

        await logEvent(db, ctx, {
            action: 'PARCEL_MERGED',
            entityType: 'Parcel',
            entityId: created.id,
            details: `Merged ${ids.length} parcels into ${cleanName} (${created.areaHa ?? '?'} ha)`,
            detailsJson: {
                category: 'entity_lifecycle',
                entityName: 'Parcel',
                operation: 'created',
                after: { locationId, name: cleanName, areaHa: created.areaHa, mergedFrom: ids.length },
                summary: `Merged ${ids.length} parcels into ${cleanName}`,
            },
        });
        return created;
    });
}

/**
 * Split ONE parcel along a drawn line into the pieces the blade cuts it
 * into (≥2). The original is soft-deleted; each piece becomes a new parcel
 * named `${original} (n)`. Rejects a blade that doesn't fully divide the
 * parcel. Geometry I/O is server-side + tenant-scoped.
 */
export async function splitParcel(ctx: RequestContext, parcelId: string, line: LineString) {
    assertCanWrite(ctx);
    return runInTenantContext(ctx, async (db) => {
        const parcel = await ParcelRepository.getOne(db, ctx, parcelId);
        if (!parcel) throw codedNotFound('PARCEL_NOT_FOUND', 'Parcel not found');

        const pieces = await ParcelRepository.splitOne(db, ctx, parcelId, line);
        if (pieces.length < 2) {
            throw badRequest('The cut line must fully cross the parcel into two or more pieces.');
        }
        assertShapeWithinLimits(...pieces);

        const created: Array<{ id: string; areaHa: number | null }> = [];
        let n = 0;
        for (const piece of pieces) {
            n += 1;
            created.push(
                await ParcelRepository.createOne(db, ctx, parcel.locationId, {
                    name: `${parcel.name} (${n})`,
                    geometry: piece,
                }),
            );
        }
        await ParcelRepository.softDeleteOne(db, ctx, parcelId);
        await refreshLocationBounds(db, ctx, parcel.locationId);

        await logEvent(db, ctx, {
            action: 'PARCEL_SPLIT',
            entityType: 'Parcel',
            entityId: parcelId,
            details: `Split parcel ${parcel.name} into ${created.length} pieces`,
            detailsJson: {
                category: 'entity_lifecycle',
                entityName: 'Parcel',
                operation: 'updated',
                before: { name: parcel.name },
                after: { pieces: created.length },
                summary: `Split parcel ${parcel.name} into ${created.length} pieces`,
            },
        });
        return { pieces: created };
    });
}

/**
 * The crops this farm grows, for the treatment record's crop picker (#1740).
 *
 * A READ on the whole farm rather than one block, which is the gap this
 * closes: parcels were only listable per location, so a client wanting "every
 * parcel of this crop" had to fan out one request per block and group them
 * itself.
 */
export async function listTenantCropTotals(ctx: RequestContext) {
    assertCanRead(ctx);
    return runInTenantContext(ctx, (db) => ParcelRepository.listTenantCropTotals(db, ctx));
}

/**
 * The parcels of one crop, farm-wide, with their block and a display outline
 * (#1740).
 *
 * An unknown crop returns an EMPTY list rather than a 404. A crop is not an
 * entity here — it is a free string on parcels — so "no parcels carry this
 * value" is an answer and not a missing resource. A 404 would also leak
 * whether a vocabulary value is in use by anyone.
 */
export async function listTenantParcelsByCrop(
    ctx: RequestContext,
    cropType: string,
    opts: { simplifyTolerance?: number } = {},
) {
    assertCanRead(ctx);
    return runInTenantContext(ctx, (db) =>
        ParcelRepository.listTenantParcelsByCrop(db, ctx, cropType, opts),
    );
}

/**
 * Every parcel of the farm as the ASSISTANT names fields — agri-saas#3162.
 *
 * Owner ruling 2026-11-17: a farmer recording a treatment in the chat names
 * the field by its block («Север»), by a parcel or cadastral number, or by the
 * crop («цялата пшеница»). One bounded read answers all three, so resolving a
 * sentence costs one query rather than one per word.
 *
 * Ids, names, the cadastral number, the crop and the block — nothing else: no
 * geometry (the form draws the map itself) and no lease or owner data. A READ:
 * `assertCanRead`, under the tenant's RLS.
 */
export async function listParcelPlaceOptions(ctx: RequestContext) {
    assertCanRead(ctx);
    return runInTenantContext(ctx, async (db) => {
        const rows = await db.parcel.findMany({
            where: { tenantId: ctx.tenantId, deletedAt: null },
            select: {
                id: true,
                name: true,
                displayName: true,
                cadastralId: true,
                cropType: true,
                landDistrict: true,
                location: { select: { id: true, name: true } },
            },
            // Total order, `listTenantParcelOptions`' reason (#1742).
            orderBy: [{ name: 'asc' }, { id: 'asc' }],
            take: 5000,
        });
        return rows.map((p) => ({
            id: p.id,
            name: p.name,
            displayName: p.displayName,
            cadastralId: p.cadastralId,
            cropType: p.cropType,
            landDistrict: p.landDistrict,
            locationId: p.location.id,
            locationName: p.location.name,
        }));
    });
}
