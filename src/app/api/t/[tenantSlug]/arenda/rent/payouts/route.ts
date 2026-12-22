/**
 * Rent paid out per person for a season (#3636; owner, 2026-12-22).
 *
 * GET ?year=2026&ownerId=… — the season's payouts, one person's when asked.
 * POST — record one. The server prices produce paid in money and numbers the
 * receipt; neither is accepted from the client. An `Idempotency-Key` makes a
 * retry return the payout already recorded. Authorised by
 * `assertCanRead` / `assertCanWrite` inside the usecases.
 */
import { NextRequest } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { RentPayoutSchema } from '@/app-layer/schemas/land-rent.schemas';
import { listRentPayouts, recordRentPayout } from '@/app-layer/usecases/rent-payouts';
import { withApiErrorHandling } from '@/lib/errors/api';
import { withValidatedBody } from '@/lib/validation/route';
import { jsonResponse } from '@/lib/api-response';
import { codedBadRequest } from '@/lib/errors/types';
import { readRentSeasonYear } from '@/lib/arenda/rent-query';

type Ctx = { params: Promise<{ tenantSlug: string }> };

function readIdempotencyKey(req: NextRequest): string | null {
    const raw = req.headers.get('Idempotency-Key');
    if (raw === null) return null;
    if (raw.length > 128 || !/^[A-Za-z0-9_-]+$/.test(raw)) {
        throw codedBadRequest('IDEMPOTENCY_KEY_INVALID', 'That request key is not valid.');
    }
    return raw;
}

export const GET = withApiErrorHandling(async (req: NextRequest, { params }: Ctx) => {
    const ctx = await getTenantCtx(await params, req);
    const search = req.nextUrl.searchParams;
    const payouts = await listRentPayouts(ctx, {
        seasonYear: readRentSeasonYear(search),
        ownerId: search.get('ownerId') || undefined,
    });
    return jsonResponse({ payouts }, { headers: { 'Cache-Control': 'private, no-store' } });
});

export const POST = withApiErrorHandling(
    withValidatedBody(RentPayoutSchema, async (req, { params }: Ctx, body) => {
        const ctx = await getTenantCtx(await params, req);
        return jsonResponse(await recordRentPayout(ctx, body, readIdempotencyKey(req)), { status: 201 });
    }),
);
