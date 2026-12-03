import { NextRequest } from 'next/server';
import { requirePermission } from '@/lib/security/permission-middleware';
import { getEntraProvider, upsertEntraProvider } from '@/app-layer/usecases/entra-provider';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';

/**
 * EI-1 — tenant Entra-ID provider configuration.
 * Gated by `admin.manage`; denials audit as AUTHZ_DENIED (Epic C.1).
 */

/**
 * GET — current Entra provider config, returned VERBATIM.
 *
 * This said "no secrets stored, but masked for parity" until #3080. The first
 * half is right and the second was not — `configJson` is passed straight
 * through. That is correct today because the config holds no secret (see
 * `EntraProviderConfigSchema`); it stops being correct the moment one is
 * added, so mask then rather than believing this already does.
 */
export const GET = withApiErrorHandling(
    requirePermission('admin.manage', async (_req: NextRequest, _routeArgs, ctx) => {
        const provider = await getEntraProvider(ctx);
        if (!provider) return jsonResponse(null);
        return jsonResponse({
            id: provider.id,
            isEnabled: provider.isEnabled,
            config: provider.configJson,
        });
    }),
);

/** POST — create/update the Entra provider from the wizard. */
export const POST = withApiErrorHandling(
    requirePermission('admin.manage', async (req: NextRequest, _routeArgs, ctx) => {
        const body = await req.json();
        const result = await upsertEntraProvider(ctx, body);
        return jsonResponse(result, { status: 201 });
    }),
);
