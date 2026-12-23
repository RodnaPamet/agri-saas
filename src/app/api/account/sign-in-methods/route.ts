/** `GET /api/account/sign-in-methods` — how this person signs in (#3741). */
import type { NextRequest } from 'next/server';

import { getUserCtx } from '@/app-layer/context';
import { listSignInMethods } from '@/app-layer/usecases/sign-in-methods';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';

export const runtime = 'nodejs';

export const GET = withApiErrorHandling(async (req: NextRequest) => {
    const ctx = await getUserCtx(req);
    return jsonResponse(await listSignInMethods(ctx), { headers: { 'Cache-Control': 'no-store' } });
});
