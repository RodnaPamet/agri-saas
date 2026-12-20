/**
 * #2782 — decline the «Публикувайте стопанството си» prompt.
 *
 *   PUT /api/t/:slug/farm-brand/prompt   { "dismissed": true }
 *
 * Written by BOTH declines — skipping the last step of the `/start` wizard and
 * «Не сега» on the dashboard card — so a farm is prompted once (owner ruling
 * 2026-12-20). `PUT` because the body is the desired state and a retry on a
 * flaky connection must be harmless; the usecase keeps the first timestamp.
 *
 * The admin check lives in the usecase, like every other `farm-brand` write.
 */
import { NextRequest } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { dismissPublicProfilePrompt } from '@/app-layer/usecases/public-profile-prompt';
import { DismissPublicProfilePromptSchema } from '@/app-layer/schemas/farm-brand.schemas';
import { withValidatedBody } from '@/lib/validation/route';
import { withApiErrorHandling } from '@/lib/errors/api';
import { assertFeatureEnabled } from '@/lib/feature-flags';
import { jsonResponse } from '@/lib/api-response';

export const PUT = withApiErrorHandling(
    withValidatedBody(
        DismissPublicProfilePromptSchema,
        async (
            req: NextRequest,
            { params: paramsPromise }: { params: Promise<{ tenantSlug: string }> },
        ) => {
            const params = await paramsPromise;
            const ctx = await getTenantCtx(params, req);
            // A LITERAL, for `social-routes-flag-gated`: an operator holding the
            // flag console finds the gate by reading the route. 404 when off,
            // so a dark-launched surface is not advertised by its decline.
            await assertFeatureEnabled('social.public-profile', ctx.userId);
            return jsonResponse(await dismissPublicProfilePrompt(ctx));
        },
    ),
);
