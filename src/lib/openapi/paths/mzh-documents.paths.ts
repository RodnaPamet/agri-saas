/**
 * МЗХ documents — the «Начало» feed of newly published ministry documents
 * (#3308).
 *
 * The schemas are imported from `@/app-layer/schemas/mzh-documents.schemas`,
 * the same objects the usecase's return type is inferred from, so the
 * documented shape and the served one are one declaration. That module is
 * prisma-free, which is what lets this sidecar import it (see `helpers.ts` on
 * why path specs cannot import route modules).
 */
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';

import { z } from '@/lib/openapi/zod';
import {
    MZH_DOCUMENTS_DEFAULT_LIMIT,
    MZH_DOCUMENTS_MAX_LIMIT,
    MzhDocumentsQuerySchema,
    MzhDocumentsResponseSchema,
    MzhKeyPointsResponseSchema,
} from '@/app-layer/schemas/mzh-documents.schemas';

import { codedErrorResponses, op } from './helpers';

const TenantParams = z.object({
    tenantSlug: z.string().openapi({ param: { name: 'tenantSlug', in: 'path' }, example: 'acme' }),
});

export function registerMzhDocumentPaths(registry: OpenAPIRegistry): void {
    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/mzh/documents/{id}/key-points',
        operationId: 'mzhDocumentKeyPoints',
        summary: '«Обобщи» — the key points of an МЗХ document',
        description:
            'Three to six short Bulgarian points about one document of the feed (owner, 2026-12-08, #3457): what it ' +
            'is, whom it concerns, deadlines, amounts and what a farmer has to do. Written by a model on the FIRST ' +
            'request for that document and kept, so every later request — from any farm — answers at once; the feed ' +
            'then carries them in `keyPoints`.' +
            '\n\nA POST because the first call writes. The first call reads the document and can take several ' +
            'seconds. `state` says how to read the answer; only `ok` carries points.' +
            '\n\nNational reference data, like the feed: the tenant in the path authenticates the caller and scopes ' +
            'nothing. A MECHANISATOR is refused at the Edge (`operator_scope`). An API key needs `mzh:write`.',
        tags: ['Agro'],
        params: TenantParams.extend({
            id: z.string().openapi({ param: { name: 'id', in: 'path' }, description: 'The document’s `id` from the feed.' }),
        }),
        extraResponses: codedErrorResponses({
            404: '`MZH_DOCUMENT_NOT_FOUND` — no document with that id.',
        }),
        success: { status: 200, description: 'The key points, or why there are none.', schema: MzhKeyPointsResponseSchema },
    });

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/mzh/documents',
        operationId: 'listMzhDocuments',
        summary: '«Начало» — documents МЗХ has newly published',
        description:
            'The newest documents that appeared on МЗХ’s watched listing pages — technology cards, the weekly ' +
            '«Оперативен анализ», the «Аграрен доклад», coupled-support orders and integrated-production guides — ' +
            'newest first, each with its series’ Bulgarian name and, once someone asked for them with «Обобщи», its ' +
            'key points (owner, 2026-12-08, #3457).' +
            '\n\n**Only what is NEW since watching began.** The first read of each listing recorded everything ' +
            'already on it as a baseline; those rows are never listed, so an empty `documents` before the first ' +
            'find is correct, not a failure. `?archive=1` lists them too, after the new ones, each marked ' +
            '`baseline: true` (#3398).' +
            '\n\n**National reference data.** Identical for every farm; the tenant in the path authenticates the ' +
            'caller and scopes nothing. Any member of the farm may read it — except a MECHANISATOR, whom the Edge ' +
            'confines to their own work screen on every farm route (`operator_scope`). An API key needs `mzh:read`.' +
            `\n\n**\`limit\` is a range, not a ceiling.** 1 to ${MZH_DOCUMENTS_MAX_LIMIT}, ` +
            `${MZH_DOCUMENTS_DEFAULT_LIMIT} when absent; anything else is a 400 rather than being clamped.` +
            '\n\nCarries a weak ETag; send `If-None-Match` and handle **304**. The list changes at most once a day.',
        tags: ['Agro'],
        params: TenantParams,
        query: MzhDocumentsQuerySchema,
        extraResponses: codedErrorResponses({
            400:
                '`INVALID_LIMIT` — `limit` is not a whole number from 1 to ' +
                `${MZH_DOCUMENTS_MAX_LIMIT}. \`params.reason\` says which: \`empty\`, \`not_an_integer\` ` +
                `(including 0 and negatives), or \`out_of_range\` with the ceiling in \`params.max\`. ` +
                '`message` is already in the reader’s language.',
        }),
        success: {
            status: 200,
            description: 'The documents, newest first. May be empty.',
            schema: MzhDocumentsResponseSchema,
        },
    });
}
