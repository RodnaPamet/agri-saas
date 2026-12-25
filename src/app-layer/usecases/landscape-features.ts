/**
 * Landscape features ДЗЕС 8б asks a farm to keep, per parcel (#3575, roadmap
 * step 5; owner 2026-12-18): detected from Meta's canopy-height map, then
 * confirmed, deleted or (web) redrawn by the farmer.
 *
 * The scan reads the canopy over the NETWORK, so it is three steps and the
 * middle one holds no database connection: read what to fetch (one tenant
 * transaction), fetch (none), write the patches (another). A slow tile host
 * must not pin a pool connection — #1191's P0.8 is what that costs at
 * `PG_POOL_MAX`.
 */
import { randomUUID } from 'node:crypto';
import type { FeatureCollection, MultiPolygon, Polygon } from 'geojson';
import type { RequestContext } from '../types';
import { assertCanRead, assertCanWrite } from '../policies/common';
import { logEvent } from '../events/audit';
import { logger } from '@/lib/observability/logger';
import { createOnceInTenantContext } from '@/lib/db/create-once';
import { runInTenantContext } from '@/lib/db-context';
import { codedBadRequest, codedNotFound } from '@/lib/errors/types';
import {
    canopyPatchesSql,
    insertFarmerLandscapeFeatureSql,
    insertLandscapeFeatureSql,
    landscapeFeaturesSql,
    landscapeScanAreaSql,
    reshapeLandscapeFeatureSql,
} from '@/lib/db/geo';
import {
    CHM_ATTRIBUTION,
    chmMetadataUrl,
    chmTileKey,
    chmWindowRasterHex,
    readChmWindow,
    type RangeFetch,
} from '@/lib/terrain/canopy-height';
import { imageryDateAt } from '@/lib/terrain/canopy-dates';
import { classifyCanopyPatches, worthSuggesting, type CanopyPatch, type LandscapeKind } from '@/lib/regulatory/landscape-features';
import { DZES8_FEATURES } from '@/lib/regulatory/bg-land-rules';

/** Owner 2026-12-18: features up to 5 m outside the outline count. */
export const LANDSCAPE_BUFFER_M = 5;
/** Canopy this tall or taller is woody; below it the map cannot tell a bush from a crop. */
export const LANDSCAPE_MIN_HEIGHT_M = 2;
export const LANDSCAPE_SOURCE = 'meta-chm-v1';

export interface LandscapeScanDeps {
    fetchRange: RangeFetch;
    fetchJson: (url: string) => Promise<unknown>;
}

export type LandscapeScanStatus = 'scanned' | 'unchanged' | 'no-outline' | 'spans-tiles';

export interface LandscapeScanResult {
    status: LandscapeScanStatus;
    features: number;
    woodlandM2: number;
}

interface ScanAreaRow {
    hasOutline: boolean;
    outlineHash: string | null;
    west: number | null;
    south: number | null;
    east: number | null;
    north: number | null;
    lonMin: number | null;
    latMin: number | null;
    lonMax: number | null;
    latMax: number | null;
}

/**
 * Scan one parcel. An unchanged outline that was scanned before is left alone
 * unless `force`. Re-scanning replaces the parcel's SUGGESTED rows only;
 * what the farmer confirmed, redrew or deleted stays, and a new suggestion
 * overlapping it is not written.
 */
