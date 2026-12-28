/**
 * GET /api/account/deletion/farms — the farms that would be left without an
 * owner if the caller deleted their account (owner decision 2026-12-22), and
 * the organisations that would be left without an administrator (#3797).
 *
 * Person-scoped: no farm slug, and only the caller's OWN active OWNER
 * and ORG_ADMIN memberships are read. A read, so the 30-day deletion freeze does not touch
 * it, and the deletion screen can show it to a person who signed back in to
 * finish a handover they skipped.
 */
import type { NextRequest } from 'next/server';

import { getUserCtx } from '@/app-layer/context';
import { listOrgsLeftWithoutAdmin } from '@/app-layer/usecases/sole-admin-handover';
import { listFarmsLeftWithoutOwner } from '@/app-layer/usecases/sole-owner-handover';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';

export const runtime = 'nodejs';

export const GET = withApiErrorHandling(async (req: NextRequest) => {
    const ctx = await getUserCtx(req);
    const [farms, organizations] = await Promise.all([listFarmsLeftWithoutOwner(ctx), listOrgsLeftWithoutAdmin(ctx)]);
    return jsonResponse({ farms, organizations }, { headers: { 'Cache-Control': 'no-store' } });
});
