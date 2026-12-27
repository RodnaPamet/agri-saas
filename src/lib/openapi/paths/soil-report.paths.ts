/** A laboratory's soil report into filled forms (#4012). */
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';

import { SoilAnalysisSchema } from '@/app-layer/schemas/parcel-history.schemas';
import { SOIL_VALUE_NAMES, type SoilValueName } from '@/lib/agriculture/soil-analysis';
import { z } from '@/lib/openapi/zod';
import { codedErrorResponses, op, UPLOAD_BODY_LIMIT_413, UPLOAD_LENGTH_REQUIRED_411 } from './helpers';

const TenantParams = z.object({
    tenantSlug: z.string().openapi({ param: { name: 'tenantSlug', in: 'path' }, example: 'acme' }),
});

const SoilReportDraftSchema = z
    .object({
        ...SoilAnalysisSchema.omit({ id: true, notes: true, sampledOn: true }).shape,
        sampledOn: z.string().nullable().openapi({ format: 'date', description: 'Null when the report does not say it. Ask; do not put today.' }),
    })
    .openapi('SoilReportDraft');

const SoilReportResultSchema = z
    .object({
        samples: z.array(
            z
                .object({
                    place: z.string().nullable().openapi({ description: 'What the report calls the sample. Shown to choose by; it is not matched to a parcel.' }),
                    analysis: SoilReportDraftSchema,
                    leftOut: z.array(z.enum(SOIL_VALUE_NAMES as [SoilValueName, ...SoilValueName[]])).openapi({
                        description: 'Figures that are in the report and were not filled in: without a unit we keep, or outside what a field can have. Say which.',
                    }),
                })
                .openapi('SoilReportSample'),
        ),
        more: z.number().int().openapi({ description: 'Samples in the report beyond the first 30.' }),
    })
    .openapi('SoilReportResult');

export function registerSoilReportPaths(registry: OpenAPIRegistry): void {
    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/agro/soil-report-scan',
        operationId: 'scanSoilReport',
        summary: 'Read a laboratory\'s soil report into filled forms',
        description:
            'Send ONE photo (JPEG, PNG, WebP) or PDF of at most 10 MB and 5 pages. One entry for each sample in the report, '
            + 'in the shape the soil analysis form has.\n\n'
            + '**Nothing is stored:** not the file, and not an analysis. The person compares the figures with the paper and '
            + 'saves them through `POST /agro/parcels/{parcelId}/soil-analyses`.\n\n'
            + 'Requires the right to write, the AI consent (403 `AI_CONSENT_REQUIRED`) and the farm\'s AI budget; 20 requests '
            + 'per hour per caller.',
        tags: ['Parcel history'],
        params: TenantParams,
        bodyContentType: 'multipart/form-data',
        body: z.object({ file: z.string().openapi({ format: 'binary' }) }).openapi('SoilReportRequest'),
        success: { status: 200, description: 'The samples, none of them saved.', schema: SoilReportResultSchema },
        extraResponses: codedErrorResponses({
            400: '`FILE_EMPTY`, `FILE_TOO_LARGE`, `FILE_TYPE_NOT_ALLOWED` (by what the bytes are), or `INVALID_BODY` when there is no `file`.',
            411: UPLOAD_LENGTH_REQUIRED_411,
            413: `${UPLOAD_BODY_LIMIT_413} \`SOIL_REPORT_TOO_MANY_PAGES\` — a PDF of more than 5 pages.`,
            422: '`SOIL_REPORT_NOT_RECOGNISED` — no soil values could be read from it. Ask for a clearer photo.',
            503: '`SOIL_REPORT_UNAVAILABLE` — this installation has no AI to read with.',
        }),
    });
}
