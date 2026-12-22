/**
 * #2782 — the «Публикувайте стопанството си» prompt.
 *
 *   GET /api/t/:slug/farm-brand/prompt   → { "prompt": boolean }
 *   PUT /api/t/:slug/farm-brand/prompt   { "dismissed": true }
 *
 * GET answers whether THIS caller should be asked, for the native client
 * (P6.9, #2774), which had no way to read it — the web dashboard asks
 * `shouldPromptPublicProfile` server-side. It calls that SAME function rather
 * than restating the rule, so the two clients cannot disagree about who is
 * asked. It is NOT flag-gated with a 404: the rule already answers `false`
 * while `social.public-profile` is off, and "do not ask" is the true answer —
 * a 404 would make a client tell a dark surface apart from a declined one.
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
import {
    dismissPublicProfilePrompt,
    shouldPromptPublicProfile,
} from '@/app-layer/usecases/public-profile-prompt';
import { DismissPublicProfilePromptSchema } from '@/app-layer/schemas/farm-brand.schemas';
import { withValidatedBody } from '@/lib/validation/route';
import { withApiErrorHandling } from '@/lib/errors/api';
import { assertFeatureEnabled } from '@/lib/feature-flags';
import { jsonResponse } from '@/lib/api-response';

export const GET = withApiErrorHandling(
    async (
        req: NextRequest,
        { params: paramsPromise }: { params: Promise<{ tenantSlug: string }> },
    ) => {
        const params = await paramsPromise;
        const ctx = await getTenantCtx(params, req);
        return jsonResponse({ prompt: await shouldPromptPublicProfile(ctx) });
    },
);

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
