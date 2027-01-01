/**
 * Beekeepers' notices prepared for ЕПОРД (БАБХ, epord.bfsa.bg) — #3620.
 */
import { z } from '@/lib/openapi/zod';
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { codedErrorResponses, op } from './helpers';
import { EpordNoticeInputSchema, MarkEpordBlockSchema } from '@/app-layer/schemas/epord-notice.schemas';

const TenantParams = z.object({
    tenantSlug: z.string().openapi({ param: { name: 'tenantSlug', in: 'path' }, example: 'acme' }),
});
const NoticeParams = TenantParams.extend({
    noticeId: z.string().openapi({ param: { name: 'noticeId', in: 'path' } }),
});
const BlockParams = NoticeParams.extend({
    blockId: z.string().openapi({ param: { name: 'blockId', in: 'path' }, description: 'The ФБ number, e.g. 20898-149-1.' }),
});

const Product = z.object({
    productName: z.string(),
    pppRegistrationNo: z.string().nullable(),
    dosePerDka: z.number().openapi({ description: 'Dose per decare, as ЕПОРД\'s «Доза на декар».' }),
    doseUnit: z.string().nullable(),
});

const Window = z
    .object({
        state: z.enum(['open', 'tooEarly', 'tooLate']).openapi({
            description:
                'ЕПОРД takes a notice from 15 days to 72 hours before the start. `tooEarly`: prepare now, submit from '
                + '`opensAt`. `tooLate`: ЕПОРД will refuse it.',
        }),
        opensAt: z.string().datetime(),
        closesAt: z.string().datetime(),
    })
    .openapi('EpordWindow');

const Block = z.object({
    blockId: z.string().openapi({ description: 'The ФБ number as ЕПОРД\'s map labels it.' }),
    areaDka: z.number().openapi({ description: 'The chosen parcels\' part inside this ФБ, decares, two decimals.' }),
    crops: z.array(z.string()).openapi({ description: 'The parcels\' crops, as the farm names them; empty when none is set.' }),
    parcels: z.array(z.object({ id: z.string(), name: z.string() })),
});

const Preview = z
    .object({
        window: Window,
        timeProblem: z.enum(['notWholeHours', 'endNotAfterStart', 'tooLong']).nullable(),
        blocks: z.array(Block),
        unplaced: z.array(z.object({ id: z.string(), name: z.string() })).openapi({
            description: 'Chosen parcels with no outline: they cannot be placed in a ФБ.',
        }),
        outsideBlocks: z.array(z.object({ id: z.string(), name: z.string() })).openapi({
            description: 'Chosen parcels with an outline that lie in no ФБ. Empty while `blocksUnavailable`, when nobody can say.',
        }),
        blocksUnavailable: z.boolean().openapi({
            description: 'МЗХ did not answer for some parcels: the blocks are not all of them, and creating the notice is refused with EPORD_BLOCKS_UNAVAILABLE.',
        }),
        products: z.array(Product),
        insecticideHours: z.object({ sunset: z.string(), unverified: z.boolean() }).nullable().openapi({
            description: 'Not null when part of the time lies between 10:00 and `sunset` («16:58», the farm\'s clock). Insecticides may then be sprayed from the ground only when no registered apiary and no public area lies within 3 km (Наредба № 13/2016, чл. 4). Agrent knows neither, nor whether a product is an insecticide: say the rule, block nothing. Every chosen field is checked and `sunset` is the latest among them. `unverified`: a field has no outline, and `sunset` is then the latest in the country, so say that its own is not known.',
        }),
        epordUrl: z.string(),
    })
    .openapi('EpordNoticePreview');

const Notice = z
    .object({
        id: z.string(),
        startAt: z.string().datetime(),
        endAt: z.string().datetime(),
        window: Window,
        products: z.array(Product),
        blocks: z.array(Block.extend({
            submittedAt: z.string().datetime().nullable().openapi({ description: 'When the farmer marked it «Подадено в ЕПОРД».' }),
        })),
        createdAt: z.string().datetime(),
        epordUrl: z.string(),
    })
    .openapi('EpordNotice');

const COMMON = 'Agrent PREPARES the notice and the farmer submits it in ЕПОРД themselves (owner 2026-12-19); '
    + 'nothing here holds an ЕПОРД password or posts there. ЕПОРД takes one notice per physical block (ФБ), so the '
    + 'parcels are split by the МЗХ blocks they fall in.';

