import { NextRequest } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { withApiErrorHandling } from '@/lib/errors/api';
import { assertNotPastDueRestricted } from '@/lib/billing/entitlements';
import { jsonWithETag } from '@/lib/http/etag';
import { getPricesToday } from '@/app-layer/usecases/prices-today';
import { TrendTodayQuerySchema } from '@/app-layer/schemas/trends.schemas';
import { resolveReaderLocale } from '@/app-layer/usecases/reader-locale';

/**
 * GET /api/t/[tenantSlug]/trends/today?commodity=
 *
 * The «Цени днес» strip above a channel feed. A TRENDS read rather than a
 * channel read, deliberately: the data is the same market data «Тенденции»
 * shows, so it carries the same tenant gate and the same PAST_DUE `trends`
 * restriction (#1325) as `/trends/prices` — a channel route under
 * `/api/social/` has no tenant to test, and would quietly hand prices to a
 * farm whose market surfaces are closed. The client derives `commodity` from
 * the channel's `crop:` / `input:` key, which it already holds.
 */
export const GET = withApiErrorHandling(
    async (
        req: NextRequest,
        { params: paramsPromise }: { params: Promise<{ tenantSlug: string }> },
    ) => {
        const params = await paramsPromise;
        const ctx = await getTenantCtx(params, req);
        await assertNotPastDueRestricted(ctx, 'trends');
        const locale = await resolveReaderLocale(ctx);
        const query = TrendTodayQuerySchema.parse(
            Object.fromEntries(req.nextUrl.searchParams.entries()),
        );
        return jsonWithETag(req, await getPricesToday(query.commodity, locale));
    },
);
