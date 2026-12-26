import { Prisma, type PlantingStatus, type CropPlanStatus } from '@prisma/client';
import { RequestContext } from '../types';
import { runInTenantContext, type PrismaTx } from '@/lib/db-context';
import { createOnceInTenantContext } from '@/lib/db/create-once';
import { assertCanRead, assertCanWrite, assertCanAdmin } from '../policies/common';
import { logEvent } from '../events/audit';
import { createTasksLinkedOnTx, type LinkedTaskInput } from './task';
import { assertCanWriteTasks } from '../policies/task.policies';
import { codedBadRequest, codedNotFound } from '@/lib/errors/types';
import { sanitizePlainText } from '@/lib/security/sanitize';
import { cachedListRead, bumpEntityCacheVersion } from '@/lib/cache/list-cache';
import {
    generateSuccessions,
    mergeTiming,
    mergeSpacing,
    type CropTiming,
    type CropSpacing,
    type SuccessionConfig,
    type AllocationConfig,
    type ComputedPlanting,
    type PlantingMethod,
} from '@/lib/planning/succession';
import { traceAgUsecase } from '@/lib/observability';
import { trace } from '@opentelemetry/api';

/**
 * Crop-planning usecases — the INTEGRATION layer over the pure
 * succession engine (`src/lib/planning/succession.ts`).
 *
 * Shape mirrors every other usecase in the codebase:
 *   - authorize via assertCanRead/Write BEFORE data access,
 *   - sanitize user free text at the boundary (name / notes →
 *     sanitizePlainText),
 *   - emit a hash-chained audit event on EVERY mutation
 *     (entity_lifecycle detailsJson),
 *   - all DB access through runInTenantContext (RLS-bound transaction)
 *     — every read is tenant-scoped and bounded with `take:`.
 *
 * The succession MATH is not here. `generatePlantings` maps the
 * CropPlan + CropVariety rows onto the engine's plain inputs, runs
 * `generateSuccessions`, persists the `ComputedPlanting[]` as Planting
 * rows, and fans out auto-generated field Tasks (sow / transplant /
 * harvest) linked back to each Planting.
 */

// ─── List bound ──────────────────────────────────────────────────────
//
// A single cap for the catalog + plan list reads. Kept well below the
// repository backfill cap; pages that need true pagination can add a
// cursor path later. Bounded so the query-shape guardrail (D2) is
// satisfied without `// guardrail-allow`.
const LIST_TAKE = 500;

// ─── Decimal helpers (Prisma Decimal ↔ engine number) ────────────────
//
// CropVariety carries spacing/seed parameters as Prisma Decimal; the
// engine speaks plain `number`. Convert on the way in. Decimal | null
// | undefined → number | null.
function dec(v: Prisma.Decimal | null | undefined): number | null {
    if (v == null) return null;
    return typeof v === 'number' ? v : Number(v.toString());
}

// ═════════════════════════════════════════════════════════════════════
//  Season
// ═════════════════════════════════════════════════════════════════════

export interface CreateSeasonInput {
    name: string;
    year?: number | null;
    startDate: string;
    endDate: string;
    status?: 'PLANNING' | 'ACTIVE' | 'CLOSED';
    notes?: string | null;
}

export interface UpdateSeasonInput {
    name?: string;
    year?: number | null;
    startDate?: string;
    endDate?: string;
    status?: 'PLANNING' | 'ACTIVE' | 'CLOSED';
    notes?: string | null;
}

export async function listSeasons(ctx: RequestContext, opts: { take?: number } = {}) {
    assertCanRead(ctx);
    return runInTenantContext(ctx, (db) =>
        db.season.findMany({
            where: { tenantId: ctx.tenantId, deletedAt: null },
            orderBy: [{ startDate: 'desc' }],
            take: opts.take ?? LIST_TAKE,
        }),
    );
}

export async function createSeason(ctx: RequestContext, input: CreateSeasonInput, idempotencyKey?: string | null) {
    assertCanWrite(ctx);
    const name = sanitizePlainText(input.name);
    if (!name) throw codedBadRequest('SEASON_NAME_REQUIRED', 'A season name is required.');
    const notes = input.notes != null ? sanitizePlainText(input.notes) : null;

    const start = new Date(input.startDate);
    const end = new Date(input.endDate);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
        // `params.field` names WHICH date failed, because this one check covers
        // two inputs and "a date is invalid" leaves the client guessing which
        // of the two to fix. Both are reported when both are bad.
        const bad = [
            ...(Number.isNaN(start.getTime()) ? ['startDate'] : []),
            ...(Number.isNaN(end.getTime()) ? ['endDate'] : []),
        ];
        throw codedBadRequest('SEASON_INVALID_DATE', 'Season start and end must be valid dates.', {
            field: bad.join(','),
        });
    }
    // A DIFFERENT refusal from the one above, not a variant of it: both dates
    // parsed, and the window they describe runs backwards. A client that
    // conflated them would re-prompt for a malformed date the operator typed
    // correctly.
    if (end < start) {
        throw codedBadRequest(
            'SEASON_WINDOW_INVERTED',
            'The season end date must be on or after the start date.',
        );
    }

    return createOnceInTenantContext(ctx, {
        key: idempotencyKey,
        kind: 'season',
        body: { ...input },
        read: (db, id) => db.season.findFirst({ where: { id, tenantId: ctx.tenantId, deletedAt: null } }),
        recordId: (row) => row.id,
    }, async (db) => {
        const season = await db.season.create({
            data: {
                tenantId: ctx.tenantId,
                name,
                year: input.year ?? null,
                startDate: start,
                endDate: end,
                status: input.status ?? 'PLANNING',
                notes,
            },
        });
        await logEvent(db, ctx, {
            action: 'CREATE',
            entityType: 'Season',
            entityId: season.id,
            details: `Created season: ${season.name}`,
            detailsJson: {
                category: 'entity_lifecycle',
                entityName: 'Season',
                operation: 'created',
                after: { name: season.name, status: season.status },
                summary: `Created season: ${season.name}`,
            },
        });
        return season;
    });
}

