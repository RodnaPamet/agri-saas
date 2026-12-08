/**
 * POST — revoke one unspent access key (#3463). Platform superuser only.
 *
 * 404 `ACCESS_KEY_NOT_FOUND` for no such key; 409 `ACCESS_KEY_SPENT` for one
 * already used (revoking it would change nothing: the account it let in stays
 * in). Revoking a revoked key is a 200.
 */
import { NextRequest } from 'next/server';

import { requirePermission } from '@/lib/security/permission-middleware';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';
import { assertPlatformSupport } from '@/lib/auth/platform-support';
import { codedConflict, codedNotFound } from '@/lib/errors/types';
import { revokeAccessKey } from '@/app-layer/usecases/access-keys';

export const POST = withApiErrorHandling(
    requirePermission<{ tenantSlug: string; id: string }>('admin.manage', async (_req: NextRequest, { params }, ctx) => {
        assertPlatformSupport(ctx);
        const { id } = params;
        const outcome = await revokeAccessKey({ id, actorUserId: ctx.userId });
        if (outcome === 'not_found') throw codedNotFound('ACCESS_KEY_NOT_FOUND', 'Access key not found');
        if (outcome === 'spent') throw codedConflict('ACCESS_KEY_SPENT', 'A used key cannot be revoked');
        return jsonResponse({ ok: true });
    }),
);

export const runtime = 'nodejs';
