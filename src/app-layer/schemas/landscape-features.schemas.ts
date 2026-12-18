/**
 * Requests on detected landscape features (#3575).
 *
 * The status a client may set is CONFIRMED or DELETED — never SUGGESTED,
 * which only the scan writes, and which a client setting would turn a
 * decision back into a guess.
 */
import { z } from '@/lib/openapi/zod';
import { PolygonGeometrySchema } from './geo.schemas';

export const DecideLandscapeFeatureSchema = z
    .object({ status: z.enum(['CONFIRMED', 'DELETED']) })
    .openapi('DecideLandscapeFeature');

export const ReshapeLandscapeFeatureSchema = z
    .object({ geometry: PolygonGeometrySchema })
    .openapi('ReshapeLandscapeFeature');
