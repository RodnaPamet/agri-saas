/**
 * GET /api/t/{tenantSlug}/dashboard/home — the two person blocks on the farm
 * dashboard («Табло»), in ONE read for the web and iOS (P10.4, owner rulings
 * 2026-12-21 and 2026-12-22). See `getHomeBlocks` for what each block is and how it is gated.
 *
 * ## Two contexts
 *
 * The tenant context comes first and is the authorisation: the route lives
 * under the farm and `requirePermission`-free like its `dashboard/ag` sibling,
 * because every block asserts its own read. The PERSON context is resolved
 * beside it for both blocks (direct messages, channels),
 * whose policies key on `app.user_id`. An API key is not a person, so for one
 * the person blocks are `off` rather than the whole read refused.
 *
 * ## `no-store`
 *
 * The DM block carries message text from another person, which the inbox
 * route also serves `no-store`. The path is not in `PERSISTABLE_PATHS`, so
 * the web's persistent SWR cache keeps it in memory only.
 */
import type { NextRequest } from 'next/server';
import { getTenantCtx, getUserCtx } from '@/app-layer/context';
import type { UserContext } from '@/app-layer/types';
import { getHomeBlocks } from '@/app-layer/usecases/home-blocks';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';

async function personOrNull(req: NextRequest): Promise<UserContext | null> {
    try {
        // `account`, not `social`: the operator refusal belongs to the Edge
        // for this path, and a person who is an operator on ANOTHER farm must
        // not lose this farm's dashboard to it.
        return await getUserCtx(req, { surface: 'account' });
    } catch (err) {
        if ((err as { code?: string })?.code === 'API_KEY_NOT_PERSON_SCOPED') return null;
        throw err;
    }
}

export const GET = withApiErrorHandling(
    async (req: NextRequest, { params: paramsPromise }: { params: Promise<{ tenantSlug: string }> }) => {
        const params = await paramsPromise;
        const ctx = await getTenantCtx(params, req);
        const person = await personOrNull(req);
        const payload = await getHomeBlocks(ctx, person);
        return jsonResponse(payload, { headers: { 'Cache-Control': 'no-store' } });
    },
);
