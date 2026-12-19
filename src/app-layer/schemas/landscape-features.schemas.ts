/**
 * Requests on detected landscape features (#3575).
 *
 * The status a client may set is CONFIRMED or DELETED — never SUGGESTED,
 * which only the scan writes, and which a client setting would turn a
 * decision back into a guess.
 */
import { z } from '@/lib/openapi/zod';
import { PolygonGeometrySchema } from './geo.schemas';

/** The ДЗЕС 8б kinds a farmer may give a feature (#3619); never the NDVI sweep's. */
export const FarmerLandscapeKindSchema = z.enum(['SINGLE_TREE', 'TREE_ROW', 'TREE_GROUP', 'HEDGEROW']);

/**
 * Confirm or delete a feature, and/or change its kind (#3619: a suggested
 * «Група дървета» that is really a hedge). At least one of the two.
 */
export const DecideLandscapeFeatureSchema = z
    .object({
        status: z.enum(['CONFIRMED', 'DELETED']).optional(),
        kind: FarmerLandscapeKindSchema.optional(),
    })
    .refine((b) => b.status !== undefined || b.kind !== undefined, { message: 'Give a status, a kind, or both.' })
    .openapi('DecideLandscapeFeature');

/** A feature the farmer draws on the parcel (#3619; owner 2026-12-19). */
export const CreateLandscapeFeatureSchema = z
    .object({ kind: FarmerLandscapeKindSchema, geometry: PolygonGeometrySchema })
    .openapi('CreateLandscapeFeature');

export const ReshapeLandscapeFeatureSchema = z
    .object({ geometry: PolygonGeometrySchema })
    .openapi('ReshapeLandscapeFeature');
