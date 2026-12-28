/**
 * Spatial-upload abuse hardening — off-thread parcel-boundary import.
 *
 * Triggered by `POST /api/t/:slug/locations/:id/spatial-import`. The
 * HTTP layer enforces the per-format byte cap, stages the upload to
 * storage (domain `spatial`), records a FileRecord, and enqueues this
 * job. The worker does the expensive, attacker-influenced work where a
 * slow job is the norm — never on the request thread.
 *
 * ## Why not parse synchronously inside the request
 *
 * `ST_GeomFromGeoJSON` / `ST_Area` cost scales with vertex count, and
 * `shpjs` decompresses + reprojects a whole shapefile in-process. A
 * hostile (or merely huge) upload could pin a CPU for seconds — every
 * other request on that instance would stall. Moving the parse to BullMQ
 * isolates that cost.
 *
 * ## Defence layers (in order)
 *
 *   1. **Per-format byte cap** — enforced at the HTTP boundary BEFORE
 *      staging (shapefile 5 MB / GeoJSON·KML 10 MB). The densest format
 *      gets the tightest cap. (`assertUploadWithinSize`.) A `.kmz` is
 *      compressed, so the cap on the archive alone would not bound the
 *      parse; the parser holds the KML it unpacks to the KML cap as well,
 *      counting bytes as they inflate (#3309).
 *   2. **30s parse budget** — the parse runs under a wall-clock race so
 *      the async shapefile path can never run away. The byte cap is the
 *      real CPU bound (parsing ≤10 MB is sub-second); the budget is the
 *      belt-and-braces backstop.
 *   3. **Parcel-complexity caps** — max parcels, max vertices per
 *      parcel, max vertices total. Checked AFTER parse, BEFORE persist,
 *      pure + DB-free. (`assertParcelComplexity`.)
 *   4. **Topology validation** — every parcel's geometry is run through
 *      a single batched `ST_IsValid` query; a self-intersecting polygon
 *      fails the WHOLE import closed (it would otherwise yield a
 *      meaningless `ST_Area`). (`ParcelRepository.findInvalidGeometryNames`.)
 *
 * Only after all four pass does `addParcelsForLocation` run.
 *
 * ## Re-trigger behaviour
 *
 * Non-retrying (`attempts: 1`), and import now RECONCILES rather than appends.
 * `mergeParcelsForLocation` matches each incoming shape against the location's
 * existing parcels by geometry overlap: a match UPDATES that parcel in place
 * (same row, same id, so its crop seasons, weed observations and completed
 * operation lines all follow), a non-match is INSERTED, and an existing parcel
 * the file does not contain is KEPT AND FLAGGED with `absentFromImportAt`.
 * Nothing is deleted.
 *
 * That makes a re-trigger SAFE, which it was not: the import used to be purely
 * additive, so re-running it gave the location a second copy of every field —
 * the original holding all of the history and the duplicate holding none.
 * Re-running now updates the same rows a second time and changes nothing else.
 *
 * A hard reject (cap / topology / budget) still fails closed BEFORE any parcel
 * is written or flagged, and is surfaced via `failedReason` to the upload
 * modal.
 *
 * The staged file of a failed import is deleted, and so is the file a
 * successful one replaces: no screen re-triggers an import, so nothing reads
 * either again and both would count against the farm's storage for ever.
 */
import crypto from 'node:crypto';
import { Prisma } from '@prisma/client';

import { prisma } from '@/lib/prisma';
import { getStorageProvider } from '@/lib/storage';
import { logger } from '@/lib/observability/logger';
import { mergeRequestContext } from '@/lib/observability/context';
import { runJob } from '@/lib/observability/job-runner';
import { runInTenantContext } from '@/lib/db-context';
import { detectFormat, parseSpatialFile, type ParseResult } from '@/lib/spatial/parse';
import {
    SPATIAL_PARSE_TIMEOUT_MS,
    parseTimeoutError,
    SpatialLimitError,
    assertParcelComplexity,
} from '@/lib/spatial/limits';
import { CodedFailureError } from '@/lib/errors/coded-failure';
import { discardUnusedSpatialFile } from '@/lib/upload/discard-spatial-file';
import { assertStagedFileMayOpen } from '@/app-layer/jobs/staged-file-gate';
import { ParcelRepository } from '@/app-layer/repositories/ParcelRepository';
import { logEvent } from '@/app-layer/events/audit';
import { fileRef } from '@/lib/audit/subject-refs';
import { computePermissions } from '@/lib/tenant-context';
import { getPermissionsForRole, parsePermissionsJson } from '@/lib/permissions';
import type { RequestContext } from '@/app-layer/types';
import type { SpatialImportJobPayload } from './types';