const INPUT_400 = 'INVALID_JSON, INVALID_BODY, EPORD_TIME_INVALID (not dates and times; on create also not whole hours, '
    + 'an end not after the start, or over 24 hours — `params.problem`), EPORD_PARCELS_INVALID (1–50 parcels), '
    + 'EPORD_PRODUCT_REQUIRED (a product with no name).';

export function registerEpordNoticePaths(registry: OpenAPIRegistry): void {
    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/agro/epord-notices/preview',
        operationId: 'previewEpordNotice',
        summary: 'What a beekeepers\' notice would hold, per ФБ',
        description: `${COMMON} Nothing is stored. A POST because the parcels and products do not fit a query string.`,
        tags: ['Agro'],
        params: TenantParams,
        body: EpordNoticeInputSchema,
        extraResponses: codedErrorResponses({ 400: INPUT_400, 404: 'EPORD_PARCEL_NOT_FOUND.' }),
        success: { status: 200, description: 'The notice as it would be.', schema: Preview },
    });
    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/agro/epord-notices',
        operationId: 'createEpordNotice',
        createsOnce: true,
        summary: 'Prepare and keep a beekeepers\' notice',
        description: `${COMMON} Refused when ЕПОРД would refuse it; a start more than 15 days out is kept, to be submitted from \`window.opensAt\`.`,
        tags: ['Agro'],
        params: TenantParams,
        body: EpordNoticeInputSchema,
        extraResponses: codedErrorResponses({
            400: `${INPUT_400} EPORD_TOO_LATE (the start is within 72 hours — \`params.closesAt\`).`,
            404: 'EPORD_PARCEL_NOT_FOUND.',
            422: 'EPORD_NO_BLOCKS (no chosen parcel lies in a ФБ), EPORD_BLOCKS_UNAVAILABLE (МЗХ did not answer for every chosen parcel; try again).',
        }),
        success: { status: 201, description: 'The notice.', schema: Notice },
    });
    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/agro/epord-notices',
        operationId: 'listEpordNotices',
        summary: 'The farm\'s beekeepers\' notices',
        description: 'From 30 days ago on, soonest first, at most 50.',
        tags: ['Agro'],
        params: TenantParams,
        success: { status: 200, description: 'The notices.', schema: z.object({ notices: z.array(Notice) }) },
    });
    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/agro/epord-notices/{noticeId}',
        operationId: 'getEpordNotice',
        summary: 'One beekeepers\' notice',
        tags: ['Agro'],
        params: NoticeParams,
        extraResponses: codedErrorResponses({ 404: 'EPORD_NOTICE_NOT_FOUND.' }),
        success: { status: 200, description: 'The notice.', schema: Notice },
    });
    op(registry, {
        method: 'delete',
        path: '/api/t/{tenantSlug}/agro/epord-notices/{noticeId}',
        operationId: 'deleteEpordNotice',
        summary: 'Delete a beekeepers\' notice',
        description: 'Agrent\'s prepared copy only; a notice submitted in ЕПОРД is cancelled there, by the farmer.',
        tags: ['Agro'],
        params: NoticeParams,
        extraResponses: codedErrorResponses({ 404: 'EPORD_NOTICE_NOT_FOUND.' }),
        success: { status: 200, description: 'Deleted.', schema: z.object({ id: z.string() }) },
    });
    op(registry, {
        method: 'patch',
        path: '/api/t/{tenantSlug}/agro/epord-notices/{noticeId}/blocks/{blockId}',
        operationId: 'markEpordBlockSubmitted',
        summary: 'Mark one ФБ «Подадено в ЕПОРД», or take the mark back',
        description: 'The farmer\'s own statement that they submitted it — Agrent cannot see ЕПОРД.',
        tags: ['Agro'],
        params: BlockParams,
        body: MarkEpordBlockSchema,
        extraResponses: codedErrorResponses({
            400: 'INVALID_JSON, INVALID_BODY.',
            404: 'EPORD_NOTICE_NOT_FOUND, EPORD_BLOCK_NOT_FOUND.',
        }),
        success: { status: 200, description: 'The notice.', schema: Notice },
    });
}
