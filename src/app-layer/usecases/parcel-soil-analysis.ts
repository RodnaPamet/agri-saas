/**
 * «Почвен анализ»: what a laboratory found in one parcel's soil (#4012).
 *
 * The farm's own record, kept as the report says it: each figure with its unit,
 * and nothing worked out from it. The soil estimates from the public maps
 * (`Parcel.soilJson`) are another thing and never mix with it.
 *
 * Read with the rest of the parcel's history (`getParcelHistory`).
 *
 * @module usecases/parcel-soil-analysis
 */
import type { Prisma } from '@prisma/client';

import { logEvent } from '../events/audit';
import { assertCanRead, assertCanWrite } from '../policies/common';
import type { RequestContext } from '../types';
import {
    SOIL_LABORATORY_LENGTH, SOIL_MAX_DEPTH_CM, SOIL_VALUES, SOIL_VALUE_NAMES,
    type SoilAnalysis,
} from '@/lib/agriculture/soil-analysis';
import { dayKeyToInstant, farmToday } from '@/lib/calendar-day-key';
import { createOnceInTenantContext } from '@/lib/db/create-once';
import { runInTenantContext, type PrismaTx } from '@/lib/db-context';
import { codedBadRequest, codedNotFound } from '@/lib/errors/types';
import { sanitizePlainText } from '@/lib/security/sanitize';
import { cleanNotes, requireParcel } from './parcel-history';
import { SOIL_ANALYSIS_SELECT, toSoilAnalysis } from '../repositories/soil-analysis-row';

/** Everything but the id: what a form sends. */
export type SoilAnalysisInput = Omit<SoilAnalysis, 'id'>;

/** What is stored for an analysis, or a refusal that names the field. */
function checked(input: SoilAnalysisInput): SoilAnalysisInput {
    if (input.sampledOn > farmToday()) {
        throw codedBadRequest('SOIL_DAY_IN_FUTURE', 'A soil sample cannot be from a day that has not come.');
    }
    const { depthFromCm: from, depthToCm: to } = input;
    if ((from === null) !== (to === null) || (from !== null && to !== null && (from < 0 || from >= to || to > SOIL_MAX_DEPTH_CM))) {
        throw codedBadRequest('SOIL_DEPTH_INVALID', `A depth is from and to, in centimetres, at most ${SOIL_MAX_DEPTH_CM}.`, {
            max: SOIL_MAX_DEPTH_CM,
        });
    }
    for (const field of SOIL_VALUE_NAMES) {
        const value = input[field];
        const { min, max } = SOIL_VALUES[field];
        if (value !== null && (!Number.isFinite(value) || value < min || value > max)) {
            throw codedBadRequest('SOIL_VALUE_OUT_OF_RANGE', `${field} must be between ${min} and ${max}.`, { field, min, max });
        }
    }
    if (SOIL_VALUE_NAMES.every((field) => input[field] === null)) {
        throw codedBadRequest('SOIL_ANALYSIS_EMPTY', 'A soil analysis has at least one measured value.');
    }
    // The same number in another unit is another amount, so it is never guessed.
    for (const field of ['phosphorus', 'potassium'] as const) {
        if (input[field] !== null && input[`${field}Unit`] === null) {
            throw codedBadRequest('SOIL_UNIT_REQUIRED', `Say the unit of ${field}, as the report gives it.`, { field });
        }
    }
    const laboratory = sanitizePlainText(input.laboratory ?? '').trim().slice(0, SOIL_LABORATORY_LENGTH) || null;
    const notes = sanitizePlainText(cleanNotes(input.notes) ?? '') || null;
    return {
        ...input,
        laboratory,
        notes,
        phosphorusUnit: input.phosphorus === null ? null : input.phosphorusUnit,
        potassiumUnit: input.potassium === null ? null : input.potassiumUnit,
    };
}

const stored = ({ sampledOn, ...rest }: SoilAnalysisInput) => ({ ...rest, sampledOn: dayKeyToInstant(sampledOn) });

async function findLive(db: PrismaTx, ctx: RequestContext, parcelId: string, id: string) {
    const row = await db.parcelSoilAnalysis.findFirst({
        where: { id, parcelId, tenantId: ctx.tenantId, deletedAt: null },
        select: SOIL_ANALYSIS_SELECT,
    });
    if (!row) throw codedNotFound('SOIL_ANALYSIS_NOT_FOUND', 'That soil analysis was not found.');
    return row;
}

/**
 * The farm's analyses for somebody who asks across parcels: the newest of each,
 * or every one of the parcels named. One more than `limit` when there are more.
 */
