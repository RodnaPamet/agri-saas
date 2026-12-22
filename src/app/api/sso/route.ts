import { NextRequest } from 'next/server';
import { getLegacyCtx } from '@/app-layer/context';
import {
    getTenantSsoConfig,
    upsertTenantSsoConfig,
    deleteTenantSsoConfig,
    toggleTenantSso,
    setTenantSsoEnforced,
    verifyTenantSsoDomains,
} from '@/app-layer/usecases/sso';
import { UpsertSsoConfigInput } from '@/app-layer/schemas/sso-config.schemas';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';
import { assertTenantSsoEnabled } from '@/lib/auth/tenant-sso-availability';

/**
 * GET /api/sso — list all SSO providers for the tenant (ADMIN only)
 */
export const GET = withApiErrorHandling(async (req: NextRequest) => {
    await assertTenantSsoEnabled();
    const ctx = await getLegacyCtx(req);
    return jsonResponse(await getTenantSsoConfig(ctx));
});

/**
 * POST /api/sso — create or update an SSO provider (ADMIN only)
 */
export const POST = withApiErrorHandling(async (req: NextRequest) => {
    await assertTenantSsoEnabled();
    const ctx = await getLegacyCtx(req);
    const body = await req.json();
    const parsed = UpsertSsoConfigInput.parse(body);
    const provider = await upsertTenantSsoConfig(ctx, parsed);
    return jsonResponse(provider, { status: body.id ? 200 : 201 });
});

/**
 * PATCH /api/sso — toggle enable/enforce, or check the email domains' DNS records (ADMIN only)
 * Body: { id: string, action: 'enable' | 'disable' | 'enforce' | 'unenforce' | 'verify-domains' }
 */
export const PATCH = withApiErrorHandling(async (req: NextRequest) => {
    await assertTenantSsoEnabled();
    const ctx = await getLegacyCtx(req);
    const { id, action } = await req.json() as { id: string; action: string };

    let result;
    switch (action) {
        case 'enable':
            result = await toggleTenantSso(ctx, id, true);
            break;
        case 'disable':
            result = await toggleTenantSso(ctx, id, false);
            break;
        case 'enforce':
            result = await setTenantSsoEnforced(ctx, id, true);
            break;
        case 'unenforce':
            result = await setTenantSsoEnforced(ctx, id, false);
            break;
        case 'verify-domains':
            result = await verifyTenantSsoDomains(ctx, id);
            break;
        default:
            return jsonResponse({ error: 'Invalid action' }, { status: 400 });
    }
    return jsonResponse(result);
});

/**
 * DELETE /api/sso — delete an SSO provider (ADMIN only)
 * Body: { id: string }
 */
export const DELETE = withApiErrorHandling(async (req: NextRequest) => {
    await assertTenantSsoEnabled();
    const ctx = await getLegacyCtx(req);
    const { id } = await req.json() as { id: string };
    await deleteTenantSsoConfig(ctx, id);
    return jsonResponse({ ok: true });
});