export async function updateSeason(ctx: RequestContext, id: string, input: UpdateSeasonInput) {
    assertCanWrite(ctx);
    const data: Prisma.SeasonUncheckedUpdateInput = {};
    if (input.name !== undefined) {
        const name = sanitizePlainText(input.name);
        if (!name) throw codedBadRequest('SEASON_NAME_REQUIRED', 'A season name is required.');
        data.name = name;
    }
    if (input.year !== undefined) data.year = input.year;

    // PARSEABILITY here, WINDOW below inside the transaction (#1826).
    //
    // The split is forced rather than chosen. Whether a supplied string is a
    // date needs only the request, so it is refused before a connection is
    // taken. Whether the WINDOW runs backwards needs the STORED value for
    // whichever endpoint the caller did not supply — a PATCH of `endDate`
    // alone is the common case and is exactly the one that cannot be judged
    // from the request. That is why `createSeason`'s version does not
    // transfer unchanged.
    //
    // Same `params.field` shape as create: one check covers two inputs, and
    // "a date is invalid" leaves the client guessing which to fix.
    const nextStart = input.startDate !== undefined ? new Date(input.startDate) : undefined;
    const nextEnd = input.endDate !== undefined ? new Date(input.endDate) : undefined;
    const unparseable = [
        ...(nextStart !== undefined && Number.isNaN(nextStart.getTime()) ? ['startDate'] : []),
        ...(nextEnd !== undefined && Number.isNaN(nextEnd.getTime()) ? ['endDate'] : []),
    ];
    if (unparseable.length > 0) {
        throw codedBadRequest('SEASON_INVALID_DATE', 'Season start and end must be valid dates.', {
            field: unparseable.join(','),
        });
    }
    if (nextStart !== undefined) data.startDate = nextStart;
    if (nextEnd !== undefined) data.endDate = nextEnd;
    if (input.status !== undefined) data.status = input.status;
    if (input.notes !== undefined) data.notes = input.notes != null ? sanitizePlainText(input.notes) : null;

    return runInTenantContext(ctx, async (db) => {
        const existing = await db.season.findFirst({
            where: { id, tenantId: ctx.tenantId, deletedAt: null },
            // `startDate` / `endDate` are selected for the window check
            // below, not for the response — the update's own return value is
            // what the caller gets.
            select: { id: true, startDate: true, endDate: true },
        });
        if (!existing) throw codedNotFound('SEASON_NOT_FOUND', 'That season was not found.');

        // The EFFECTIVE window after this update: supplied where supplied,
        // stored otherwise (#1826). Comparing only what the request carried
        // would miss the case with reach — a PATCH of `endDate` alone to
        // before the stored `startDate`, which needs no malformed input at
        // all and leaves the season spanning negative time. Anything that
        // reasons over the window (reports, the diary, GDD) is then
        // reasoning about a season that ends before it starts.
        //
        // `<` and not `<=`, matching create: a single-day season is a legal
        // thing to record.
        //
        // Refused on WRITE only. Rows already inverted are left alone and
        // stay readable — a migration that rewrote somebody's recorded dates
        // to satisfy a new check would be a worse act than the gap.
        //
        // And the check is SKIPPED when this request supplies neither date,
        // which is not an optimisation. Without the gate, `?? existing`
        // compares the two STORED values, so every edit to an
        // already-inverted row is refused — including a rename. That would
        // leave an operator unable to correct the NAME of a season without
        // first fixing dates they may not know are wrong, which is a worse
        // outcome than the gap being fixed. Found by a test that asserted
        // the rename still works while the code refused it.
        //
        // A request that supplies a date and leaves the window still
        // inverted IS refused, even if it is an improvement: the result is
        // what is judged, not the direction of travel.
        if (nextStart !== undefined || nextEnd !== undefined) {
            const effStart = nextStart ?? existing.startDate;
            const effEnd = nextEnd ?? existing.endDate;
            if (effEnd < effStart) {
                throw codedBadRequest(
                    'SEASON_WINDOW_INVERTED',
                    'A season cannot end before it starts.',
                );
            }
        }

        const season = await db.season.update({ where: { id }, data });
        await logEvent(db, ctx, {
            action: 'UPDATE',
            entityType: 'Season',
            entityId: id,
            details: 'Season updated',
            detailsJson: {
                category: 'entity_lifecycle',
                entityName: 'Season',
                operation: 'updated',
                changedFields: Object.keys(input).filter(
                    (k) => (input as Record<string, unknown>)[k] !== undefined,
                ),
                after: { name: season.name, status: season.status },
                summary: 'Season updated',
            },
        });
        return season;
    });
}

// ═════════════════════════════════════════════════════════════════════
//  CropType + CropVariety (catalog)
// ═════════════════════════════════════════════════════════════════════

export async function listCropTypes(ctx: RequestContext, opts: { take?: number } = {}) {
    assertCanRead(ctx);
    // Crop types are a slow-changing catalog — cache for a day. Writes
    // (`createCropType`) bump the per-tenant version to invalidate.
    return cachedListRead({
        ctx,
        entity: 'crop-type',
        operation: 'list',
        params: { take: opts.take ?? null },
        ttlSeconds: 86400,
        loader: () =>
            runInTenantContext(ctx, (db) =>
                db.cropType.findMany({
                    where: { tenantId: ctx.tenantId, deletedAt: null },
                    orderBy: [{ name: 'asc' }],
                    include: { _count: { select: { varieties: true } } },
                    take: opts.take ?? LIST_TAKE,
                }),
            ),
    });
}

export interface CreateCropTypeInput {
    name: string;
    key?: string | null;
    family?: string | null;
    category?: string | null;
    notes?: string | null;
}

export async function createCropType(ctx: RequestContext, input: CreateCropTypeInput, idempotencyKey?: string | null) {
    assertCanWrite(ctx);
    const name = sanitizePlainText(input.name);
    if (!name) throw codedBadRequest('CROP_TYPE_NAME_REQUIRED', 'A crop name is required.');

    const created = await createOnceInTenantContext(ctx, {
        key: idempotencyKey,
        kind: 'crop-type',
        body: { ...input },
        read: (db, id) => db.cropType.findFirst({ where: { id, tenantId: ctx.tenantId, deletedAt: null } }),
        recordId: (row) => row.id,
    }, async (db) => {
        const cropType = await db.cropType.create({
            data: {
                tenantId: ctx.tenantId,
                name,
                key: input.key ?? null,
                family: input.family != null ? sanitizePlainText(input.family) : null,
                category: input.category != null ? sanitizePlainText(input.category) : null,
                notes: input.notes != null ? sanitizePlainText(input.notes) : null,
            },
        });
        await logEvent(db, ctx, {
            action: 'CREATE',
            entityType: 'CropType',
            entityId: cropType.id,
            details: `Created crop type: ${cropType.name}`,
            detailsJson: {
                category: 'entity_lifecycle',
                entityName: 'CropType',
                operation: 'created',
                after: { name: cropType.name },
                summary: `Created crop type: ${cropType.name}`,
            },
        });
        return cropType;
    });
    await bumpEntityCacheVersion(ctx, 'crop-type');
    return created;
}

export async function listCropVarieties(
    ctx: RequestContext,
    filters: { cropTypeId?: string } = {},
    opts: { take?: number } = {},
) {
    assertCanRead(ctx);
    // Crop varieties are a slow-changing catalog — cache for a day.
    // Writes (`createCropVariety`) bump the per-tenant version.
    return cachedListRead({
        ctx,
        entity: 'crop-variety',
        operation: 'list',
        params: { cropTypeId: filters.cropTypeId ?? null, take: opts.take ?? null },
        ttlSeconds: 86400,
        loader: () =>
            runInTenantContext(ctx, (db) =>
                db.cropVariety.findMany({
                    where: {
                        tenantId: ctx.tenantId,
                        deletedAt: null,
                        ...(filters.cropTypeId ? { cropTypeId: filters.cropTypeId } : {}),
                    },
                    orderBy: [{ name: 'asc' }],
                    include: { cropType: { select: { id: true, name: true } } },
                    take: opts.take ?? LIST_TAKE,
                }),
            ),
    });
}

