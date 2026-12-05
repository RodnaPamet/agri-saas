/**
 * КАИС cadastre OpenData import — off-thread job.
 *
 * Enqueued by `stageLocationCadastreImport` with a list of cadastral
 * identifiers (ЕКАТТЕ.масив.номер). The worker:
 *   1. groups the identifiers by their 5-digit ЕКАТТЕ (the settlement archive
 *      that must be fetched);
 *   2. for each ЕКАТТЕ, resolves the land-parcels ZIP CACHE-FIRST — a fresh
 *      global `CadastreArchive` row (within the TTL) reuses the stored ZIP;
 *      otherwise it fetches from КАИС OpenData (`CadastreOpenDataClient`),
 *      stores the bytes, and upserts the archive row. That step is
 *      `resolveCadastreArchive` in `./cadastre-archive`, shared with the
 *      cadastre lookup's index job (#3307) so the two cannot drift;
 *   3. parses the shapefile ZIP (`parseShapefileZip`) and selects only the
 *      features whose parsed `cadastralId` was requested;
 *   4. STRIPS owner-ish attributes (privacy) from every selected feature;
 *   5. appends them to the location via `ParcelRepository.addParcelsForLocation`
 *      — reprojecting КС2005 (7801) / UTM 35N (32635) metres to WGS84 via the
 *      Part A source-SRID resolution (a resolved `.prj`, else the PostGIS
 *      probe);
 *   6. reports which requested identifiers were NOT found.
 *
 * PRIVACY: only the land-parcels archive is fetched; the client refuses
 * ownership registers, and the strip is a defence-in-depth backstop.
 *
 * Non-retrying (`attempts: 1`). Import is ADDITIVE (existing parcels kept).
 */
import crypto from 'node:crypto';
import { Prisma } from '@prisma/client';

import { prisma } from '@/lib/prisma';
import { env } from '@/env';
import { logger } from '@/lib/observability/logger';
import { runJob } from '@/lib/observability/job-runner';
import { runInTenantContext } from '@/lib/db-context';
import { parseShapefileZip, type ParsedParcel } from '@/lib/spatial/parse';
import {
    assertParcelComplexity,
    CADASTRE_ARCHIVE_UNPACKED_LIMIT,
    SpatialLimitError,
} from '@/lib/spatial/limits';
import { CodedFailureError } from '@/lib/errors/coded-failure';
import { ParcelRepository } from '@/app-layer/repositories/ParcelRepository';
import { logEvent } from '@/app-layer/events/audit';
import { computePermissions } from '@/lib/tenant-context';
import { getPermissionsForRole, parsePermissionsJson } from '@/lib/permissions';
import { CadastreOpenDataClient, CadastreOpenDataError } from '@/lib/cadastre/opendata-client';
import { looksProjected, resolveCadastreArchive } from './cadastre-archive';
import { prismaFolderSource, queueFolderMapBuild } from './cadastre-folder-map';
import { groupByEkatte } from '@/lib/cadastre/identifier';
import { stripOwnerAttributes } from '@/lib/cadastre/privacy';
import type { RequestContext } from '@/app-layer/types';
import type { CadastreImportJobPayload } from './types';

export interface CadastreImportJobResult {
    tenantId: string;
    locationId: string;
    requested: number;
    /** Parcels created (features that matched a requested identifier). */
    imported: number;
    /**
     * Requested identifiers КАИС does not have: their settlement is not
     * published, or its archive holds no such parcel. A statement about the
     * SOURCE (#3334).
     */
    notFound: string[];
    /**
     * Requested identifiers whose settlement could not be READ this time —
     * the portal refused or timed out, its folder map is still being built,
     * or the folder is there without its land-parcels archive. A statement
     * about our access, never about the parcel: asking again later may find
     * it. Until #3334 these were reported as `notFound`, which told a farmer
     * a real parcel did not exist.
     */
    unavailable: string[];
    /** ЕКАТТЕ archives served from cache vs freshly fetched. */
    ekatteCached: string[];
    ekatteFetched: string[];
    bounds: [number, number, number, number] | null;
    jobRunId: string;
}

