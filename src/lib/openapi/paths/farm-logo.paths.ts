/**
 * The farm's own logo (#3634): the picture in the phone's gold «Дом» button.
 * Private to the farm — NOT the public profile's logo (`farm-brand`).
 */
import { z } from '@/lib/openapi/zod';
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { ApiErrorResponseSchema } from '@/lib/dto/common';
import {
    UPLOAD_BODY_LIMIT_413,
    UPLOAD_LENGTH_REQUIRED_411,
    UPLOAD_SERVER_BUSY_503,
    codedErrorResponses,
    op,
} from './helpers';

const TenantParams = z.object({
    tenantSlug: z.string().openapi({ description: 'The farm whose logo this is.' }),
});

const FarmLogoUploadSchema = z
    .object({
        file: z.string().openapi({ format: 'binary', description: 'JPEG or WebP bytes, at most 4 MB.' }),
    })
    .openapi('FarmLogoUpload', { description: 'multipart/form-data body. One part, named `file`.' });

const FarmLogoUploadResultSchema = z
    .object({
        logoUrl: z.string().openapi({
            description: 'Where the logo is now served: ROOT-RELATIVE, `/api/t/{tenantSlug}/farm-logo`.',
            example: '/api/t/zlatno-pole/farm-logo',
        }),
    })
    .openapi('FarmLogoUploadResult');

export function registerFarmLogoPaths(registry: OpenAPIRegistry): void {
    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/farm-logo',
        operationId: 'getFarmLogo',
        summary: "The farm's own logo, as webp bytes",
        description:
            'BINARY, not JSON. The picture in the phone’s gold «Дом» button (owner 2026-12-20). '
            + 'ANY member of the farm may read it, mechanisators included.\n\n'
            + 'The 404 is the ORDINARY answer for a farm that has not uploaded one: draw the Agrent icon. '
            + 'Not the public profile’s logo (`farm-brand`), which belongs to the published page.'
            + '\n\nRefusal code: `FARM_LOGO_NOT_FOUND` (404) — the farm has no logo.',
        tags: ['Farm profile'],
        params: TenantParams,
        success: {
            status: 200,
            description:
                'The stored 512×512 logo. `Content-Type: image/webp`; `Cache-Control: private, no-cache` '
                + 'with an `ETag`: send `If-None-Match` and an unchanged logo is a **304 with no body**, '
                + 'a replaced one the new bytes.',
            content: { 'image/webp': z.string().openapi({ format: 'binary' }) },
        },
        extraResponses: {
            404: {
                description: 'The farm has no logo. Draw the Agrent icon.',
                content: { 'application/json': { schema: ApiErrorResponseSchema } },
            },
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/farm-logo',
        operationId: 'uploadFarmLogo',
        summary: "Upload or replace the farm's logo",
        description:
            'MULTIPART, one part named `file`. **Owner or admin only** (owner 2026-12-20); anyone else '
            + 'gets `ADMIN_FORBIDDEN_FOR_ROLE`.\n\n'
            + '**JPEG or WebP, 4 MB in, re-encoded to a 512×512 WebP out**, as the account avatar: '
            + 'checked on the magic number, AV-scanned, turned upright from its EXIF and stripped of it, '
            + 'squared from the centre. HEIC is not accepted; the phone converts to JPEG.\n\n'
            + '**Refusal codes.**\n'
            + '- `FARM_LOGO_FILE_MISSING` — no `file` part.\n'
            + '- `FARM_LOGO_EMPTY` — the part was zero bytes.\n'
            + '- `FARM_LOGO_TOO_LARGE` — over 4 MB, or the re-encode over 1 MB.\n'
            + '- `FARM_LOGO_FORMAT_NOT_ALLOWED` — neither JPEG nor WebP by its magic number.\n'
            + '- `FARM_LOGO_UNREADABLE` — the decoder could not read it.\n'
            + '- `UPLOAD_INFECTED` — the malware scanner identified something.\n'
            + '- `UPLOAD_SCANNER_UNAVAILABLE` — the scanner errored and the deployment fails closed; retry later.\n'
            + '- `ADMIN_FORBIDDEN_FOR_ROLE` (403) — the caller is not the farm’s owner or an admin.',
        tags: ['Farm profile'],
        params: TenantParams,
        body: FarmLogoUploadSchema,
        bodyContentType: 'multipart/form-data',
        success: { status: 200, description: 'Stored.', schema: FarmLogoUploadResultSchema },
        extraResponses: codedErrorResponses({
            411: UPLOAD_LENGTH_REQUIRED_411,
            413: UPLOAD_BODY_LIMIT_413,
            503: UPLOAD_SERVER_BUSY_503,
        }),
    });

    op(registry, {
        method: 'delete',
        path: '/api/t/{tenantSlug}/farm-logo',
        operationId: 'removeFarmLogo',
        summary: "Remove the farm's logo",
        description:
            '**Owner or admin only.** `getFarmLogo` then answers 404 and the phone draws the Agrent icon. '
            + 'Idempotent: removing a logo that is not there succeeds.\n\n'
            + 'Refusal code: `ADMIN_FORBIDDEN_FOR_ROLE` (403) — not the owner or an admin.',
        tags: ['Farm profile'],
        params: TenantParams,
        success: {
            status: 200,
            description: 'Removed, or already absent.',
            schema: z.object({ success: z.literal(true) }).openapi('FarmLogoRemoveResult'),
        },
    });
}
