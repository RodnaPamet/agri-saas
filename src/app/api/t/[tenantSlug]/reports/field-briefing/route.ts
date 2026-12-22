/**
 * GET /api/t/[tenantSlug]/reports/field-briefing
 *
 * Returns the AI field-briefing read-model (the dashboard "Field briefing"
 * card that replaced the static season recap). Read-only — authorises via
 * `assertCanRead` inside `getFieldBriefing`, matching the other reports
 * routes (usecase-layer policy, not `requirePermission`).
 *
 * Node runtime + a generous duration: a cold (uncached) briefing runs
 * Earth Engine reduces + a Claude Haiku call. Successful results are cached
 * per tenant per day, so only the first load of the day pays that cost.
 */
import { NextRequest } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { getFieldBriefing } from '@/app-layer/usecases/satellite-briefing';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';
import { assertAiExtraDataConsent } from '@/lib/legal/ai-consent';

export const runtime = 'nodejs';
export const maxDuration = 60;

export const GET = withApiErrorHandling(
    async (req: NextRequest, { params: paramsPromise }: { params: Promise<{ tenantSlug: string }> }) => {
        const params = await paramsPromise;
        const ctx = await getTenantCtx(params, req);
        // Before any work. The briefing is made automatically when «Табло»
        // opens, from the farm's records, so it needs BOTH switches (owner
        // ruling 2026-12-22): 403 AI_CONSENT_REQUIRED without the first, 403
        // AI_EXTRA_DATA_CONSENT_REQUIRED without «Асистентът да вижда данните
        // на стопанството». Nothing is read or sent until both are on.
        await assertAiExtraDataConsent(ctx.userId);
        const payload = await getFieldBriefing(ctx);
        return jsonResponse(payload);
    },
);