export interface CreateCropVarietyInput {
    cropTypeId: string;
    name: string;
    key?: string | null;
    defaultMethod?: PlantingMethod | null;
    daysToGermination?: number | null;
    daysToTransplant?: number | null;
    daysToMaturity?: number | null;
    harvestWindowDays?: number | null;
    inRowSpacingCm?: number | null;
    betweenRowSpacingCm?: number | null;
    seedsPerGram?: number | null;
    germinationRate?: number | null;
    seedsPerCell?: number | null;
    /** Curated soil preferences (soil-suitability engine). Passed through
     *  as JSON; the parser tolerates a loose shape. */
    soilDefaultsJson?: Prisma.InputJsonValue | null;
    /** GDD base temperature (°C) + accumulated-GDD-to-maturity target. */
    gddBaseC?: number | null;
    gddToMaturity?: number | null;
    sourceUrn?: string | null;
    notes?: string | null;
}

export async function createCropVariety(ctx: RequestContext, input: CreateCropVarietyInput, idempotencyKey?: string | null) {
    assertCanWrite(ctx);
    const name = sanitizePlainText(input.name);
    if (!name) throw codedBadRequest('VARIETY_NAME_REQUIRED', 'A variety name is required.');

    const created = await createOnceInTenantContext(ctx, {
        key: idempotencyKey,
        kind: 'crop-variety',
        body: { ...input },
        read: (db, id) => db.cropVariety.findFirst({ where: { id, tenantId: ctx.tenantId, deletedAt: null } }),
        recordId: (row) => row.id,
    }, async (db) => {
        // Tenant-scope the parent crop type via the RLS-bound session.
        const cropType = await db.cropType.findFirst({
            where: { id: input.cropTypeId, tenantId: ctx.tenantId, deletedAt: null },
            select: { id: true },
        });
        if (!cropType) throw codedBadRequest('INVALID_CROP_TYPE', 'Crop type not found or belongs to a different tenant');

        const variety = await db.cropVariety.create({
            data: {
                tenantId: ctx.tenantId,
                cropTypeId: input.cropTypeId,
                name,
                key: input.key ?? null,
                defaultMethod: input.defaultMethod ?? null,
                daysToGermination: input.daysToGermination ?? null,
                daysToTransplant: input.daysToTransplant ?? null,
                daysToMaturity: input.daysToMaturity ?? null,
                harvestWindowDays: input.harvestWindowDays ?? null,
                inRowSpacingCm: input.inRowSpacingCm ?? null,
                betweenRowSpacingCm: input.betweenRowSpacingCm ?? null,
                seedsPerGram: input.seedsPerGram ?? null,
                germinationRate: input.germinationRate ?? null,
                seedsPerCell: input.seedsPerCell ?? null,
                // Optional JSON — spread only when present so a null never
                // trips Prisma's DbNull/JsonNull ambiguity.
                ...(input.soilDefaultsJson != null ? { soilDefaultsJson: input.soilDefaultsJson } : {}),
                gddBaseC: input.gddBaseC ?? null,
                gddToMaturity: input.gddToMaturity ?? null,
                sourceUrn: input.sourceUrn ?? null,
                notes: input.notes != null ? sanitizePlainText(input.notes) : null,
            },
        });
        await logEvent(db, ctx, {
            action: 'CREATE',
            entityType: 'CropVariety',
            entityId: variety.id,
            details: `Created crop variety: ${variety.name}`,
            detailsJson: {
                category: 'entity_lifecycle',
                entityName: 'CropVariety',
                operation: 'created',
                after: { name: variety.name, cropTypeId: variety.cropTypeId },
                summary: `Created crop variety: ${variety.name}`,
            },
        });
        return variety;
    });
    await bumpEntityCacheVersion(ctx, 'crop-variety');
    return created;
}

// ═════════════════════════════════════════════════════════════════════
//  CropPlan
// ═════════════════════════════════════════════════════════════════════

const CROP_PLAN_INCLUDE = {
    season: { select: { id: true, name: true, status: true } },
    cropType: { select: { id: true, name: true } },
    variety: { select: { id: true, name: true, defaultMethod: true } },
    location: { select: { id: true, name: true } },
    parcel: { select: { id: true, name: true } },
    _count: { select: { plantings: true } },
} satisfies Prisma.CropPlanInclude;

export interface CreateCropPlanInput {
    seasonId: string;
    cropTypeId: string;
    cropVarietyId?: string | null;
    locationId?: string | null;
    parcelId?: string | null;
    name: string;
    method?: PlantingMethod;
    firstSowDate: string;
    successions?: number;
    intervalDays?: number;
    plantsPerSuccession?: number | null;
    bedLengthM?: number | null;
    rowsPerBed?: number | null;
    targetAreaM2?: number | null;
    status?: 'DRAFT' | 'ACTIVE' | 'COMPLETED' | 'CANCELLED';
    notes?: string | null;
}

export interface UpdateCropPlanInput {
    name?: string;
    cropVarietyId?: string | null;
    locationId?: string | null;
    parcelId?: string | null;
    method?: PlantingMethod;
    firstSowDate?: string;
    successions?: number;
    intervalDays?: number;
    plantsPerSuccession?: number | null;
    bedLengthM?: number | null;
    rowsPerBed?: number | null;
    targetAreaM2?: number | null;
    status?: 'DRAFT' | 'ACTIVE' | 'COMPLETED' | 'CANCELLED';
    notes?: string | null;
}

/**
 * List filters. `status` is MULTI-select in the UI (`filter-defs.ts` sets
 * `multiple: true`), so it arrives as an array and queries with
 * `{ in: [...] }`. The route validates every member against the Prisma
 * enum before calling in — this field is typed to the enum precisely so
 * an unvalidated string can no longer reach Prisma (which is what turned
 * a two-status filter into a 500 the list page rendered as "no crop
 * plans"). `seasonId` / `cropTypeId` are single-select ids, so a plain
 * equality is correct for them.
 */
export interface CropPlanListFilters {
    seasonId?: string;
    cropTypeId?: string;
    status?: CropPlanStatus[];
}

export async function listCropPlans(
    ctx: RequestContext,
    filters: CropPlanListFilters = {},
    opts: { take?: number } = {},
) {
    assertCanRead(ctx);
    return runInTenantContext(ctx, (db) =>
        db.cropPlan.findMany({
            where: {
                tenantId: ctx.tenantId,
                deletedAt: null,
                ...(filters.seasonId ? { seasonId: filters.seasonId } : {}),
                ...(filters.cropTypeId ? { cropTypeId: filters.cropTypeId } : {}),
                // Guarded on `.length` so a CLEARED facet omits the filter
                // rather than emitting `{ in: [] }`, which matches nothing.
                ...(filters.status?.length ? { status: { in: filters.status } } : {}),
            },
            orderBy: [{ createdAt: 'desc' }],
            include: CROP_PLAN_INCLUDE,
            take: opts.take ?? LIST_TAKE,
        }),
    );
}

export async function getCropPlan(ctx: RequestContext, id: string) {
    assertCanRead(ctx);
    return runInTenantContext(ctx, async (db) => {
        const plan = await db.cropPlan.findFirst({
            where: { id, tenantId: ctx.tenantId, deletedAt: null },
            include: CROP_PLAN_INCLUDE,
        });
        if (!plan) throw codedNotFound('CROP_PLAN_NOT_FOUND', 'That crop plan was not found.');
        return plan;
    });
}

