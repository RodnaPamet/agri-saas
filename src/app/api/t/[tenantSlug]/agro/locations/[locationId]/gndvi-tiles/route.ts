import { NextRequest } from 'next/server';
import { handleIndexTiles } from '@/lib/agro/index-tiles-handler';
import { withApiErrorHandling } from '@/lib/errors/api';

/**
 * GNDVI map layer (Agro-intel) — tenant + location scoped, authenticated.
 *
 * Our own cloud-masked Sentinel-2 GNDVI composite for the block's fields
 * (#3595); the shared `handleIndexTiles` answers its signed tile URL. See
 * `@/lib/agro/index-tiles-handler` for the response contract.
 */
export const GET = withApiErrorHandling(
    async (req: NextRequest, { params }: { params: Promise<{ tenantSlug: string; locationId: string }> }) =>
        handleIndexTiles('gndvi', req, params),
);