export async function scanParcelLandscapeFeatures(
    ctx: RequestContext,
    parcelId: string,
    deps: LandscapeScanDeps,
    opts: { force?: boolean } = {},
): Promise<LandscapeScanResult> {
    assertCanWrite(ctx);
    const plan = await runInTenantContext(ctx, async (db) => {
        const parcel = await db.parcel.findFirst({
            where: { id: parcelId, tenantId: ctx.tenantId, deletedAt: null },
            select: { id: true },
        });
        if (!parcel) throw codedNotFound('PARCEL_NOT_FOUND', 'Parcel not found.');
        const [area] = await db.$queryRaw<ScanAreaRow[]>(landscapeScanAreaSql(ctx.tenantId, parcelId, LANDSCAPE_BUFFER_M));
        const previous = await db.landscapeFeatureScan.findUnique({ where: { parcelId }, select: { outlineHash: true } });
        return { area, previousHash: previous?.outlineHash ?? null };
    });

    const a = plan.area;
    if (!a || !a.hasOutline || a.west === null || a.lonMin === null) return { status: 'no-outline', features: 0, woodlandM2: 0 };
    if (!opts.force && plan.previousHash === a.outlineHash) return { status: 'unchanged', features: 0, woodlandM2: 0 };

    // One tile covers ~78 km; a field across a tile edge is rare and is said
    // rather than measured on half of itself.
    const key = chmTileKey(Number(a.lonMin), Number(a.latMin));
    if (chmTileKey(Number(a.lonMax), Number(a.latMax)) !== key) return { status: 'spans-tiles', features: 0, woodlandM2: 0 };

    const window = await readChmWindow(
        key,
        { west: Number(a.west), south: Number(a.south), east: Number(a.east), north: Number(a.north) },
        deps.fetchRange,
    );
    const meta = (await deps.fetchJson(chmMetadataUrl(key))) as FeatureCollection<Polygon | MultiPolygon>;
    const rasterHex = chmWindowRasterHex(window);

    // Polygonising a field's canopy is the heavy step: measured on real
    // canopy around 15655-19, the default 5 s interactive limit was not
    // enough. A minute, for this one write only.
    return runInTenantContext(ctx, async (db) => {
        const t0 = Date.now();
        const patches = await db.$queryRaw<CanopyPatch[]>(
            canopyPatchesSql({
                tenantId: ctx.tenantId,
                parcelId,
                rasterHex,
                minHeightM: LANDSCAPE_MIN_HEIGHT_M,
                bufferM: LANDSCAPE_BUFFER_M,
                rowGapM: DZES8_FEATURES.treeRowMaxCrownGapM,
            }),
        );
        const patchesMs = Date.now() - t0;
        const classified = classifyCanopyPatches(
            patches.map((p) => ({
                ...p,
                cluster: Number(p.cluster),
                areaM2: Number(p.areaM2),
                lengthM: Number(p.lengthM),
                widthM: Number(p.widthM),
                maxHeightM: Number(p.maxHeightM ?? 0),
                lon: Number(p.lon),
                lat: Number(p.lat),
                clusterMembers: Number(p.clusterMembers),
                clusterAreaM2: Number(p.clusterAreaM2),
                clusterLengthM: Number(p.clusterLengthM),
                clusterWidthM: Number(p.clusterWidthM),
            })),
        );

        // Only what is worth a farmer's tap (owner 2026-12-19): no single
        // trees, nothing under 200 m² of canopy.
        const suggested = classified.features.filter(worthSuggesting);
        // Low-scrub suggestions are the NDVI sweep's (#3584), not this scan's.
        await db.landscapeFeature.deleteMany({ where: { tenantId: ctx.tenantId, parcelId, status: 'SUGGESTED', kind: { notIn: ['LOW_SCRUB', 'GREEN_PART'] } } });
        let written = 0;
        for (const f of suggested) { // guardrail-allow: n+1 — one INSERT per feature, a field has tens
            written += await db.$executeRaw(
                insertLandscapeFeatureSql({
                    id: randomUUID(),
                    tenantId: ctx.tenantId,
                    parcelId,
                    kind: f.kind,
                    geojson: f.geojson,
                    areaM2: round1(f.areaM2),
                    lengthM: round1(f.lengthM),
                    widthM: round1(f.widthM),
                    maxHeightM: f.maxHeightM,
                    imageryDate: imageryDateAt(meta, f.lon, f.lat),
                    source: LANDSCAPE_SOURCE,
                }),
            );
        }
        const woodlandM2 = Math.round(classified.woodlandM2);
        await db.landscapeFeatureScan.upsert({
            where: { parcelId },
            create: { tenantId: ctx.tenantId, parcelId, outlineHash: a.outlineHash!, tileKeys: [key], features: written, woodlandM2 },
            update: { outlineHash: a.outlineHash!, tileKeys: [key], features: written, woodlandM2, scannedAt: new Date() },
        });
        logger.info('landscape_scan.done', {
            component: 'landscape-features', parcelId, tileKey: key, patches: patches.length,
            features: written, woodlandM2, noise: classified.noise, notSuggested: classified.features.length - suggested.length, patchesMs, window: `${window.width}x${window.height}`,
        });
        return { status: 'scanned' as const, features: written, woodlandM2 };
    }, { timeout: SCAN_WRITE_TIMEOUT_MS });
}

const round1 = (n: number) => Math.round(n * 10) / 10;

/** The scan's write transaction; see the comment at its call. */
export const SCAN_WRITE_TIMEOUT_MS = 60_000;

export interface LandscapeFeatureView {
    id: string;
    kind: LandscapeKind;
    status: 'SUGGESTED' | 'CONFIRMED';
    geometry: MultiPolygon;
    areaM2: number;
    lengthM: number;
    widthM: number;
    maxHeightM: number;
    imageryDate: string | null;
    /** `meta-chm-v1`, or `farmer` once redrawn. */
    source: string;
    /** The 12-month Sentinel-2 check (#3583); null until a summer of NDVI is stored. */
    satelliteCheck: 'PRESENT' | 'CLEARED_SUSPECT' | 'TOO_SMALL' | 'NO_DATA' | null;
    satelliteCheckedAt: string | null;
}