export async function createCropPlan(ctx: RequestContext, input: CreateCropPlanInput, idempotencyKey?: string | null) {
    assertCanWrite(ctx);
    const name = sanitizePlainText(input.name);
    if (!name) throw codedBadRequest('CROP_PLAN_NAME_REQUIRED', 'A crop plan name is required.');
    const firstSow = new Date(input.firstSowDate);
    if (Number.isNaN(firstSow.getTime())) {
        throw codedBadRequest('CROP_PLAN_INVALID_DATE', 'The first sow date must be a valid date.', {
            field: 'firstSowDate',
        });
    }
    const notes = input.notes != null ? sanitizePlainText(input.notes) : null;

    return createOnceInTenantContext(ctx, {
        key: idempotencyKey,
        kind: 'crop-plan',
        body: { ...input },
        read: (db, id) => db.cropPlan.findFirst({ where: { id, tenantId: ctx.tenantId, deletedAt: null }, include: CROP_PLAN_INCLUDE }),
        recordId: (row) => row.id,
    }, async (db) => {
        // Validate the season + crop type (+ optional variety/location)
        // belong to the tenant before writing the plan.
        const season = await db.season.findFirst({
            where: { id: input.seasonId, tenantId: ctx.tenantId, deletedAt: null },
            select: { id: true },
        });
        if (!season) throw codedBadRequest('INVALID_SEASON', 'Season not found or belongs to a different tenant');
        const cropType = await db.cropType.findFirst({
            where: { id: input.cropTypeId, tenantId: ctx.tenantId, deletedAt: null },
            select: { id: true },
        });
        if (!cropType) throw codedBadRequest('INVALID_CROP_TYPE', 'Crop type not found or belongs to a different tenant');
        if (input.cropVarietyId) {
            const variety = await db.cropVariety.findFirst({
                where: { id: input.cropVarietyId, tenantId: ctx.tenantId, deletedAt: null },
                select: { id: true },
            });
            if (!variety) throw codedBadRequest('INVALID_VARIETY', 'Variety not found or belongs to a different tenant');
        }
        // A plan may target a specific parcel. Validate it belongs to the
        // tenant and — when a location is also given — that it sits within
        // that location (a parcel can only belong to one location).
        if (input.parcelId) {
            const parcel = await db.parcel.findFirst({
                where: { id: input.parcelId, tenantId: ctx.tenantId, deletedAt: null },
                select: { id: true, locationId: true },
            });
            if (!parcel) throw codedBadRequest('INVALID_PARCEL', 'Parcel not found or belongs to a different tenant');
            if (input.locationId && parcel.locationId !== input.locationId) {
                throw codedBadRequest('PARCEL_LOCATION_MISMATCH', 'Parcel does not belong to the selected location');
            }
        }

        const plan = await db.cropPlan.create({
            data: {
                tenantId: ctx.tenantId,
                seasonId: input.seasonId,
                cropTypeId: input.cropTypeId,
                cropVarietyId: input.cropVarietyId ?? null,
                locationId: input.locationId ?? null,
                parcelId: input.parcelId ?? null,
                name,
                method: input.method ?? 'DIRECT_SOW',
                firstSowDate: firstSow,
                successions: input.successions ?? 1,
                intervalDays: input.intervalDays ?? 0,
                plantsPerSuccession: input.plantsPerSuccession ?? null,
                bedLengthM: input.bedLengthM ?? null,
                rowsPerBed: input.rowsPerBed ?? null,
                targetAreaM2: input.targetAreaM2 ?? null,
                status: input.status ?? 'DRAFT',
                notes,
            },
            include: CROP_PLAN_INCLUDE,
        });
        await logEvent(db, ctx, {
            action: 'CREATE',
            entityType: 'CropPlan',
            entityId: plan.id,
            details: `Created crop plan: ${plan.name}`,
            detailsJson: {
                category: 'entity_lifecycle',
                entityName: 'CropPlan',
                operation: 'created',
                after: { name: plan.name, successions: plan.successions, status: plan.status },
                summary: `Created crop plan: ${plan.name}`,
            },
        });
        return plan;
    });
}

export async function updateCropPlan(ctx: RequestContext, id: string, input: UpdateCropPlanInput) {
    assertCanWrite(ctx);
    const data: Prisma.CropPlanUncheckedUpdateInput = {};
    if (input.name !== undefined) {
        const name = sanitizePlainText(input.name);
        if (!name) throw codedBadRequest('CROP_PLAN_NAME_REQUIRED', 'A crop plan name is required.');
        data.name = name;
    }
    if (input.cropVarietyId !== undefined) data.cropVarietyId = input.cropVarietyId;
    if (input.locationId !== undefined) data.locationId = input.locationId;
    if (input.parcelId !== undefined) data.parcelId = input.parcelId;
    if (input.method !== undefined) data.method = input.method;
    if (input.firstSowDate !== undefined) {
        const d = new Date(input.firstSowDate);
        if (Number.isNaN(d.getTime())) {
            throw codedBadRequest(
                'CROP_PLAN_INVALID_DATE',
                'The first sow date must be a valid date.',
                { field: 'firstSowDate' },
            );
        }
        data.firstSowDate = d;
    }
    if (input.successions !== undefined) data.successions = input.successions;
    if (input.intervalDays !== undefined) data.intervalDays = input.intervalDays;
    if (input.plantsPerSuccession !== undefined) data.plantsPerSuccession = input.plantsPerSuccession;
    if (input.bedLengthM !== undefined) data.bedLengthM = input.bedLengthM;
    if (input.rowsPerBed !== undefined) data.rowsPerBed = input.rowsPerBed;
    if (input.targetAreaM2 !== undefined) data.targetAreaM2 = input.targetAreaM2;
    if (input.status !== undefined) data.status = input.status;
    if (input.notes !== undefined) data.notes = input.notes != null ? sanitizePlainText(input.notes) : null;

    return runInTenantContext(ctx, async (db) => {
        const existing = await db.cropPlan.findFirst({
            where: { id, tenantId: ctx.tenantId, deletedAt: null },
            select: { id: true },
        });
        if (!existing) throw codedNotFound('CROP_PLAN_NOT_FOUND', 'That crop plan was not found.');
        if (input.cropVarietyId) {
            const variety = await db.cropVariety.findFirst({
                where: { id: input.cropVarietyId, tenantId: ctx.tenantId, deletedAt: null },
                select: { id: true },
            });
            if (!variety) throw codedBadRequest('INVALID_VARIETY', 'Variety not found or belongs to a different tenant');
        }
        if (input.parcelId) {
            const parcel = await db.parcel.findFirst({
                where: { id: input.parcelId, tenantId: ctx.tenantId, deletedAt: null },
                select: { id: true, locationId: true },
            });
            if (!parcel) throw codedBadRequest('INVALID_PARCEL', 'Parcel not found or belongs to a different tenant');
            if (input.locationId && parcel.locationId !== input.locationId) {
                throw codedBadRequest('PARCEL_LOCATION_MISMATCH', 'Parcel does not belong to the selected location');
            }
        }

        const plan = await db.cropPlan.update({ where: { id }, data, include: CROP_PLAN_INCLUDE });
        await logEvent(db, ctx, {
            action: 'UPDATE',
            entityType: 'CropPlan',
            entityId: id,
            details: 'Crop plan updated',
            detailsJson: {
                category: 'entity_lifecycle',
                entityName: 'CropPlan',
                operation: 'updated',
                changedFields: Object.keys(input).filter(
                    (k) => (input as Record<string, unknown>)[k] !== undefined,
                ),
                after: { name: plan.name, status: plan.status },
                summary: 'Crop plan updated',
            },
        });
        return plan;
    });
}

