/**
 * GET /api/t/[tenantSlug]/cadastre/parcels/config
 *
 * Feature-availability probe for the Bulgarian cadastre VECTOR parcels
 * overlay. Returns ONLY a boolean — never a URL, which is server-only. The
 * client uses it to decide whether the cadastre toggle should drive the vector
 * overlay (preferred) vs the raster WMS path; when `configured:false` the
 * vector overlay is unavailable.
 *
 * It reads the КАИС OpenData switch since #3325, not `CADASTRE_PARCELS_URL`.
 * The overlay's source moved, and this boolean is exactly the thing that said
 * `configured: true` for weeks while the АГКК layer answered 403 to every
 * query — a probe reporting an upstream the route no longer calls is worse
 * than no probe, because the client believes it.
 *
 *   → { configured: boolean }
 */
import { NextRequest } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { withApiErrorHandling } from '@/lib/errors/api';
import { isCadastreLookupConfigured } from '@/app-layer/usecases/cadastre-lookup';
import { jsonResponse } from '@/lib/api-response';

export const GET = withApiErrorHandling(
    async (req: NextRequest, { params: paramsPromise }: { params: Promise<{ tenantSlug: string }> }) => {
        const params = await paramsPromise;
        // Auth + tenant-access gate (the boolean is tenant-agnostic, but the
        // route lives under the tenant tree so it must pass the same gate).
        await getTenantCtx(params, req);
        return jsonResponse({ configured: isCadastreLookupConfigured() });
    },
);