export interface SpatialImportJobResult {
    tenantId: string;
    locationId: string;
    fileRecordId: string;
    format: string;
    parcelCount: number;
    /**
     * How the import reconciled against what was already there.
     *
     * `parcelCount` is `matched + created` — the shapes the FILE contained.
     * `flagged` is separate and is NOT part of it: those are existing parcels
     * the file did not contain, kept with their history and marked absent. A
     * caller reporting "imported N parcels" should not add them in.
     */
    matched: number;
    created: number;
    flagged: number;
    bounds: [number, number, number, number] | null;
    skipped: number;
    jobRunId: string;
}

/**
 * Build the job's RequestContext from the uploader's ACTIVE membership,
 * mirroring `resolveTenantContext` (custom-role baseRole + permission
 * derivation) so the off-thread write applies the SAME authorization as
 * the synchronous path would have.
 */
async function buildJobContext(payload: SpatialImportJobPayload): Promise<RequestContext> {
    const membership = await prisma.tenantMembership.findFirst({
        where: {
            userId: payload.initiatedByUserId,
            tenantId: payload.tenantId,
            status: 'ACTIVE',
        },
        include: { customRole: true },
    });
    if (!membership) {
        // INTERNAL invariant, not a refusal the uploader can act on — so one
        // generic code, NO params, and the ids in the server log only. The
        // message used to be `user <cuid> is not an active member of tenant
        // <cuid>`, and `failedReason` is rendered verbatim by the import
        // modal: two raw identifiers on a farmer's screen, in English, for a
        // condition they cannot fix. See the code's docblock in
        // `openapi/paths/locations.paths.ts` for what a client should show.
        logger.error('spatial-import.membership_missing', {
            component: 'spatial-import',
            tenantId: payload.tenantId,
            userId: payload.initiatedByUserId,
        });
        throw internalImportFailure();
    }
    const effectiveRole = membership.customRole?.baseRole ?? membership.role;
    const appPermissions = membership.customRole
        ? parsePermissionsJson(membership.customRole.permissionsJson, membership.customRole.baseRole)
        : getPermissionsForRole(membership.role);
    return {
        requestId: payload.requestId ?? `spatial-import-${payload.tenantId}`,
        userId: payload.initiatedByUserId,
        tenantId: payload.tenantId,
        role: effectiveRole,
        permissions: computePermissions(effectiveRole),
        appPermissions,
    };
}

async function streamToBuffer(stream: NodeJS.ReadableStream): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
    }
    return Buffer.concat(chunks);
}

/**
 * Parse, giving up after `SPATIAL_PARSE_TIMEOUT_MS`.
 *
 * The timer below is NOT what bounds a hostile file. JavaScript is
 * single-threaded, so it cannot fire while a parser is computing. Each format
 * has its own bound instead: KML is read in a child process that is killed at
 * the deadline (`parseKml`), GeoJSON is one `JSON.parse` under the byte cap,
 * and a shapefile's inflate is counted (`assertShapefileUnpacksWithinCap`).
 * The timer covers what is left, a shapefile read that stops making progress.
 *
 * KML is not raced here: its deadline starts when its turn comes, and a file
 * waiting behind two others would otherwise be refused for their slowness.
 */