/**
 * Soft-delete a crop plan. CropPlan is NOT registered with the Prisma
 * soft-delete middleware, so — like the journal repository — we stamp
 * `deletedAt` / `deletedByUserId` explicitly rather than hard-deleting.
 * Every read (`listCropPlans` / `getCropPlan` / `getCropPlanProgress`)
 * already filters `deletedAt: null`, so a soft-deleted plan disappears
 * from the UI while its plantings + recorded actuals stay intact on the
 * row (a hard delete would cascade them away). ADMIN-gated: deleting a
 * plan is a heavier action than editing it.
 */
export async function deleteCropPlan(ctx: RequestContext, id: string) {
    assertCanAdmin(ctx);
    return runInTenantContext(ctx, async (db) => {
        const existing = await db.cropPlan.findFirst({
            where: { id, tenantId: ctx.tenantId, deletedAt: null },
            select: { id: true, name: true },
        });
        if (!existing) throw codedNotFound('CROP_PLAN_NOT_FOUND', 'That crop plan was not found.');

        await db.cropPlan.update({
            where: { id },
            data: { deletedAt: new Date(), deletedByUserId: ctx.userId ?? null },
        });
        await logEvent(db, ctx, {
            action: 'SOFT_DELETE',
            entityType: 'CropPlan',
            entityId: id,
            details: `Crop plan deleted: ${existing.name}`,
            detailsJson: {
                category: 'entity_lifecycle',
                entityName: 'CropPlan',
                operation: 'deleted',
                before: { name: existing.name },
                summary: `Crop plan deleted: ${existing.name}`,
            },
        });
        return { success: true };
    });
}

// ═════════════════════════════════════════════════════════════════════
//  generatePlantings — the core integration (engine → plantings → tasks)
// ═════════════════════════════════════════════════════════════════════

/** A row of the plan the variety defaults are read off (engine inputs). */
interface VarietyDefaults {
    defaultMethod: PlantingMethod | null;
    daysToTransplant: number | null;
    daysToMaturity: number | null;
    harvestWindowDays: number | null;
    inRowSpacingCm: Prisma.Decimal | null;
    betweenRowSpacingCm: Prisma.Decimal | null;
    seedsPerGram: Prisma.Decimal | null;
    germinationRate: Prisma.Decimal | null;
    seedsPerCell: number | null;
}

/**
 * Build the engine's merged timing + spacing from the plan's variety.
 *
 * CropType carries NO agronomic numbers in the schema, so the crop-type
 * side of the merge is always null — timing/spacing come from the
 * VARIETY. We still route through `mergeTiming(null, …)` /
 * `mergeSpacing(null, …)` so the typed, fully-defaulted shape the engine
 * expects is produced in exactly one place. The plan's `method`
 * overrides the variety's `defaultMethod`.
 */
function buildEngineInputs(
    plan: { method: PlantingMethod },
    variety: VarietyDefaults | null,
): { timing: CropTiming; spacing: CropSpacing } {
    const varietyTiming: Partial<CropTiming> | null = variety
        ? {
              method: variety.defaultMethod ?? undefined,
              daysToTransplant: variety.daysToTransplant,
              daysToMaturity: variety.daysToMaturity ?? undefined,
              harvestWindowDays: variety.harvestWindowDays,
          }
        : null;
    const varietySpacing: Partial<CropSpacing> | null = variety
        ? {
              inRowSpacingCm: dec(variety.inRowSpacingCm),
              betweenRowSpacingCm: dec(variety.betweenRowSpacingCm),
              seedsPerGram: dec(variety.seedsPerGram),
              germinationRate: dec(variety.germinationRate),
              seedsPerCell: variety.seedsPerCell,
          }
        : null;

    // CropType has no timing/spacing of its own → null crop side.
    const merged = mergeTiming(null, varietyTiming);
    // The PLAN's method is authoritative — it overrides the variety's.
    merged.method = plan.method;
    const spacing = mergeSpacing(null, varietySpacing);
    return { timing: merged, spacing };
}

/** The stage→title verb for an auto-generated field task. */
const STAGE_VERB: Record<'SOW' | 'TRANSPLANT' | 'HARVEST', string> = {
    SOW: 'Sow',
    TRANSPLANT: 'Transplant',
    HARVEST: 'Harvest',
};

// ─── Plan-vs-actual status advancement ───────────────────────────────
//
// Recording an actual (a journal LogPlanting) advances the Planting's
// lifecycle status. The stage a journal entry realises maps to the
// status it implies: a sown planting is SOWN, a transplanted one is
// TRANSPLANTED, a harvested one is HARVESTED.
const STAGE_TO_STATUS: Record<'SOW' | 'TRANSPLANT' | 'HARVEST', PlantingStatus> = {
    SOW: 'SOWN',
    TRANSPLANT: 'TRANSPLANTED',
    HARVEST: 'HARVESTED',
};

// Monotonic lifecycle rank — status only ever moves FORWARD. Recording a
// sow after a harvest must never regress HARVESTED→SOWN, so an actual
// advances the status only when its implied rank is higher than the
// current one.
const STATUS_RANK: Record<PlantingStatus, number> = {
    PLANNED: 0,
    SOWN: 1,
    TRANSPLANTED: 2,
    HARVESTING: 3,
    HARVESTED: 4,
    TERMINATED: 5,
};

/**
 * Advance the status of each linked Planting to the highest stage the
 * journal entry realises — but only ever FORWARD (see {@link STATUS_RANK}).
 *
 * Runs inside the journal-create transaction (called from
 * `journal.createLogEntry` after the LogPlanting rows are written), so
 * recording the actual and advancing the planting commit atomically. The
 * planting ids are already validated as tenant-owned by the caller; the
 * single batched read here re-confirms the current status per planting
 * (no read-in-loop — one `findMany` with `id in [...]`, then per-row
 * writes).
 */
export async function advancePlantingStatusForLinks(
    db: PrismaTx,
    ctx: RequestContext,
    links: { plantingId: string; stage: 'SOW' | 'TRANSPLANT' | 'HARVEST' }[],
): Promise<void> {
    if (!links.length) return;

    // Highest implied status per planting from this entry's stages.
    const targetByPlanting = new Map<string, PlantingStatus>();
    for (const link of links) {
        const target = STAGE_TO_STATUS[link.stage];
        const prev = targetByPlanting.get(link.plantingId);
        if (!prev || STATUS_RANK[target] > STATUS_RANK[prev]) {
            targetByPlanting.set(link.plantingId, target);
        }
    }

    const ids = [...targetByPlanting.keys()];
    const current = await db.planting.findMany({
        where: { tenantId: ctx.tenantId, id: { in: ids } },
        select: { id: true, status: true },
        take: ids.length,
    });

    for (const row of current) {
        const target = targetByPlanting.get(row.id);
        if (target && STATUS_RANK[target] > STATUS_RANK[row.status]) {
            await db.planting.update({
                where: { id: row.id },
                data: { status: target },
            });
        }
    }
}