export interface ParcelLandscapeFeatures {
    parcelId: string;
    /** Null until the parcel has been scanned. */
    scannedAt: string | null;
    features: LandscapeFeatureView[];
    /** Woodland over 0.3 ha left out (not a ДЗЕС 8 feature), m². */
    woodlandM2: number;
    /** ДЗЕС 8в: no cutting hedges or trees in this window (MM-DD). */
    noCutting: { from: string; to: string };
    attribution: string;
}

export async function getParcelLandscapeFeatures(ctx: RequestContext, parcelId: string): Promise<ParcelLandscapeFeatures> {
    assertCanRead(ctx);
    return runInTenantContext(ctx, async (db) => {
        const parcel = await db.parcel.findFirst({
            where: { id: parcelId, tenantId: ctx.tenantId, deletedAt: null },
            select: { id: true },
        });
        if (!parcel) throw codedNotFound('PARCEL_NOT_FOUND', 'Parcel not found.');
        const scan = await db.landscapeFeatureScan.findUnique({ where: { parcelId }, select: { scannedAt: true, woodlandM2: true } });
        const rows = await db.$queryRaw<
            Array<{ id: string; kind: LandscapeKind; status: 'SUGGESTED' | 'CONFIRMED'; areaM2: number; lengthM: number; widthM: number; maxHeightM: number; imageryDate: string | null; source: string; geojson: string; satelliteCheck: LandscapeFeatureView['satelliteCheck']; satelliteCheckedAt: Date | null }>
        >(landscapeFeaturesSql(ctx.tenantId, parcelId));
        return {
            parcelId,
            scannedAt: scan ? scan.scannedAt.toISOString() : null,
            // A suggestion written before the size rule (#3575 follow-up) is
            // hidden here rather than deleted: a confirmed feature always shows.
            features: rows.filter((r) => r.status === 'CONFIRMED' || worthSuggesting({ kind: r.kind, areaM2: Number(r.areaM2) })).map((r) => ({
                id: r.id,
                kind: r.kind,
                status: r.status,
                geometry: JSON.parse(r.geojson) as MultiPolygon,
                areaM2: Number(r.areaM2),
                lengthM: Number(r.lengthM),
                widthM: Number(r.widthM),
                maxHeightM: Number(r.maxHeightM),
                imageryDate: r.imageryDate,
                source: r.source,
                satelliteCheck: r.satelliteCheck,
                satelliteCheckedAt: r.satelliteCheckedAt ? new Date(r.satelliteCheckedAt).toISOString() : null,
            })),
            woodlandM2: scan ? Math.round(scan.woodlandM2) : 0,
            noCutting: { from: DZES8_FEATURES.noCuttingFrom, to: DZES8_FEATURES.noCuttingTo },
            attribution: CHM_ATTRIBUTION,
        };
    });
}

export type FarmerLandscapeKind = 'SINGLE_TREE' | 'TREE_ROW' | 'TREE_GROUP' | 'HEDGEROW';

/**
 * A feature the farmer marks on the parcel (#3619; owner 2026-12-19: «These
 * also need to be somehow able to be marked on the parcel itself»): drawn
 * corner by corner on the phone or the web, given its kind, CONFIRMED and the
 * farmer's from the start. Height is unknown (0): clients say its size only.
 */
export async function createLandscapeFeature(
    ctx: RequestContext,
    parcelId: string,
    kind: FarmerLandscapeKind,
    geometry: Polygon | MultiPolygon,
    idempotencyKey?: string | null,
): Promise<{ id: string }> {
    assertCanWrite(ctx);
    if (geometry.type !== 'Polygon' && geometry.type !== 'MultiPolygon') {
        throw codedBadRequest('LANDSCAPE_FEATURE_GEOMETRY_INVALID', 'A feature is an area: a Polygon or MultiPolygon.');
    }
    return createOnceInTenantContext(ctx, {
        key: idempotencyKey,
        kind: 'landscape-feature',
        body: { parcelId, kind, geometry },
        read: (db, id) => db.landscapeFeature.findFirst({
            where: { id, tenantId: ctx.tenantId, status: { not: 'DELETED' } },
            select: { id: true },
        }),
        recordId: (row) => row.id,
    }, async (db) => {
        const parcel = await db.parcel.findFirst({ where: { id: parcelId, tenantId: ctx.tenantId, deletedAt: null }, select: { id: true } });
        if (!parcel) throw codedNotFound('PARCEL_NOT_FOUND', 'Parcel not found.');
        const id = randomUUID();
        const rows = await db.$queryRaw<Array<{ id: string }>>(
            insertFarmerLandscapeFeatureSql({ id, tenantId: ctx.tenantId, parcelId, kind, geojson: JSON.stringify(geometry), userId: ctx.userId }),
        );
        if (rows.length === 0) {
            throw codedBadRequest('LANDSCAPE_FEATURE_OFF_PARCEL', 'The feature does not touch the parcel or the 5 m around it.');
        }
        await logEvent(db, ctx, {
            action: 'LANDSCAPE_FEATURE_CREATED',
            entityType: 'LandscapeFeature',
            entityId: id,
            details: `Landscape feature drawn: ${kind.toLowerCase()}`,
            detailsJson: { category: 'entity_lifecycle', entityName: 'LandscapeFeature', operation: 'created', after: { kind }, parcelId },
        });
        return { id };
    });
}

