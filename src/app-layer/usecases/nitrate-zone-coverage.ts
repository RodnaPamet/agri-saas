/**
 * Is this parcel in a nitrate vulnerable zone? (#3525)
 *
 * Computed ONCE, here, from the parcel's outline against the current official
 * boundary — web and phone render the answer and never compute their own, so
 * the two surfaces cannot disagree about one field. The classification rules
 * (four answers, the sliver tolerance) live in
 * `@/lib/regulatory/nitrate-zone-coverage`; this file measures and assembles.
 *
 * The farmer's own statement (`Parcel.nvzDeclaredInZone`) is the way out of
 * `unknown`: most parcels in production have no outline, so "we cannot say"
 * would otherwise be the common answer with nothing a farmer can do about it.
 * It is returned beside the computed answer, never instead of it — a client
 * shows it as what the farmer said, and the map wins whenever it can answer.
 */
import type { Polygon, MultiPolygon } from 'geojson';
import type { RequestContext } from '../types';
import { assertCanRead, assertCanWrite } from '../policies/common';
import { logEvent } from '../events/audit';
import { runInTenantContext } from '@/lib/db-context';
import { codedNotFound } from '@/lib/errors/types';
import { nitrateZoneCoverageSql } from '@/lib/db/geo';
import {
    classifyCoverage,
    designationExpired,
    type NitrateZoneStatus,
    type NitrateZoneUnknownReason,
} from '@/lib/regulatory/nitrate-zone-coverage';

export interface NitrateZoneDesignationView {
    orderRef: string;
    sourceUrl: string;
    validFrom: string;
    validUntil: string;
    /** Past `validUntil`: the answer is from a designation that has run out. */
    expired: boolean;
}

export interface NitrateZoneCoverage {
    parcelId: string;
    status: NitrateZoneStatus;
    unknownReason: NitrateZoneUnknownReason | null;
    /** A sliver decided the side; the overlap is worth drawing. */
    nearBoundary: boolean;
    /** The outline was invalid and was repaired for this measurement only. */
    outlineRepaired: boolean;
    parcelAreaHa: number | null;
    insideAreaHa: number | null;
    /** 0–1; null when unknown. */
    insideShare: number | null;
    zoneNames: string[];
    /** The part of the parcel inside, for `partial` and near-boundary answers only. */
    insideGeometry: Polygon | MultiPolygon | null;
    designation: NitrateZoneDesignationView | null;
    /** What the farmer said, or null. Shown as their statement, never as computed. */
    declaration: { inZone: boolean; declaredAt: string } | null;
}

interface CoverageRow {
    hasOutline: boolean;
    repaired: boolean;
    parcelM2: number | null;
    insideM2: number;
    zoneNames: string[];
    insideGeoJson: string | null;
}

const round4 = (n: number) => Math.round(n * 10_000) / 10_000;

