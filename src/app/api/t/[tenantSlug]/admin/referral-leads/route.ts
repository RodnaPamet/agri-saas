import { NextRequest } from 'next/server';

import { listReferralLeads } from '@/app-layer/usecases/referral-leads';
import { jsonResponse } from '@/lib/api-response';
import { assertPlatformSupport } from '@/lib/auth/platform-support';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';

/**
 * «Заявки за обаждане» — P10.5 §1b. The platform console's list of would-be farm
 * owners who followed an invitation and asked to be contacted about an
 * access key.
 *
 * Two gates, the agri-events reason: `admin.manage` is every farm admin's
 * floor, and `ReferralLead` is tenantless — strangers' phone numbers — so
 * `assertPlatformSupport` 404s it everywhere but the platform tenant.
 */
export const GET = withApiErrorHandling(
    requirePermission('admin.manage', async (_req: NextRequest, _args, ctx) => {
        assertPlatformSupport(ctx);
        return jsonResponse(await listReferralLeads(ctx));
    }),
);

export const runtime = 'nodejs';
