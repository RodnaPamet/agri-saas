/**
 * GET …/arenda/art70?year=2027 — what «Заявление по чл. 70» would say for the
 * farming year that begins on 1 October 2027, and what it would leave empty
 * (#3636). Dark until `arenda.art70` is on: the owner sees a sample first.
 */
import { NextRequest } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { getArt70Data } from '@/app-layer/usecases/art70';
import { upcomingFarmingYear } from '@/lib/arenda/art70';
import { readRentSeasonYear } from '@/lib/arenda/rent-query';
import { farmToday } from '@/lib/calendar-day-key';
import { assertFeatureEnabled } from '@/lib/feature-flags';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';

type Ctx = { params: Promise<{ tenantSlug: string }> };

export const GET = withApiErrorHandling(async (req: NextRequest, { params }: Ctx) => {
    const ctx = await getTenantCtx(await params, req);
    await assertFeatureEnabled('arenda.art70', ctx.userId);
    const search = req.nextUrl.searchParams;
    const year = search.has('year') ? readRentSeasonYear(search) : upcomingFarmingYear(farmToday());
    // The lessors are third parties.
    return jsonResponse(await getArt70Data(ctx, year), { headers: { 'Cache-Control': 'private, no-store' } });
});
