import { NextRequest } from 'next/server';
import { z } from 'zod';
import { requirePermission } from '@/lib/security/permission-middleware';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';
import { badRequest } from '@/lib/errors/types';
import { WARNING_KINDS } from '@/app-layer/ai/warning-explainer';
import { requestWarningExplanation } from '@/app-layer/usecases/warning-explanation';
import { WARNING_EXPLANATION_LIMIT } from '@/lib/security/rate-limit-middleware';
import { assertAiConsent } from '@/lib/legal/ai-consent';

const WarningExplanationBody = z.object({ kind: z.enum(WARNING_KINDS) });

/**
 * POST /api/t/[tenantSlug]/locations/[id]/warning-explanation — «Обясни»
 * beside a block's warning (#3773). A paid model call per request, so the same
 * gates as `/knowledge/ask`: consent, `knowledge.view`, a tight rate limit.
 */
export const POST = withApiErrorHandling(
    requirePermission<{ tenantSlug: string; id: string }>('knowledge.view', async (req: NextRequest, { params }, ctx) => {
        // Before any work: this request sends the farm's data to the external
        // AI provider (App Store 5.1.2(i)). 403 AI_CONSENT_REQUIRED until agreed.
        await assertAiConsent(ctx.userId);
        const { id } = await params;
        const parsed = WarningExplanationBody.safeParse(await req.json().catch(() => ({})));
        if (!parsed.success) throw badRequest(parsed.error.issues[0]?.message ?? 'Invalid body');

        const explanation = await requestWarningExplanation(ctx, id, parsed.data.kind);
        return jsonResponse(explanation, { headers: { 'Cache-Control': 'no-store' } });
    }),
    { rateLimit: { config: WARNING_EXPLANATION_LIMIT, scope: 'warning-explanation' } },
);