/**
 * Whether a failure to resolve a settlement's archive means КАИС does not
 * publish it — a COMPLETE walk or folder map without it (`not_found`).
 * Everything else is a failure to read: a refusal (`rate_limited`, `http`),
 * a map still being built (`map_pending`), a folder without its land-parcels
 * archive (`no_archive`, possibly mid-regeneration), a timeout. Exported for
 * its test.
 */
export function isSettlementAbsent(err: unknown): boolean {
    return err instanceof CadastreOpenDataError && err.code === 'not_found';
}

/** Build the job's RequestContext from the requester's ACTIVE membership. */
async function buildJobContext(payload: CadastreImportJobPayload): Promise<RequestContext> {
    const membership = await prisma.tenantMembership.findFirst({
        where: { userId: payload.initiatedByUserId, tenantId: payload.tenantId, status: 'ACTIVE' },
        include: { customRole: true },
    });
    if (!membership) {
        logger.error('cadastre-import.membership_missing', {
            component: 'cadastre-import',
            tenantId: payload.tenantId,
            userId: payload.initiatedByUserId,
        });
        throw internalCadastreFailure();
    }
    const effectiveRole = membership.customRole?.baseRole ?? membership.role;
    const appPermissions = membership.customRole
        ? parsePermissionsJson(membership.customRole.permissionsJson, membership.customRole.baseRole)
        : getPermissionsForRole(membership.role);
    return {
        requestId: payload.requestId ?? `cadastre-import-${payload.tenantId}`,
        userId: payload.initiatedByUserId,
        tenantId: payload.tenantId,
        role: effectiveRole,
        permissions: computePermissions(effectiveRole),
        appPermissions,
    };
}

/**
 * The one failure a farmer cannot act on — cadastre half.
 *
 * Mirrors `internalImportFailure` in `spatial-import.ts`. Three conditions
 * here are broken invariants rather than refusals: the initiator's
 * membership vanished, their write permission vanished, or the target
 * location vanished, all between the POST and the worker. Each used to
 * throw an English sentence with two raw cuids in it, and `failedReason` is
 * rendered verbatim by the import modal.
 *
 * `CADASTRE_` and not `SPATIAL_` even though the condition is identical,
 * for the same reason as the geometry codes: a client showing this knows
 * which import the user was running and may word it differently.
 */
function internalCadastreFailure(): CodedFailureError {
    return new CodedFailureError(
        'The cadastre import could not be completed. Please try again.',
        'CADASTRE_IMPORT_INTERNAL',
    );
}