/** A feature's kind, changed by the farmer (#3619). The NDVI sweep's kinds are not offered. */
export async function setLandscapeFeatureKind(ctx: RequestContext, featureId: string, kind: FarmerLandscapeKind): Promise<{ id: string; kind: FarmerLandscapeKind }> {
    assertCanWrite(ctx);
    return runInTenantContext(ctx, async (db) => {
        const f = await db.landscapeFeature.findFirst({
            where: { id: featureId, tenantId: ctx.tenantId, status: { not: 'DELETED' } },
            select: { id: true, kind: true, parcelId: true },
        });
        if (!f) throw codedNotFound('LANDSCAPE_FEATURE_NOT_FOUND', 'Landscape feature not found.');
        await db.landscapeFeature.update({ where: { id: featureId }, data: { kind, decidedAt: new Date(), decidedById: ctx.userId } });
        await logEvent(db, ctx, {
            action: 'LANDSCAPE_FEATURE_KIND_CHANGED',
            entityType: 'LandscapeFeature',
            entityId: featureId,
            details: `Landscape feature kind: ${f.kind.toLowerCase()} → ${kind.toLowerCase()}`,
            detailsJson: {
                category: 'entity_lifecycle', entityName: 'LandscapeFeature', operation: 'updated',
                changedFields: ['kind'], before: { kind: f.kind }, after: { kind }, parcelId: f.parcelId,
            },
        });
        return { id: featureId, kind };
    });
}

/** Confirm a feature, or delete (hide) a suggestion or a confirmed one. */
export async function decideLandscapeFeature(
    ctx: RequestContext,
    featureId: string,
    status: 'CONFIRMED' | 'DELETED',
): Promise<{ id: string; status: 'CONFIRMED' | 'DELETED' }> {
    assertCanWrite(ctx);
    return runInTenantContext(ctx, async (db) => {
        const f = await db.landscapeFeature.findFirst({
            where: { id: featureId, tenantId: ctx.tenantId, status: { not: 'DELETED' } },
            select: { id: true, status: true, parcelId: true },
        });
        if (!f) throw codedNotFound('LANDSCAPE_FEATURE_NOT_FOUND', 'Landscape feature not found.');
        await db.landscapeFeature.update({
            where: { id: featureId },
            data: { status, decidedAt: new Date(), decidedById: ctx.userId },
        });
        await logEvent(db, ctx, {
            action: status === 'CONFIRMED' ? 'LANDSCAPE_FEATURE_CONFIRMED' : 'LANDSCAPE_FEATURE_DELETED',
            entityType: 'LandscapeFeature',
            entityId: featureId,
            details: `Landscape feature ${status.toLowerCase()}`,
            detailsJson: {
                category: 'entity_lifecycle',
                entityName: 'LandscapeFeature',
                operation: 'updated',
                changedFields: ['status'],
                before: { status: f.status },
                after: { status },
                parcelId: f.parcelId,
            },
        });
        return { id: featureId, status };
    });
}

/** Redraw a feature (web). It becomes the farmer's and counts as confirmed. */
export async function reshapeLandscapeFeature(
    ctx: RequestContext,
    featureId: string,
    geometry: Polygon | MultiPolygon,
): Promise<{ id: string }> {
    assertCanWrite(ctx);
    if (geometry.type !== 'Polygon' && geometry.type !== 'MultiPolygon') {
        throw codedBadRequest('LANDSCAPE_FEATURE_GEOMETRY_INVALID', 'A feature is an area: a Polygon or MultiPolygon.');
    }
    return runInTenantContext(ctx, async (db) => {
        const rows = await db.$queryRaw<Array<{ id: string }>>(
            reshapeLandscapeFeatureSql(ctx.tenantId, featureId, JSON.stringify(geometry), ctx.userId),
        );
        if (rows.length === 0) throw codedNotFound('LANDSCAPE_FEATURE_NOT_FOUND', 'Landscape feature not found.');
        await logEvent(db, ctx, {
            action: 'LANDSCAPE_FEATURE_RESHAPED',
            entityType: 'LandscapeFeature',
            entityId: featureId,
            details: 'Landscape feature redrawn',
            detailsJson: {
                category: 'entity_lifecycle',
                entityName: 'LandscapeFeature',
                operation: 'updated',
                changedFields: ['geometry', 'source', 'status'],
            },
        });
        return { id: featureId };
    });
}
