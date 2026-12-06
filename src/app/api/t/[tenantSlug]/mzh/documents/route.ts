import { NextRequest } from 'next/server';

import { getTenantCtx } from '@/app-layer/context';
import {
    MZH_DOCUMENTS_DEFAULT_LIMIT,
    MZH_DOCUMENTS_MAX_LIMIT,
} from '@/app-layer/schemas/mzh-documents.schemas';
import { listMzhDocuments } from '@/app-layer/usecases/mzh-documents';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonWithETag } from '@/lib/http/etag';
import { parseLimitParam } from '@/lib/validation/query-params';

/**
 * GET /api/t/[tenantSlug]/mzh/documents?limit=1..100[&archive=1]
 *
 * Newly published МЗХ documents for the phone's «Начало» (#3308): newest
 * first, baseline rows excluded, each with its series' Bulgarian name and the
 * one-line summary the discovery job stored. The shape is a contract the
 * phone was built against in parallel — see `MzhDocumentsResponseSchema`.
 *
 * Any member of the farm may read it: it is national reference data, so the
 * tenant in the path authenticates the caller and scopes nothing. No feature
 * flag, and no past-due gate — that gate withholds the market surfaces and new
 * records (#1325), and a ministry's publications are neither.
 *
 * `archive=1` adds the baseline rows after the new ones (#3398): the «МЗХ»
 * page's back catalogue. Anything else, or nothing, is new documents only.
 *
 * `limit` outside 1..100 is a coded 400 `INVALID_LIMIT`, deliberately NOT the
 * shared parser's default clamp: the contract states a range. Resolved AFTER
 * the caller, so an anonymous request is a 401 whatever its query says.
 *
 * Weak ETag + `If-None-Match` → 304: the feed changes once a day at most, and
 * «Начало» revalidates on every open over rural LTE.
 */
export const GET = withApiErrorHandling(
    async (
        req: NextRequest,
        { params: paramsPromise }: { params: Promise<{ tenantSlug: string }> },
    ) => {
        const params = await paramsPromise;
        const ctx = await getTenantCtx(params, req);

        const limit =
            parseLimitParam(req.nextUrl.searchParams.get('limit'), {
                max: MZH_DOCUMENTS_MAX_LIMIT,
                aboveMax: 'refuse',
            }) ?? MZH_DOCUMENTS_DEFAULT_LIMIT;

        const archive = req.nextUrl.searchParams.get('archive') === '1';
        return jsonWithETag(req, await listMzhDocuments(ctx, limit, { archive }));
    },
);
