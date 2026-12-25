import { NextRequest } from 'next/server';

import { SubmitFarmUrnSchema } from '@/app-layer/schemas/farm-profile.schemas';
import { submitFarmUrn } from '@/app-layer/usecases/farm-identity-claim';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';
import { EMAIL_DISPATCH_LIMIT } from '@/lib/security/rate-limit';

/**
 * Submit the farm's УРН; staff compare it with a document before it counts.
 *
 * On the email tier because a new number sends the submitter an email.
 */
export const POST = withApiErrorHandling(
    requirePermission('admin.manage', async (req: NextRequest, _routeArgs, ctx) => {
        const body = SubmitFarmUrnSchema.parse(await req.json());
        return jsonResponse(await submitFarmUrn(ctx, body), { status: 201 });
    }),
    { rateLimit: { config: EMAIL_DISPATCH_LIMIT, scope: 'farm-urn-submit' } },
);