/** Job entry point — fetch + parse + select + persist requested parcels. */
export async function runCadastreImport(
    payload: CadastreImportJobPayload,
): Promise<CadastreImportJobResult> {
    const jobRunId = crypto.randomUUID();
    return runJob('cadastre-import', async () => {
        if (!env.CADASTRE_OPENDATA_INDEX_URL) {
            // Its own code, not the internal one: this is REACHABLE and the
            // remedy is real. The GET half of the route reports
            // `{ enabled: false }` when КАИС is unconfigured, but the POST
            // half does not gate on it — a client that enqueues anyway lands
            // here, and «ask your administrator to configure КАИС» is a
            // sentence worth being able to write in Bulgarian.
            throw new CodedFailureError(
                'Cadastre import is not configured on this deployment.',
                'CADASTRE_NOT_CONFIGURED',
            );
        }
        const ctx = await buildJobContext(payload);
        if (!ctx.permissions.canWrite) {
            logger.error('cadastre-import.write_permission_lost', {
                component: 'cadastre-import',
                tenantId: payload.tenantId,
                userId: payload.initiatedByUserId,
            });
            throw internalCadastreFailure();
        }

        const client = new CadastreOpenDataClient({
            baseUrl: env.CADASTRE_OPENDATA_INDEX_URL,
            folders: prismaFolderSource(),
        });
        const groups = groupByEkatte(payload.identifiers);
        const requestedSet = new Set(payload.identifiers);
        const matched = new Set<string>();
        const selected: ParsedParcel[] = [];
        const ekatteCached: string[] = [];
        const ekatteFetched: string[] = [];
        // Identifiers of settlements the source did not serve (#3334).
        const unreadable = new Set<string>();
        // Source SRID resolved from a shapefile `.prj` (КАИС ships КС2005/7801).
        // Preferred over the probe; the probe is the prj-less fallback.
        let detectedSrid: number | undefined;

        for (const [ekatte, ids] of groups) {
            const idSet = new Set(ids);
            let archive: { buffer: Buffer; cached: boolean };
            try {
                archive = await resolveCadastreArchive(client, ekatte);
            } catch (err) {
                // The map that says where the settlement is is still being
                // built (#3333): make sure it is, so a retry can succeed.
                if (err instanceof CadastreOpenDataError && err.code === 'map_pending') {
                    await queueFolderMapBuild('import');
                }
                logger.warn('cadastre-import.archive_unresolved', {
                    component: 'cadastre-import',
                    tenantId: ctx.tenantId,
                    ekatte,
                    error: err instanceof Error ? err.message : String(err),
                });
                // Only a settlement КАИС does not publish is "not found";
                // anything else is a failure to read it (#3334).
                if (!isSettlementAbsent(err)) for (const id of ids) unreadable.add(id);
                continue;
            }
            (archive.cached ? ekatteCached : ekatteFetched).push(ekatte);

            // Its own unpacked cap (#3317): this job parses the whole
            // settlement and selects afterwards, so the upload default —
            // derived from what `assertParcelComplexity` admits — would
            // refuse an ordinary large settlement.
            const { parcels, srid } = await parseShapefileZip(archive.buffer, {
                unpackedCapBytes: CADASTRE_ARCHIVE_UNPACKED_LIMIT,
            });
            if (srid !== undefined) detectedSrid = srid;
            for (const p of parcels) {
                if (p.cadastralId && idSet.has(p.cadastralId)) {
                    matched.add(p.cadastralId);
                    selected.push({ ...p, properties: stripOwnerAttributes(p.properties) });
                }
            }
        }

        const unavailable = payload.identifiers.filter((id) => !matched.has(id) && unreadable.has(id));
        const notFound = payload.identifiers.filter((id) => !matched.has(id) && !unreadable.has(id));

        if (selected.length === 0) {
            logger.info('cadastre-import.no_matches', {
                component: 'cadastre-import',
                tenantId: ctx.tenantId,
                locationId: payload.locationId,
                requested: requestedSet.size,
                unavailable: unavailable.length,
            });
            return {
                tenantId: ctx.tenantId,
                locationId: payload.locationId,
                requested: requestedSet.size,
                imported: 0,
                notFound,
                unavailable,
                ekatteCached,
                ekatteFetched,
                bounds: null,
                jobRunId,
            };
        }

        // Complexity caps (pure, pre-persist) — same bound as the upload path.
        assertParcelComplexity(selected);

        const { imported, bounds } = await runInTenantContext(ctx, async (db) => {
            const location = await db.location.findFirst({
                where: { id: payload.locationId, tenantId: ctx.tenantId, deletedAt: null },
                select: { id: true },
            });
            if (!location) {
                logger.error('cadastre-import.location_missing', {
                    component: 'cadastre-import',
                    tenantId: ctx.tenantId,
                    locationId: payload.locationId,
                });
                throw internalCadastreFailure();
            }

            // Topology check over every selected geometry (raw — SRID-independent).
            let invalidNames: string[];
            try {
                invalidNames = await ParcelRepository.findInvalidGeometryNames(db, selected);
            } catch (err) {
                logger.warn('cadastre-import.geometry_parse_rejected', {
                    component: 'cadastre-import',
                    tenantId: ctx.tenantId,
                    error: err instanceof Error ? err.message : String(err),
                });
                // CADASTRE_ and not SPATIAL_ for the three codes in this job,
                // even though the three conditions are the same ones the
                // upload path hits: the REMEDY is different, and the remedy is
                // what a code exists to name. Nobody uploaded anything here —
                // the geometry came from КАИС OpenData — so "fix the geometry
                // and re-upload" would be nonsense advice to a farmer who only
                // typed an identifier.
                throw new SpatialLimitError(
                    'Cadastre import contains malformed geometry.',
                    'CADASTRE_GEOMETRY_UNPARSEABLE',
                    422,
                );
            }
            if (invalidNames.length > 0) {
                const preview = invalidNames.slice(0, 5).join(', ');
                throw new SpatialLimitError(
                    `Cadastre import contains ${invalidNames.length} invalid (self-intersecting) parcel(s): ${preview}.`,
                    'CADASTRE_GEOMETRY_INVALID',
                    422,
                    // Count only — the names are КАИС parcel designations in
                    // the English message and do not belong in `params`.
                    { count: invalidNames.length },
                );
            }

            // Resolve the source SRID. КАИС land-parcels ship КС2005 (7801),
            // usually WITH a .prj (`detectedSrid`). Prefer that; only when the
            // coordinates are projected metres AND no .prj resolved them, PROBE
            // 7801 vs 32635 by which transforms inside Bulgaria (Part A).
            let sourceSrid: number | undefined = detectedSrid;
            if (sourceSrid === undefined && looksProjected(selected)) {
                sourceSrid = (await ParcelRepository.probeSourceSrid(db, selected)) ?? undefined;
                if (sourceSrid === undefined) {
                    throw new SpatialLimitError(
                        'Cadastre features are in projected metres but the source CRS (КС2005 / UTM 35N) ' +
                            'could not be resolved by reprojection.',
                        'CADASTRE_SOURCE_CRS_UNRESOLVED',
                        422,
                    );
                }
            }

            const parcelIds = await ParcelRepository.addParcelsForLocation(
                db,
                ctx,
                payload.locationId,
                selected,
                undefined,
                sourceSrid,
            );
            const fullBounds = await ParcelRepository.boundsForLocation(db, ctx, payload.locationId);
            await db.location.update({
                where: { id: payload.locationId },
                data: {
                    spatialFormat: 'shapefile',
                    boundsJson: fullBounds
                        ? (fullBounds as unknown as Prisma.InputJsonValue)
                        : Prisma.JsonNull,
                },
            });

            await logEvent(db, ctx, {
                action: 'LOCATION_SPATIAL_IMPORTED',
                entityType: 'Location',
                entityId: payload.locationId,
                details: `Imported ${parcelIds.length} parcels from КАИС cadastre`,
                detailsJson: {
                    category: 'entity_lifecycle',
                    entityName: 'Location',
                    operation: 'updated',
                    after: { source: 'kais-opendata', parcelCount: parcelIds.length },
                    summary: `Imported ${parcelIds.length} cadastre parcels (${matched.size} identifiers)`,
                },
            });

            return { imported: parcelIds.length, bounds: fullBounds, parcelIds };
        });

        // Best-effort soil fetch for the imported parcels (never blocks).
        try {
            const { enqueueParcelSoilFetch } = await import('@/app-layer/usecases/soil');
            const created = await runInTenantContext(ctx, (db) =>
                db.parcel.findMany({
                    where: { locationId: payload.locationId, tenantId: ctx.tenantId, deletedAt: null },
                    orderBy: { createdAt: 'desc' },
                    take: imported,
                    select: { id: true },
                }),
            );
            await enqueueParcelSoilFetch(ctx, created.map((p) => p.id));
        } catch {
            /* soil fetch is best-effort */
        }

        // Best-effort legal-entity ownership population for the imported
        // settlements (global CadastreOwner cache, TTL-guarded; parcels surface
        // the owner via a read-time join on cadastralId). Never blocks the
        // import; personal data is dropped in the extractor, never persisted.
        try {
            const { fetchAndStoreCadastreOwners } = await import('@/app-layer/usecases/cadastre-owners');
            for (const ekatte of new Set([...ekatteFetched, ...ekatteCached])) {
                await fetchAndStoreCadastreOwners(ekatte).catch(() => undefined);
            }
        } catch {
            /* ownership population is best-effort */
        }

        logger.info('cadastre-import.completed', {
            component: 'cadastre-import',
            tenantId: ctx.tenantId,
            locationId: payload.locationId,
            jobRunId,
            imported,
            notFound: notFound.length,
            unavailable: unavailable.length,
        });

        return {
            tenantId: ctx.tenantId,
            locationId: payload.locationId,
            requested: requestedSet.size,
            imported,
            notFound,
            unavailable,
            ekatteCached,
            ekatteFetched,
            bounds,
            jobRunId,
        };
    }, { tenantId: payload.tenantId });
}