export async function listSoilAnalyses(
    ctx: RequestContext,
    options: { parcelIds?: readonly string[]; limit: number },
): Promise<(SoilAnalysis & { parcelId: string })[]> {
    assertCanRead(ctx);
    const { parcelIds, limit } = options;
    const newestFirst: Prisma.ParcelSoilAnalysisOrderByWithRelationInput[] = [{ sampledOn: 'desc' }, { id: 'desc' }];
    return runInTenantContext(ctx, async (db) => {
        const rows = await db.parcelSoilAnalysis.findMany({
            where: {
                tenantId: ctx.tenantId,
                deletedAt: null,
                parcel: { deletedAt: null },
                ...(parcelIds ? { parcelId: { in: [...parcelIds] } } : {}),
            },
            distinct: parcelIds ? undefined : ['parcelId'],
            orderBy: parcelIds ? newestFirst : [{ parcelId: 'asc' }, ...newestFirst],
            take: limit + 1,
            select: { ...SOIL_ANALYSIS_SELECT, parcelId: true },
        });
        return rows.map((row) => ({ ...toSoilAnalysis(row), parcelId: row.parcelId }));
    });
}

export async function createSoilAnalysis(
    ctx: RequestContext,
    parcelId: string,
    input: SoilAnalysisInput,
    idempotencyKey?: string | null,
): Promise<SoilAnalysis> {
    assertCanWrite(ctx);
    const analysis = checked(input);
    const row = await createOnceInTenantContext(ctx, {
        key: idempotencyKey,
        kind: 'parcel-soil-analysis',
        body: { parcelId, ...input },
        read: (db, id) =>
            db.parcelSoilAnalysis.findFirst({
                where: { id, tenantId: ctx.tenantId, deletedAt: null }, select: SOIL_ANALYSIS_SELECT,
            }),
        recordId: (created) => created.id,
    }, async (db) => {
        await requireParcel(db, ctx, parcelId);
        const created = await db.parcelSoilAnalysis.create({
            data: { tenantId: ctx.tenantId, parcelId, ...stored(analysis), createdByUserId: ctx.userId },
            select: SOIL_ANALYSIS_SELECT,
        });
        await logEvent(db, ctx, {
            action: 'CREATE',
            entityType: 'ParcelSoilAnalysis',
            entityId: created.id,
            details: `Soil analysis recorded for parcel ${parcelId}`,
            detailsJson: {
                category: 'entity_lifecycle',
                entityName: 'ParcelSoilAnalysis',
                operation: 'created',
                after: { parcelId, sampledOn: analysis.sampledOn },
                summary: 'Parcel soil analysis',
            },
        });
        return created;
    });
    return toSoilAnalysis(row);
}

/**
 * Correct one. A field that is left out keeps its value and `null` empties it;
 * the whole of what results is checked, so a figure cannot lose its unit.
 */
export async function updateSoilAnalysis(
    ctx: RequestContext,
    parcelId: string,
    id: string,
    input: Partial<SoilAnalysisInput>,
): Promise<SoilAnalysis> {
    assertCanWrite(ctx);
    return runInTenantContext(ctx, async (db) => {
        const { id: _id, ...before } = toSoilAnalysis(await findLive(db, ctx, parcelId, id));
        const after = checked({ ...before, ...input });
        const changedFields = (Object.keys(after) as (keyof SoilAnalysisInput)[]).filter((f) => after[f] !== before[f]);
        if (changedFields.length === 0) throw codedBadRequest('NO_FIELDS_TO_UPDATE', 'No fields to update.');
        const row = await db.parcelSoilAnalysis.update({ where: { id }, data: stored(after), select: SOIL_ANALYSIS_SELECT });
        await logEvent(db, ctx, {
            action: 'UPDATE',
            entityType: 'ParcelSoilAnalysis',
            entityId: id,
            details: `Soil analysis corrected on parcel ${parcelId}`,
            detailsJson: {
                category: 'entity_lifecycle',
                entityName: 'ParcelSoilAnalysis',
                operation: 'updated',
                changedFields,
                before: { sampledOn: before.sampledOn },
                after: { sampledOn: after.sampledOn },
                summary: 'Parcel soil analysis corrected',
            },
        });
        return toSoilAnalysis(row);
    });
}

export async function deleteSoilAnalysis(ctx: RequestContext, parcelId: string, id: string): Promise<void> {
    assertCanWrite(ctx);
    await runInTenantContext(ctx, async (db) => {
        await findLive(db, ctx, parcelId, id);
        await db.parcelSoilAnalysis.update({ where: { id }, data: { deletedAt: new Date(), deletedByUserId: ctx.userId } });
        await logEvent(db, ctx, {
            action: 'DELETE',
            entityType: 'ParcelSoilAnalysis',
            entityId: id,
            details: `Soil analysis removed from parcel ${parcelId}`,
            detailsJson: {
                category: 'entity_lifecycle',
                entityName: 'ParcelSoilAnalysis',
                operation: 'deleted',
                after: { parcelId },
                summary: 'Parcel soil analysis',
            },
        });
    });
}
