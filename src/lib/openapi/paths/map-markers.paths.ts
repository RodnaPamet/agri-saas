/**
 * A farm's own map markers (#3661).
 */
import { z } from '@/lib/openapi/zod';
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { UPLOAD_BODY_LIMIT_413, UPLOAD_LENGTH_REQUIRED_411, UPLOAD_SERVER_BUSY_503, codedErrorResponses, op } from './helpers';
import { FarmMarkerCreateSchema, FarmMarkerUpdateSchema } from '@/app-layer/schemas/farm-marker.schemas';

const TenantParams = z.object({
    tenantSlug: z.string().openapi({ param: { name: 'tenantSlug', in: 'path' }, example: 'acme' }),
});
const MarkerParams = TenantParams.extend({
    markerId: z.string().openapi({ param: { name: 'markerId', in: 'path' } }),
});

const Marker = z
    .object({
        id: z.string(),
        lat: z.number(),
        lon: z.number(),
        note: z.string().openapi({ description: 'The farm\'s note; may be empty.' }),
        hasPhoto: z.boolean().openapi({ description: 'Whether `…/photo` serves an image.' }),
        createdByUserId: z.string().nullable(),
        createdAt: z.string().datetime(),
        updatedAt: z.string().datetime(),
    })
    .openapi('FarmMarker');

const PhotoBody = z
    .object({
        file: z.string().openapi({ type: 'string', format: 'binary', description: 'A JPEG, PNG or WebP.' }),
    })
    .openapi('FarmMarkerPhotoUpload');

export function registerMapMarkerPaths(registry: OpenAPIRegistry): void {
    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/map-markers',
        operationId: 'listFarmMarkers',
        summary: 'The farm\'s map markers',
        description: 'Every member\'s view of the farm\'s pins, newest first (bounded at 1000).',
        tags: ['Map'],
        params: TenantParams,
        success: { status: 200, description: 'The markers.', schema: z.object({ markers: z.array(Marker) }) },
    });
    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/map-markers',
        operationId: 'createFarmMarker',
        createsOnce: true,
        summary: 'Add a map marker',
        description: 'A WGS84 point and a note, which may be empty. A photo is attached afterwards with `attachFarmMarkerPhoto`.',
        tags: ['Map'],
        params: TenantParams,
        body: FarmMarkerCreateSchema,
        extraResponses: codedErrorResponses({ 400: 'INVALID_JSON, INVALID_BODY, MARKER_POINT_INVALID.' }),
        success: { status: 201, description: 'Added.', schema: Marker },
    });
    op(registry, {
        method: 'patch',
        path: '/api/t/{tenantSlug}/map-markers/{markerId}',
        operationId: 'updateFarmMarker',
        summary: 'Change a map marker',
        description: 'The note, or the point (both coordinates together).',
        tags: ['Map'],
        params: MarkerParams,
        body: FarmMarkerUpdateSchema,
        extraResponses: codedErrorResponses({
            400: 'INVALID_JSON, INVALID_BODY, MARKER_POINT_INVALID.',
            404: 'MARKER_NOT_FOUND.',
        }),
        success: { status: 200, description: 'Changed.', schema: Marker },
    });
    op(registry, {
        method: 'delete',
        path: '/api/t/{tenantSlug}/map-markers/{markerId}',
        operationId: 'deleteFarmMarker',
        summary: 'Remove a map marker',
        description: 'Removes the marker. Another farm\'s marker id answers exactly as a missing one.',
        tags: ['Map'],
        params: MarkerParams,
        extraResponses: codedErrorResponses({ 404: 'MARKER_NOT_FOUND.' }),
        success: { status: 200, description: 'Removed.', schema: z.object({ id: z.string() }) },
    });
    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/map-markers/{markerId}/photo',
        operationId: 'attachFarmMarkerPhoto',
        summary: 'Attach a photo to a map marker',
        description:
            'Multipart, one part `file`: a JPEG, PNG or WebP. Scanned, stripped of EXIF/GPS and fitted inside 1600 px. '
            + 'Replaces an earlier photo.',
        tags: ['Map'],
        params: MarkerParams,
        body: PhotoBody,
        bodyContentType: 'multipart/form-data',
        extraResponses: codedErrorResponses({
            400: 'FILE_REQUIRED, FILE_TYPE_NOT_ALLOWED, FILE_TOO_LARGE, UPLOAD_INFECTED.',
            404: 'MARKER_NOT_FOUND.',
            411: UPLOAD_LENGTH_REQUIRED_411,
            413: UPLOAD_BODY_LIMIT_413,
            503: UPLOAD_SERVER_BUSY_503,
        }),
        success: { status: 201, description: 'Attached.', schema: Marker },
    });
    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/map-markers/{markerId}/photo',
        operationId: 'getFarmMarkerPhoto',
        summary: 'A map marker\'s photo',
        description: 'The image bytes, `Cache-Control: private, no-store`. Served only once the antivirus scan allows it.',
        tags: ['Map'],
        params: MarkerParams,
        extraResponses: codedErrorResponses({
            403: 'FILE_SCAN_PENDING, FILE_SCAN_REJECTED.',
            404: 'MARKER_PHOTO_NOT_FOUND.',
        }),
        success: {
            status: 200,
            description: 'The image, as stored (JPEG, PNG or WebP).',
            content: { 'application/octet-stream': z.string().openapi({ type: 'string', format: 'binary' }) },
        },
    });
}
