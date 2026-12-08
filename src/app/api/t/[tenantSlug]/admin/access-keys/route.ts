/**
 * «Ключове за достъп» (#3463): the platform superuser's list of access keys.
 *
 * GET lists every key; POST makes a batch. The `feature-flags` console's
 * door: `admin.manage` on the platform farm, `assertPlatformSupport` so no
 * other farm's admin reaches it.
 */
import { NextRequest } from 'next/server';

import { requirePermission } from '@/lib/security/permission-middleware';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';
import { assertPlatformSupport } from '@/lib/auth/platform-support';
import { GenerateAccessKeysBody } from '@/app-layer/schemas/access-keys.schemas';
import { generateAccessKeys, listAccessKeys } from '@/app-layer/usecases/access-keys';

export const GET = withApiErrorHandling(
    requirePermission('admin.manage', async (_req: NextRequest, _routeArgs, ctx) => {
        assertPlatformSupport(ctx);
        return jsonResponse({ keys: await listAccessKeys() });
    }),
);

export const POST = withApiErrorHandling(
    requirePermission('admin.manage', async (req: NextRequest, _routeArgs, ctx) => {
        assertPlatformSupport(ctx);
        const body = GenerateAccessKeysBody.parse(await req.json());
        const keys = await generateAccessKeys({
            count: body.count,
            note: body.note ?? null,
            actorUserId: ctx.userId,
        });
        return jsonResponse({ keys }, { status: 201 });
    }),
);

export const runtime = 'nodejs';