/**
 * Regenerate the Planting rows for a crop plan from the succession
 * engine, then fan out the auto-generated field tasks.
 *
 * Idempotent + safe-to-re-run — keyed on the STABLE identity
 * `(cropPlanId, successionNumber)` (a DB unique), so a re-Generate
 * UPSERTS rather than delete-and-recreates. Planting ids are preserved,
 * which is what keeps a re-run from wiping recorded actuals (LogPlanting
 * rows FK to the planting id) or orphaning + duplicating the auto tasks
 * (TaskLink.entityId is the stable planting id, so the idempotency batch
 * still resolves them):
 *   1. (tx) Load the plan + its variety defaults (RLS-bound).
 *   2.      Build engine inputs (mergeTiming/mergeSpacing) + run
 *           `generateSuccessions` → ComputedPlanting[].
 *   3. (tx) Reconcile against the existing rows by successionNumber:
 *           CREATE the successions that don't exist yet, UPDATE the
 *           still-`PLANNED` ones in place (their dates/allocation may
 *           have shifted with the plan config), and leave SOWN+ rows
 *           untouched (a farmer who has already sown succession 1 keeps
 *           it — its id, its actuals, its status). Only `PLANNED` rows
 *           whose succession is no longer part of the plan (it shrank)
 *           are deleted.
 *   4.      AFTER the tx commits, create the missing SOW / TRANSPLANT /
 *           HARVEST tasks, `TASK_BATCH_PLANTINGS` plantings at a time. Each
 *           batch is ONE transaction that takes the plan's lock, reads which
 *           stage tasks exist and creates the rest, so a re-run — or two
 *           runs at once — creates no task twice.
 *
 * Both steps hold `pg_advisory_xact_lock` on the plan. Plantings have a unique
 * index to fall back on; tasks have nothing of the kind, so for them the lock
 * is the whole guarantee.
 */
export async function generatePlantings(ctx: RequestContext, cropPlanId: string) {
    return traceAgUsecase('crop-planning.generatePlantings', ctx, () =>
        generatePlantingsImpl(ctx, cropPlanId),
    );
}

/**
 * How many plantings' tasks go into one transaction: at most 75 tasks, each
 * with its own audit row, which is well inside {@link GENERATE_TX_TIMEOUT_MS}.
 * One transaction for a 365-succession plan would hold the farm's audit chain
 * lock, and a pool connection, for over a thousand rows.
 */
const TASK_BATCH_PLANTINGS = 25;

/** Above Prisma's 5 s: a year of daily successions refreshes 365 rows. */
const GENERATE_TX_TIMEOUT_MS = 30_000;