export async function getParcelNitrateZoneCoverage(
    ctx: RequestContext,
    parcelId: string,
    now: Date = new Date(),
): Promise<NitrateZoneCoverage> {
    assertCanRead(ctx);
    return runInTenantContext(ctx, async (db) => {
        const parcel = await db.parcel.findFirst({
            where: { id: parcelId, tenantId: ctx.tenantId, deletedAt: null },
            select: { id: true, nvzDeclaredInZone: true, nvzDeclaredAt: true },
        });
        if (!parcel) throw codedNotFound('PARCEL_NOT_FOUND', 'Parcel not found.');

        const declaration =
            parcel.nvzDeclaredInZone === null || parcel.nvzDeclaredAt === null
                ? null
                : { inZone: parcel.nvzDeclaredInZone, declaredAt: parcel.nvzDeclaredAt.toISOString() };

        const designation = await db.nitrateZoneDesignation.findFirst({
            where: { current: true },
            select: { id: true, orderRef: true, sourceUrl: true, validFrom: true, validUntil: true },
        });
        const designationView: NitrateZoneDesignationView | null = designation
            ? {
                  orderRef: designation.orderRef,
                  sourceUrl: designation.sourceUrl,
                  validFrom: designation.validFrom.toISOString(),
                  validUntil: designation.validUntil.toISOString(),
                  expired: designationExpired(designation.validUntil, now),
              }
            : null;

        const unknown = (reason: NitrateZoneUnknownReason, outlineRepaired = false): NitrateZoneCoverage => ({
            parcelId,
            status: 'unknown',
            unknownReason: reason,
            nearBoundary: false,
            outlineRepaired,
            parcelAreaHa: null,
            insideAreaHa: null,
            insideShare: null,
            zoneNames: [],
            insideGeometry: null,
            designation: designationView,
            declaration,
        });

        // The outline is checked BEFORE the zone data: with neither, the
        // missing outline is the reason a farmer can do something about. With
        // no designation the id matches no piece, so the read still measures
        // the outline.
        const rows = await db.$queryRaw<CoverageRow[]>(
            nitrateZoneCoverageSql(ctx.tenantId, parcelId, designation?.id ?? ''),
        );
        const row = rows[0];
        if (!row || !row.hasOutline) return unknown('no-outline');
        if (!designation) return unknown('no-zone-data', row.repaired);

        const parcelM2 = row.parcelM2 === null ? null : Number(row.parcelM2);
        const insideM2 = Number(row.insideM2 ?? 0);
        const verdict = classifyCoverage({ parcelM2, insideM2 });
        if (verdict.status === 'unknown') return unknown(verdict.unknownReason ?? 'invalid-outline', row.repaired);

        // Every parcel with a part in a zone has that part drawn — a wholly
        // inside one too (owner, 2026-12-18): drawing only split parcels made a
        // field 99% inside orange and its 100%-inside neighbour plain, which
        // read as one being in the zone and the other not.
        const drawOverlap = verdict.status === 'inside' || verdict.status === 'partial' || verdict.nearBoundary;
        let insideGeometry: Polygon | MultiPolygon | null = null;
        if (drawOverlap && row.insideGeoJson) {
            const parsed = JSON.parse(row.insideGeoJson) as { type: string };
            if (parsed.type === 'Polygon' || parsed.type === 'MultiPolygon') {
                insideGeometry = parsed as Polygon | MultiPolygon;
            }
        }

        return {
            parcelId,
            status: verdict.status,
            unknownReason: null,
            nearBoundary: verdict.nearBoundary,
            outlineRepaired: row.repaired,
            parcelAreaHa: round4((parcelM2 ?? 0) / 10_000),
            insideAreaHa: round4(Math.min(insideM2, parcelM2 ?? insideM2) / 10_000),
            insideShare: verdict.insideShare === null ? null : round4(verdict.insideShare),
            zoneNames: [...row.zoneNames].sort(),
            insideGeometry,
            designation: designationView,
            declaration,
        };
    });
}

/**
 * Record — or with `inZone: null`, clear — the farmer's own statement that a
 * parcel is or is not in a zone. Allowed whatever the computed answer is, so a
 * farmer can state it before an outline exists; the read decides which wins.
 */
export async function declareParcelNitrateZone(
    ctx: RequestContext,
    parcelId: string,
    inZone: boolean | null,
): Promise<NitrateZoneCoverage> {
    assertCanWrite(ctx);
    await runInTenantContext(ctx, async (db) => {
        const parcel = await db.parcel.findFirst({
            where: { id: parcelId, tenantId: ctx.tenantId, deletedAt: null },
            select: { id: true, nvzDeclaredInZone: true },
        });
        if (!parcel) throw codedNotFound('PARCEL_NOT_FOUND', 'Parcel not found.');
        await db.parcel.update({
            where: { id: parcelId },
            data: { nvzDeclaredInZone: inZone, nvzDeclaredAt: inZone === null ? null : new Date() },
        });
        await logEvent(db, ctx, {
            action: 'UPDATE',
            entityType: 'Parcel',
            entityId: parcelId,
            details: 'Nitrate zone statement updated',
            detailsJson: {
                category: 'entity_lifecycle',
                entityName: 'Parcel',
                operation: 'updated',
                changedFields: ['nvzDeclaredInZone'],
                before: { nvzDeclaredInZone: parcel.nvzDeclaredInZone },
                after: { nvzDeclaredInZone: inZone },
                summary: 'Parcel nitrate zone statement',
            },
        });
    });
    return getParcelNitrateZoneCoverage(ctx, parcelId);
}
