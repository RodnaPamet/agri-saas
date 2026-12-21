import { NextRequest } from 'next/server';

import { deleteReferralLead, markReferralLeadContacted } from '@/app-layer/usecases/referral-leads';
import { jsonResponse } from '@/lib/api-response';
import { assertPlatformSupport } from '@/lib/auth/platform-support';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';

/**
 * One referral lead (P10.5 §1b): mark it contacted, or delete it once dealt
 * with. Same two gates as the list.
 */
export const PATCH = withApiErrorHandling(
    requirePermission<{ tenantSlug: string; leadId: string }>(
        'admin.manage',
        async (_req: NextRequest, { params }, ctx) => {
            assertPlatformSupport(ctx);
            await markReferralLeadContacted(ctx, params.leadId);
            return jsonResponse({ id: params.leadId });
        },
    ),
);

export const DELETE = withApiErrorHandling(
    requirePermission<{ tenantSlug: string; leadId: string }>(
        'admin.manage',
        async (_req: NextRequest, { params }, ctx) => {
            assertPlatformSupport(ctx);
            await deleteReferralLead(ctx, params.leadId);
            return jsonResponse({ id: params.leadId });
        },
    ),
);

export const runtime = 'nodejs';
