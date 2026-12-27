/** Which form a file attached in the conversation belongs to (#3898; agrent-ios#911 reads this). */
import { z } from '@/lib/openapi/zod';
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { FILE_KINDS } from '@/app-layer/ai/file-kind-reader';
import { codedErrorResponses, op, UPLOAD_BODY_LIMIT_413, UPLOAD_LENGTH_REQUIRED_411, UPLOAD_SERVER_BUSY_503 } from './helpers';

const TenantParams = z.object({
    tenantSlug: z.string().openapi({ param: { name: 'tenantSlug', in: 'path' }, example: 'acme' }),
});

const FILE_FORMS = FILE_KINDS.filter((kind) => kind !== 'unsure');

export const FileKindAnswerSchema = z
    .object({
        kind: z.enum([...FILE_KINDS]).openapi({
            description:
                '`invoice` — `POST grain/costs/invoice-scan`. `delivery` — `POST inventory/note-scan`. `soil` — `POST agro/soil-report-scan`, for a parcel the person chooses. `plant` — `POST photo-hint`. `document` — `POST documents`. '
                + '`unsure` — ask the person, with a button for each of `opens`. A client that meets a word it does not '
                + 'know treats it as `unsure`.',
        }),
        opens: z.array(z.enum(FILE_FORMS as [string, ...string[]])).openapi({
            description: 'The forms this person has for this file. `kind` is always one of them, or `unsure`.',
        }),
    })
    .openapi('FileKindAnswer');

export function registerFileKindPaths(registry: OpenAPIRegistry): void {
    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/assistant/file-kind',
        operationId: 'recogniseAttachedFile',
        summary: 'Say which form an attached photo or PDF belongs to',
        description:
            'Send ONE photo (JPEG, PNG, WebP) or PDF, at most 10 MB, and what the person wrote with it. The client opens the '
            + 'form the answer names and sends the file again there: nothing is saved by this call.\n\n'
            + '**Nothing is stored,** and nothing read from the file is returned or enters the conversation. The file is '
            + 'AV-scanned, stripped of its metadata (GPS included), shown to the AI once and dropped.\n\n'
            + 'Other files need no question: KML, KMZ, GeoJSON and a zipped shapefile are field boundaries, a spreadsheet '
            + 'or a text document goes to «Документи».\n\n'
            + 'Any refusal or failure means the same to a client: ask the person. Gated as the assistant is: the '
            + '`assistant.enabled` flag, the AI consent (403 `AI_CONSENT_REQUIRED`), the farm\'s AI budget, and 30 requests per '
            + 'hour per caller. API keys are refused.',
        tags: ['Assistant'],
        params: TenantParams,
        bodyContentType: 'multipart/form-data',
        body: z
            .object({
                file: z.string().openapi({ format: 'binary' }),
                words: z.string().optional().openapi({ description: 'The person\'s own words, at most 500 characters are read.' }),
            })
            .openapi('FileKindRequest'),
        success: { status: 200, description: 'The kind, and the forms there are.', schema: FileKindAnswerSchema },
        extraResponses: codedErrorResponses({
            400: '`FILE_EMPTY`, `FILE_TOO_LARGE`, `FILE_TYPE_NOT_ALLOWED` (by what the bytes are), `IMAGE_ANIMATED_NOT_ALLOWED`, or `INVALID_BODY` when there is no `file`.',
            411: UPLOAD_LENGTH_REQUIRED_411,
            413: UPLOAD_BODY_LIMIT_413,
            503: UPLOAD_SERVER_BUSY_503,
        }),
    });
}