async function lockCropPlan(db: PrismaTx, ctx: RequestContext, cropPlanId: string): Promise<void> {
    await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`${ctx.tenantId}:crop-plan-generate:${cropPlanId}`}))`;
}

async function generatePlantingsImpl(ctx: RequestContext, cropPlanId: string) {
    assertCanWrite(ctx);
    // Asked before anything is saved: the plantings commit on their own, ahead
    // of the tasks, so a refusal at the task step would leave a sown plan with
    // no work planned for it and an error on the screen.
    assertCanWriteTasks(ctx, 'create');

    // ── Step 1 + 2 + 3: load, compute, persist plantings (one tx) ──
    const { plan, created } = await runInTenantContext(ctx, async (db) => {
        await lockCropPlan(db, ctx, cropPlanId);
        const plan = await db.cropPlan.findFirst({
            where: { id: cropPlanId, tenantId: ctx.tenantId, deletedAt: null },
            include: {
                cropType: { select: { id: true, name: true } },
                variety: {
                    select: {
                        id: true,
                        name: true,
                        defaultMethod: true,
                        daysToTransplant: true,
                        daysToMaturity: true,
                        harvestWindowDays: true,
                        inRowSpacingCm: true,
                        betweenRowSpacingCm: true,
                        seedsPerGram: true,
                        germinationRate: true,
                        seedsPerCell: true,
                    },
                },
            },
        });
        if (!plan) throw codedNotFound('CROP_PLAN_NOT_FOUND', 'That crop plan was not found.');

        // A maturity figure is required for any meaningful schedule. It
        // lives on the variety; a plan with no variety (or a variety
        // with no daysToMaturity) cannot produce dated plantings.
        const maturity = plan.variety?.daysToMaturity ?? null;
        if (maturity == null || maturity <= 0) {
            throw codedBadRequest('CROP_PLAN_NOT_READY',
                'This plan needs a variety with daysToMaturity set before plantings can be generated.',
            );
        }

        const { timing, spacing } = buildEngineInputs(
            { method: plan.method },
            plan.variety as VarietyDefaults | null,
        );
        const config: SuccessionConfig = {
            firstSowDate: plan.firstSowDate,
            successions: plan.successions,
            intervalDays: plan.intervalDays,
        };
        const alloc: AllocationConfig = {
            plantsPerSuccession: plan.plantsPerSuccession,
            bedLengthM: dec(plan.bedLengthM),
            rowsPerBed: plan.rowsPerBed,
            areaM2: dec(plan.targetAreaM2),
        };

        const computed: ComputedPlanting[] = generateSuccessions(config, timing, alloc, spacing);

        // ── Stable-identity reconcile (upsert by successionNumber) ──
        //
        // Read the existing rows ONCE (no read-in-loop), then decide per
        // computed succession whether to CREATE, UPDATE-in-place, or leave
        // a started row alone. Preserving planting ids is what keeps a
        // re-Generate from wiping actuals or duplicating tasks.
        const existing = await db.planting.findMany({
            where: { tenantId: ctx.tenantId, cropPlanId: plan.id, deletedAt: null },
            select: { id: true, successionNumber: true, status: true },
            take: LIST_TAKE,
        });
        const existingByNumber = new Map(existing.map((p) => [p.successionNumber, p]));

        // Fields every generated planting carries — the plan's variety /
        // location / parcel (#9: the parcel so per-parcel AgroSignals
        // resolve) plus the engine-computed schedule + allocation.
        const plantingFields = (c: ComputedPlanting) => ({
            cropVarietyId: plan.cropVarietyId ?? null,
            locationId: plan.locationId ?? null,
            parcelId: plan.parcelId ?? null,
            method: timing.method,
            sowDate: c.sowDate,
            transplantDate: c.transplantDate,
            harvestStartDate: c.harvestStartDate,
            harvestEndDate: c.harvestEndDate,
            seedQuantityGrams: c.seedQuantityGrams,
            plantCount: c.plantCount,
            areaM2: c.areaM2,
        });

        // CREATE the successions that don't exist yet.
        const toCreate = computed.filter((c) => !existingByNumber.has(c.successionNumber));
        if (toCreate.length) {
            await db.planting.createMany({
                data: toCreate.map((c) => ({
                    tenantId: ctx.tenantId,
                    cropPlanId: plan.id,
                    successionNumber: c.successionNumber,
                    status: 'PLANNED' as const,
                    ...plantingFields(c),
                })),
            });
        }

        // REFRESH the still-PLANNED rows in place — the plan config may
        // have shifted their dates/allocation. SOWN+ rows are left
        // untouched: once a farmer starts a succession, its recorded
        // schedule + status are theirs. (Writes-in-loop, bounded by the
        // plan's succession count — not a read-in-loop.)
        for (const c of computed) {
            const prior = existingByNumber.get(c.successionNumber);
            if (prior && prior.status === 'PLANNED') {
                await db.planting.update({
                    where: { id: prior.id },
                    data: plantingFields(c),
                });
            }
        }

        // The plan may have SHRUNK (fewer successions than last time). Drop
        // only the now-orphaned PLANNED rows; started rows beyond the new
        // count survive so their actuals are never lost.
        const computedNumbers = computed.map((c) => c.successionNumber);
        await db.planting.deleteMany({
            where: {
                tenantId: ctx.tenantId,
                cropPlanId: plan.id,
                status: 'PLANNED',
                successionNumber: { notIn: computedNumbers },
            },
        });

        // Re-read ALL the plan's plantings (need their ids for task links).
        // Bounded by the plan's succession count.
        const created = await db.planting.findMany({
            where: { tenantId: ctx.tenantId, cropPlanId: plan.id, deletedAt: null },
            orderBy: [{ successionNumber: 'asc' }],
            take: LIST_TAKE,
        });

        await logEvent(db, ctx, {
            action: 'CROP_PLAN_PLANTINGS_GENERATED',
            entityType: 'CropPlan',
            entityId: plan.id,
            details: `Generated ${created.length} plantings`,
            detailsJson: {
                category: 'entity_lifecycle',
                entityName: 'CropPlan',
                operation: 'updated',
                after: { plantingsGenerated: created.length, successions: plan.successions },
                summary: `Generated ${created.length} plantings for crop plan ${plan.name}`,
            },
        });

        return { plan, created };
    }, { timeout: GENERATE_TX_TIMEOUT_MS });

    // ── Step 4: auto-generate field tasks ──
    const cropLabel = plan.variety?.name ?? plan.cropType?.name ?? plan.name;
    let tasksCreated = 0;
    for (let i = 0; i < created.length; i += TASK_BATCH_PLANTINGS) {
        const batch = created.slice(i, i + TASK_BATCH_PLANTINGS);
        tasksCreated += await runInTenantContext(
            ctx,
            async (db) => {
                await lockCropPlan(db, ctx, plan.id);
                // Read UNDER the lock: a run that waited here sees the tasks
                // the run before it committed.
                const present = await existingStageTaskKeys(db, ctx, batch.map((p) => p.id));
                const missing: LinkedTaskInput[] = [];
                for (const planting of batch) {
                    for (const { stage, due } of stagesOf(planting)) {
                        if (present.has(`${planting.id}:${stage}`)) continue;
                        missing.push({
                            title: `${STAGE_VERB[stage]} ${cropLabel} (succession ${planting.successionNumber})`,
                            dueAt: due,
                            // The stage tag is what the check above matches on.
                            metadataJson: { plantingStage: stage, cropPlanId },
                            entityType: 'PLANTING',
                            entityId: planting.id,
                        });
                    }
                }
                return createTasksLinkedOnTx(db, ctx, missing);
            },
            { timeout: GENERATE_TX_TIMEOUT_MS },
        );
    }
    if (tasksCreated > 0) await bumpEntityCacheVersion(ctx, 'task');

    trace.getActiveSpan()?.setAttributes({
        'ag.cropPlanId': plan.id,
        'ag.plantingsGenerated': created.length,
        'ag.tasksCreated': tasksCreated,
        'ag.successions': plan.successions,
    });

    return {
        cropPlanId: plan.id,
        plantingsGenerated: created.length,
        tasksCreated,
    };
}

type PlantingStage = 'SOW' | 'TRANSPLANT' | 'HARVEST';
const PLANTING_STAGES: readonly PlantingStage[] = ['SOW', 'TRANSPLANT', 'HARVEST'];

/** Always SOW + HARVEST; TRANSPLANT only for a transplanted planting. */
function stagesOf(planting: {
    method: string;
    sowDate: Date | null;
    transplantDate: Date | null;
    harvestStartDate: Date | null;
}): Array<{ stage: PlantingStage; due: Date | null }> {
    return [
        { stage: 'SOW', due: planting.sowDate },
        ...(planting.method === 'TRANSPLANT'
            ? [{ stage: 'TRANSPLANT' as const, due: planting.transplantDate }]
            : []),
        { stage: 'HARVEST', due: planting.harvestStartDate },
    ];
}

/**
 * The `${plantingId}:${stage}` keys that ALREADY have a PLANTING-linked task.
 *
 * NO `take:`, deliberately. This carried `take: 500` with no ordering, and
 * every link past the cut read as "missing", so each run of a large plan
 * created those tasks again. A bound here is a wrong answer rather than a
 * shorter one. What bounds it is the caller's batch of plantings and the
 * stage filter, which leaves out tasks a person linked by hand.
 */
async function existingStageTaskKeys(
    db: PrismaTx,
    ctx: RequestContext,
    plantingIds: string[],
): Promise<Set<string>> {
    const links = await db.taskLink.findMany({
        where: {
            tenantId: ctx.tenantId,
            entityType: 'PLANTING',
            entityId: { in: plantingIds },
            task: {
                OR: PLANTING_STAGES.map((stage) => ({
                    metadataJson: { path: ['plantingStage'], equals: stage },
                })),
            },
        },
        select: { entityId: true, task: { select: { metadataJson: true } } },
    });
    const keys = new Set<string>();
    for (const link of links) {
        const meta = link.task?.metadataJson as { plantingStage?: string } | null;
        if (meta?.plantingStage) keys.add(`${link.entityId}:${meta.plantingStage}`);
    }
    return keys;
}

// ═════════════════════════════════════════════════════════════════════
//  Plantings list + plan-vs-actual
// ═════════════════════════════════════════════════════════════════════

export async function listPlantings(
    ctx: RequestContext,
    filters: { cropPlanId?: string; status?: string } = {},
    opts: { take?: number } = {},
) {
    assertCanRead(ctx);
    return runInTenantContext(ctx, (db) =>
        db.planting.findMany({
            where: {
                tenantId: ctx.tenantId,
                deletedAt: null,
                ...(filters.cropPlanId ? { cropPlanId: filters.cropPlanId } : {}),
                ...(filters.status ? { status: filters.status as Prisma.EnumPlantingStatusFilter['equals'] } : {}),
            },
            orderBy: [{ successionNumber: 'asc' }],
            include: {
                variety: { select: { id: true, name: true } },
                location: { select: { id: true, name: true } },
                parcel: { select: { id: true, name: true } },
                // Named so a picker can tell two "Succession 1" plantings
                // apart — the same succession number recurs in every crop
                // plan, which made the yield form's planting list a column
                // of identical rows.
                cropPlan: { select: { id: true, name: true } },
            },
            take: opts.take ?? LIST_TAKE,
        }),
    );
}

export interface UpdatePlantingInput {
    /**
     * Expected yield, PER HECTARE — the stored/wire representation.
     * The UI enters/displays кг/дка and converts at its own boundary via
     * `haToDca`/`dcaToHa` (`src/lib/agro/rate-calc.ts`) before calling
     * this usecase; the API never speaks decares, same as every other
     * area figure in this schema. `null` clears a previously-set value
     * — it is NOT the same as `0` (see the field's schema doc); a
     * calculator reading this field back must treat `null` as an
     * explicit exclusion, never coerce it to zero.
     */
    plannedYieldKgPerHa?: number | null;
}

/**
 * Update planting-level fields the succession engine does not own —
 * today just the grower-entered planned yield. Deliberately narrow:
 * dates/seed/plant-count are engine outputs regenerated by
 * `generatePlantings`, so this usecase does not touch them.
 */
export async function updatePlanting(ctx: RequestContext, id: string, input: UpdatePlantingInput) {
    assertCanWrite(ctx);
    const data: Prisma.PlantingUncheckedUpdateInput = {};
    if (input.plannedYieldKgPerHa !== undefined) data.plannedYieldKgPerHa = input.plannedYieldKgPerHa;

    return runInTenantContext(ctx, async (db) => {
        const existing = await db.planting.findFirst({
            where: { id, tenantId: ctx.tenantId, deletedAt: null },
            select: { id: true },
        });
        if (!existing) throw codedNotFound('PLANTING_NOT_FOUND', 'That planting was not found.');

        const planting = await db.planting.update({ where: { id }, data });
        await logEvent(db, ctx, {
            action: 'UPDATE',
            entityType: 'Planting',
            entityId: id,
            details: 'Planting updated',
            detailsJson: {
                category: 'entity_lifecycle',
                entityName: 'Planting',
                operation: 'updated',
                changedFields: Object.keys(input).filter(
                    (k) => (input as Record<string, unknown>)[k] !== undefined,
                ),
                summary: 'Planting updated',
            },
        });
        return planting;
    });
}

/** Actual dates realised against a planting, grouped by lifecycle stage. */
export interface PlantingActuals {
    SOW: string | null;
    TRANSPLANT: string | null;
    HARVEST: string | null;
}

export interface PlantingProgressRow {
    plantingId: string;
    successionNumber: number;
    method: PlantingMethod;
    status: string;
    parcel: { id: string; name: string } | null;
    planned: {
        sowDate: string | null;
        transplantDate: string | null;
        harvestStartDate: string | null;
        harvestEndDate: string | null;
    };
    actual: PlantingActuals;
    areaM2: number | null;
    /**
     * Grower-entered expected yield, per hectare. `null` means "no
     * expectation set" — NOT "expect zero" (see the field's schema doc
     * and `summarizePlannedYield` in `@/lib/planning/planned-yield`,
     * which any consumer of this row array pipes through to total the
     * plan's expected output while excluding, rather than zeroing, rows
     * like this one).
     */
    plannedYieldKgPerHa: number | null;
}

/**
 * Plan-vs-actual for a crop plan: every Planting's PLANNED dates beside
 * the ACTUAL dates realised by linked journal LogEntries.
 *
 * The actuals are resolved in ONE query — `LogPlanting` rows for all the
 * plan's plantings, joined to their `LogEntry.occurredAt` — then grouped
 * by stage in memory. No N+1: a single `findMany` over LogPlanting (with
 * the plantingId `in` the plan's set) backs the whole table. When two
 * LogEntries realise the same stage of the same planting, the EARLIEST
 * occurredAt wins (the first time the work was actually done).
 */
export async function getCropPlanProgress(ctx: RequestContext, cropPlanId: string): Promise<PlantingProgressRow[]> {
    assertCanRead(ctx);
    return runInTenantContext(ctx, async (db) => {
        const plan = await db.cropPlan.findFirst({
            where: { id: cropPlanId, tenantId: ctx.tenantId, deletedAt: null },
            select: { id: true },
        });
        if (!plan) throw codedNotFound('CROP_PLAN_NOT_FOUND', 'That crop plan was not found.');

        const plantings = await db.planting.findMany({
            where: { tenantId: ctx.tenantId, cropPlanId, deletedAt: null },
            orderBy: [{ successionNumber: 'asc' }],
            select: {
                id: true,
                successionNumber: true,
                method: true,
                status: true,
                sowDate: true,
                transplantDate: true,
                harvestStartDate: true,
                harvestEndDate: true,
                areaM2: true,
                plannedYieldKgPerHa: true,
                parcel: { select: { id: true, name: true } },
            },
            take: LIST_TAKE,
        });
        const plantingIds = plantings.map((p) => p.id);

        // ── ONE query for every actual across every planting ──
        const logLinks = plantingIds.length
            ? await db.logPlanting.findMany({
                  where: { tenantId: ctx.tenantId, plantingId: { in: plantingIds } },
                  select: {
                      plantingId: true,
                      stage: true,
                      logEntry: { select: { occurredAt: true } },
                  },
                  take: LIST_TAKE,
              })
            : [];

        // Yield records are the OTHER way a harvest gets recorded, and until
        // now the planning board could not see them: `plantingId` was written
        // by the yield form and read by nothing, so a farmer who recorded 90 t
        // against a planting still saw an unrealised HARVEST milestone. One
        // bounded query for every planting (no N+1), same earliest-wins fold
        // as the LogPlanting links below.
        const yieldActuals = plantingIds.length
            ? await db.yieldRecord.findMany({
                  where: {
                      tenantId: ctx.tenantId,
                      plantingId: { in: plantingIds },
                      deletedAt: null,
                      harvestedAt: { not: null },
                  },
                  select: { plantingId: true, harvestedAt: true },
                  take: LIST_TAKE,
              })
            : [];

        // Group: plantingId → stage → earliest actual occurredAt.
        const actualsByPlanting = new Map<string, PlantingActuals>();
        const foldActual = (
            plantingId: string,
            stage: 'SOW' | 'TRANSPLANT' | 'HARVEST',
            occurredAt: Date,
        ) => {
            let row = actualsByPlanting.get(plantingId);
            if (!row) {
                row = { SOW: null, TRANSPLANT: null, HARVEST: null };
                actualsByPlanting.set(plantingId, row);
            }
            const iso = occurredAt.toISOString();
            // Earliest realisation wins — whichever surface recorded it.
            if (row[stage] == null || iso < row[stage]!) {
                row[stage] = iso;
            }
        };
        for (const link of logLinks) {
            const occurred = link.logEntry?.occurredAt ?? null;
            if (!occurred) continue;
            foldActual(link.plantingId, link.stage as 'SOW' | 'TRANSPLANT' | 'HARVEST', occurred);
        }
        // A recorded yield IS a harvest actual. Folded through the same
        // earliest-wins helper, so a planting harvested via the journal (a
        // LogPlanting link) and via /grain/yield reports one date, not two
        // competing ones — and a yield-only tenant stops showing every
        // HARVEST milestone as unrealised.
        for (const y of yieldActuals) {
            if (!y.plantingId || !y.harvestedAt) continue;
            foldActual(y.plantingId, 'HARVEST', y.harvestedAt);
        }

        return plantings.map((p) => ({
            plantingId: p.id,
            successionNumber: p.successionNumber,
            method: p.method,
            status: p.status,
            parcel: p.parcel ? { id: p.parcel.id, name: p.parcel.name } : null,
            planned: {
                sowDate: p.sowDate?.toISOString() ?? null,
                transplantDate: p.transplantDate?.toISOString() ?? null,
                harvestStartDate: p.harvestStartDate?.toISOString() ?? null,
                harvestEndDate: p.harvestEndDate?.toISOString() ?? null,
            },
            actual: actualsByPlanting.get(p.id) ?? { SOW: null, TRANSPLANT: null, HARVEST: null },
            areaM2: dec(p.areaM2),
            // Never coerced to 0 here — dec() returns null straight through
            // for an unset value (see PlantingProgressRow's doc + the
            // netTonnesStd precedent this mirrors).
            plannedYieldKgPerHa: dec(p.plannedYieldKgPerHa),
        }));
    });
}