async function parseWithBudget(args: {
    filename: string;
    buffer: Buffer;
    mimeType?: string;
}): Promise<ParseResult> {
    if (detectFormat(args.filename, args.mimeType) === 'kml') return parseSpatialFile(args);

    let timer: ReturnType<typeof setTimeout> | undefined;
    const budget = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(parseTimeoutError()), SPATIAL_PARSE_TIMEOUT_MS);
    });
    try {
        return await Promise.race([parseSpatialFile(args), budget]);
    } finally {
        if (timer) clearTimeout(timer);
    }
}

/**
 * The one failure a farmer cannot act on.
 *
 * Three conditions in this job are broken invariants rather than refusals:
 * the uploader's membership vanished, their write permission vanished, or
 * the target location vanished — all between the POST that staged the file
 * and the worker that picked it up. Each used to throw an English sentence
 * with two raw cuids in it, and `failedReason` is rendered verbatim by the
 * import modal.
 *
 * One code for all three, deliberately: a client's only sensible response
 * is the same in every case, and three codes would invite three unhelpful
 * sentences. The distinguishing detail goes to the logger at the throw
 * site, where it is actually useful.
 */
function internalImportFailure(): CodedFailureError {
    return new CodedFailureError(
        'The import could not be completed. Please try the upload again.',
        'SPATIAL_IMPORT_INTERNAL',
    );
}

/**
 * Job entry point — parse + validate + persist a staged spatial upload.
 */
