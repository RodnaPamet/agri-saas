/**
 * «Предположение на ИИ» — the on-demand photo hint (P10.8, OD28).
 *
 * Documented the day it lands because agrent-ios builds its camera flow
 * against it, and a contract with no schema is one a phone has to infer from
 * a sample response.
 */
import { z } from '@/lib/openapi/zod';
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { PHOTO_HINT_LIKELIHOODS, PHOTO_HINT_VERDICTS } from '@/app-layer/ai/photo-hint-reader';
import { codedErrorResponses, op, UPLOAD_BODY_LIMIT_413, UPLOAD_LENGTH_REQUIRED_411, UPLOAD_SERVER_BUSY_503 } from './helpers';

const TenantParams = z.object({
    tenantSlug: z.string().openapi({ param: { name: 'tenantSlug', in: 'path' }, example: 'acme' }),
});

export const PhotoHintSchema = z
    .object({
        verdict: z.enum([...PHOTO_HINT_VERDICTS]).openapi({
            description:
                '`hint` — something specific is visible and `possibleCauses` is non-empty. '
                + '`cannot_tell` — the photo is not enough (blurry, far, dark), OR the model gave no usable '
                + 'answer: an absent answer is reported as exactly that, never filled in. `not_a_crop` — no '
                + 'plant in the photo. All three are ordinary 200 outcomes, not errors.',
        }),
        observations: z.string().openapi({ description: 'What is visible, described rather than diagnosed. May be empty.' }),
        possibleCauses: z
            .array(
                z.object({
                    name: z.string(),
                    likelihood: z.enum([...PHOTO_HINT_LIKELIHOODS]).openapi({
                        description: '`likely` is the strongest word — there is no "certain".',
                    }),
                }),
            )
            .openapi({ description: 'At most three, most plausible first. Empty unless `verdict` is `hint`.' }),
        checks: z.array(z.string()).openapi({
            description: 'At most four things the farmer can CHECK. Never a treatment, product or dose.',
        }),
        reasonIfCannotTell: z.string().nullable().openapi({
            description: 'What would make the photo readable. Null when `verdict` is `hint`.',
        }),
        locale: z.string().openapi({ description: 'The language every string is written in — the caller\'s own (`bg` or `en`).' }),
        withheld: z.number().int().openapi({
            description:
                'Sentences the server removed because they carried a dose or a product mix. The hint never '
                + 'shows one; a client may say that something was withheld.',
        }),
    })
    .openapi('PhotoHint');

export function registerPhotoHintPaths(registry: OpenAPIRegistry): void {
    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/photo-hint',
        operationId: 'getPhotoHintAvailability',
        summary: 'Is the AI photo hint available here?',
        description:
            'Ask BEFORE offering the camera: `available: false` means this installation has no vision '
            + 'backend, and the client should say so rather than let the farmer take a photo that cannot '
            + 'be read. Behind the `ai.photo-hint` runtime flag (default off), which answers 404 when off.',
        tags: ['Knowledge'],
        params: TenantParams,
        success: {
            status: 200,
            description: 'Whether a vision backend is configured.',
            schema: z.object({ available: z.boolean() }).openapi('PhotoHintAvailability'),
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/photo-hint',
        operationId: 'requestPhotoHint',
        summary: 'Get an AI hint from one crop photo',
        description:
            'Send ONE photo (`photo`, JPEG/PNG/WebP, at most 8 MB) and receive a cautious hint, always to be '
            + 'shown under the label «Предположение на ИИ» / "AI suggestion". It is a suggestion — never a '
            + 'diagnosis, never a prescription, never a pesticide dose.\n\n'
            + '**Nothing is stored.** The photo is AV-scanned, stripped of its metadata (GPS included) and '
            + 'downscaled in memory, sent to the model, and dropped. The response is `no-store`. The only '
            + 'trace is the farm\'s AI spend ledger row (tokens and model).\n\n'
            + 'Gated on the `ai.photo-hint` runtime flag, the `knowledge.view` permission, the farm\'s AI '
            + 'budget (an unverified farm has none: `AI_BUDGET_REQUIRES_VERIFIED_FARM`), and **10 requests '
            + 'per hour** per caller.',
        tags: ['Knowledge'],
        params: TenantParams,
        bodyContentType: 'multipart/form-data',
        body: z
            .object({ photo: z.string().openapi({ format: 'binary' }) })
            .openapi('PhotoHintRequest'),
        success: {
            status: 200,
            description: 'The hint, in the caller\'s language. Every verdict is a 200.',
            schema: PhotoHintSchema,
        },
        extraResponses: codedErrorResponses({
            400: '`FILE_EMPTY`, `FILE_TOO_LARGE`, `FILE_TYPE_NOT_ALLOWED` (checked on what the bytes ARE), `IMAGE_ANIMATED_NOT_ALLOWED` (an animated or multi-page image — its metadata is not stripped frame by frame and would reach the AI provider), or `INVALID_BODY` when there is no `photo` file.',
            411: UPLOAD_LENGTH_REQUIRED_411,
            413: UPLOAD_BODY_LIMIT_413,
            503: 'PHOTO_HINT_UNAVAILABLE — no vision backend is configured on this installation. A statement about the deployment, not about the photo.\n\n'
                + UPLOAD_SERVER_BUSY_503,
        }),
    });
}