export async function runLocationSpatialImport(
    payload: SpatialImportJobPayload,
): Promise<SpatialImportJobResult> {
    const jobRunId = crypto.randomUUID();
    return runJob('spatial-import', async () => {
        const ctx = await buildJobContext(payload);
        // Whose work this is: the decode slots allow one per person, and the
        // worker runs several imports side by side.
        mergeRequestContext({ userId: ctx.userId });
        if (!ctx.permissions.canWrite) {
            // Also internal: the POST route already gated on canWrite, so
            // reaching here means the membership changed between enqueue and
            // run. Nothing for the uploader to do but retry.
            logger.error('spatial-import.write_permission_lost', {
                component: 'spatial-import',
                tenantId: payload.tenantId,
                userId: payload.initiatedByUserId,
            });
            throw internalImportFailure();
        }

        // 1 — ask the row's scan verdict again, then stream the staged bytes
        //     back from storage. Refused with a code the poll carries.
        await assertStagedFileMayOpen(payload, { component: 'spatial-import', missing: internalImportFailure });
        const storage = getStorageProvider();
        const buffer = await streamToBuffer(storage.readStream(payload.stagingPathKey));

        // 2 — parse OFF the request thread, time-bounded. A file the parser
        //     cannot read refuses with a CODED `SpatialLimitError`
        //     (`SPATIAL_FILE_UNREADABLE`, `SPATIAL_KMZ_NO_KML`,
        //     `SPATIAL_NO_POLYGONS`, `SPATIAL_COORDINATES_OUT_OF_RANGE`), so it
        //     reaches the poll's `failedCode` like every refusal below (#3309).
        const parsed = await parseWithBudget({
            filename: payload.filename,
            buffer,
            mimeType: payload.mimeType,
        });

        // 3 — complexity caps (pure, pre-persist): parcel count, per-parcel
        //     vertices, total vertices. Throws SpatialLimitError(422).
        assertParcelComplexity(parsed.parcels);

        // 4 — validate topology + persist atomically inside the tenant ctx.
        const { parcelCount, parcelIds, bounds, merged, replacedFileId } = await runInTenantContext(ctx, async (db) => {
            const location = await db.location.findFirst({
                where: { id: payload.locationId, tenantId: ctx.tenantId, deletedAt: null },
                select: { id: true, name: true },
            });
            if (!location) {
                // Internal for the same reason: the location existed when the
                // upload was staged. Deleted mid-flight, or a tenant mismatch
                // that the stage step should have caught.
                logger.error('spatial-import.location_missing', {
                    component: 'spatial-import',
                    tenantId: ctx.tenantId,
                    locationId: payload.locationId,
                });
                throw internalImportFailure();
            }

            // 4a — topology check (ST_IsValid) over every parcel in ONE
            //      query. Reject the WHOLE import if any is invalid: a
            //      self-intersecting polygon would persist with a
            //      meaningless areaHa. A statement-level throw (PostGIS
            //      refused to even parse the GeoJSON) is also fail-closed.
            let invalidNames: string[];
            try {
                invalidNames = await ParcelRepository.findInvalidGeometryNames(db, parsed.parcels);
            } catch (err) {
                logger.warn('spatial-import.geometry_parse_rejected', {
                    component: 'spatial-import',
                    tenantId: ctx.tenantId,
                    locationId: payload.locationId,
                    error: err instanceof Error ? err.message : String(err),
                });
                throw new SpatialLimitError(
                    'Import contains malformed geometry that PostGIS refused to parse.',
                    'SPATIAL_GEOMETRY_UNPARSEABLE',
                    422,
                );
            }
            if (invalidNames.length > 0) {
                const preview = invalidNames.slice(0, 5).join(', ');
                throw new SpatialLimitError(
                    `Import contains ${invalidNames.length} invalid (self-intersecting) parcel(s): ` +
                        `${preview}${invalidNames.length > 5 ? '…' : ''}. Fix the geometry and re-upload.`,
                    'SPATIAL_GEOMETRY_INVALID',
                    422,
                    // The COUNT travels; the names stay in the English message.
                    // Parcel names come from inside the uploaded file and can
                    // name a person, and `params` is the one field that must
                    // stay clear of that.
                    { count: invalidNames.length },
                );
            }

            // 4a′ — Part A: resolve the source SRID for a prj-less projected
            //       import. A resolved `.prj` already set `parsed.srid`; when
            //       the parser could only tell it's Bulgarian projected metres
            //       (`sourceCrs: 'projected-candidate'`), PROBE 7801 vs 32635 by
            //       which candidate's TRANSFORMED bounds land inside Bulgaria.
            //       Topology was already checked on the RAW geometries above
            //       (SRID-independent), so a probe failure here is purely a
            //       "which projection" question — reject with an actionable msg.
            let sourceSrid = parsed.srid;
            if (parsed.sourceCrs === 'projected-candidate' && sourceSrid === undefined) {
                sourceSrid = (await ParcelRepository.probeSourceSrid(db, parsed.parcels)) ?? undefined;
                if (sourceSrid === undefined) {
                    throw new SpatialLimitError(
                        'The upload is in projected metres but its source CRS could not be resolved: ' +
                            'neither КС2005 (EPSG:7801) nor UTM 35N (EPSG:32635) reprojects it inside ' +
                            'Bulgaria. Re-export the layer as WGS84 / EPSG:4326 (or include a .prj) and re-upload.',
                        'SPATIAL_SOURCE_CRS_UNRESOLVED',
                        422,
                        // No params: the two candidate EPSG codes are
                        // constants, so a client's own sentence can name them
                        // without the server restating them per failure.
                    );
                }
            }

            // 4b — RECONCILE the parsed parcels against the location's existing
            // ones + stamp file/format/bounds.
            //
            // A shape that overlaps an existing parcel by at least the match
            // threshold IS that parcel: it keeps its row and its id, so every
            // crop season, weed observation and completed operation line
            // follows it without a migration. A shape that matches nothing is
            // inserted. An existing parcel the file does not contain is KEPT
            // AND FLAGGED.
            //
            // Nothing is deleted, which is what makes a re-import safe to run
            // twice — and what it did NOT used to be: this was purely additive,
            // so re-importing a file gave the location a second copy of every
            // field, the original holding all the history and the duplicate
            // holding none.
            const hadBefore = payload.askAboutMissing ? await ParcelRepository.idsNotMissing(db, ctx, payload.locationId) : [];
            const merged = await ParcelRepository.mergeParcelsForLocation(
                db,
                ctx,
                payload.locationId,
                parsed.parcels,
                payload.cropType,
                // Bulgarian cadastre imports (7801 / 32635) reproject to 4326
                // via PostGIS on write; undefined ⇒ geometry is already WGS84.
                sourceSrid,
            );
            const parcelIds = [...merged.matchedIds, ...merged.createdIds];
            const count = parcelIds.length;
            // Asked AFTER the merge, because which field is which is what the
            // merge works out; thrown inside its transaction, so none of it
            // stays. The person answers and sends the file again.
            const kept = new Set(merged.matchedIds);
            const missing = hadBefore.filter((id) => !kept.has(id)).length;
            if (missing > 0) {
                throw new SpatialLimitError(
                    `The file leaves out ${missing} of the ${hadBefore.length} fields of this block.`,
                    'SPATIAL_IMPORT_LEAVES_OUT',
                    409,
                    { count: missing, total: hadBefore.length },
                );
            }
            // Additive import keeps existing parcels, so the location bounds must
            // be the extent of ALL parcels — NOT just the freshly-imported set
            // (`parsed.bounds`). Recompute from the DB; otherwise the satellite /
            // vegetation-index overlay (which clips to the location's boundsJson)
            // renders on only the last-imported parcels.
            const fullBounds = await ParcelRepository.boundsForLocation(db, ctx, payload.locationId);
            // Locked, so of two imports running side by side the later one
            // sees, and cleans up after, the file the earlier one just set.
            const [before] = await db.$queryRaw<Array<{ spatialFileId: string | null }>>`
                SELECT "spatialFileId" FROM "Location"
                WHERE "id" = ${payload.locationId} AND "tenantId" = ${ctx.tenantId}
                FOR UPDATE
            `;
            await db.location.update({
                where: { id: payload.locationId },
                data: {
                    spatialFileId: payload.stagingFileRecordId,
                    spatialFormat: parsed.format,
                    boundsJson: fullBounds
                        ? (fullBounds as unknown as Prisma.InputJsonValue)
                        : Prisma.JsonNull,
                },
            });

            await logEvent(db, ctx, {
                action: 'LOCATION_SPATIAL_IMPORTED',
                entityType: 'Location',
                entityId: payload.locationId,
                details:
                    `Imported ${count} parcels from ${fileRef(payload.stagingFileRecordId)} ` +
                    `(${merged.matchedIds.length} matched existing, ` +
                    `${merged.createdIds.length} new, ` +
                    `${merged.flaggedCount} kept but absent from the file)`,
                detailsJson: {
                    category: 'entity_lifecycle',
                    entityName: 'Location',
                    operation: 'updated',
                    after: {
                        spatialFormat: parsed.format,
                        parcelCount: count,
                        // Counts only — the audit trail carries no parcel names
                        // or geometry.
                        matched: merged.matchedIds.length,
                        created: merged.createdIds.length,
                        flagged: merged.flaggedCount,
                    },
                    summary:
                        `Imported ${count} parcels from a file; ` +
                        `${merged.flaggedCount} existing parcel(s) were not in the file and were kept`,
                },
            });

            return {
                parcelCount: count, parcelIds, bounds: fullBounds, merged,
                replacedFileId: before?.spatialFileId ?? null,
            };
        });

        if (replacedFileId && replacedFileId !== payload.stagingFileRecordId) {
            await discardUnusedSpatialFile(ctx.tenantId, replacedFileId);
        }

        // Trigger the async soil fetch for the freshly-imported parcels
        // (best-effort, rate-limited queue; never blocks the import result).
        const { enqueueParcelSoilFetch } = await import('@/app-layer/usecases/soil');
        await enqueueParcelSoilFetch(ctx, parcelIds);

        logger.info('spatial-import.completed', {
            component: 'spatial-import',
            tenantId: ctx.tenantId,
            locationId: payload.locationId,
            jobRunId,
            format: parsed.format,
            parcelCount,
        });

        return {
            tenantId: ctx.tenantId,
            locationId: payload.locationId,
            fileRecordId: payload.stagingFileRecordId,
            format: parsed.format,
            parcelCount,
            matched: merged.matchedIds.length,
            created: merged.createdIds.length,
            flagged: merged.flaggedCount,
            bounds,
            skipped: parsed.skipped,
            jobRunId,
        };
    }, { tenantId: payload.tenantId }).catch(async (err: unknown) => {
        // Safe after a late error too: a file the location already names stays.
        await discardUnusedSpatialFile(payload.tenantId, payload.stagingFileRecordId);
        throw err;
    });
}
