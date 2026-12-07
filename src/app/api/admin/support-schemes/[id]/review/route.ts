import { NextRequest, NextResponse } from 'next/server';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';
import {
    verifyPlatformApiKey,
    PlatformAdminError,
    type PlatformKeyGeneration,
} from '@/lib/auth/platform-admin';
import { reviewSupportScheme } from '@/app-layer/usecases/support-schemes';
import { ReviewSupportSchemeSchema } from '@/app-layer/schemas/support-scheme.schemas';

/**
 * Approve or reject a PROPOSED support scheme — the ONLY path that makes one
 * visible to a tenant. There is deliberately no auto-promotion anywhere.
 *
 * This is the backstop the whole feature rests on. A farmer who misses a real
 * ДФЗ application window because an AI-extracted date was three days off
 * suffers direct financial harm; the Zod bounds, the verbatim-excerpt check
 * and the confidence threshold only reduce how much a reviewer has to reject.
 *
 * Platform-admin-key-gated, so there is no person to name. `reviewedBy`
 * records WHICH KEY GENERATION authorised the review —
 * `platform-key:current` — through the same helper the moderation surface
 * uses, so one attribution column cannot end up with two spellings in it.
 *
 * It used to record `x-request-id ?? 'platform-admin'` under a comment calling
 * that "the request id rather than a user", which read as a server-generated
 * correlation id. It was not: `src/middleware.ts` keeps a client-supplied
 * `x-request-id` and only generates one when absent, so a caller could send
 * `x-request-id: approved-by-the-ministry` and that string became the review
 * record (#3358). A correlation id answers "which request", never "which
 * person" — so even when generated it was the wrong field.
 *
 * The request id is still LOGGED, where correlation is what it is for.
 */
export const POST = withApiErrorHandling(
    async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
        let key: { readonly generation: PlatformKeyGeneration };
        try {
            // The RETURN is what attributes the review — it says which key
            // generation authorised it. Discarding it is how this route came
            // to reach for a header instead.
            key = verifyPlatformApiKey(req);
        } catch (err) {
            if (err instanceof PlatformAdminError) {
                return NextResponse.json({ error: err.message }, { status: err.status });
            }
            throw err;
        }

        const { id } = await params;
        const body = ReviewSupportSchemeSchema.parse(await req.json());

        return jsonResponse({
            scheme: await reviewSupportScheme(id, body.decision, {
                kind: 'platform-key',
                generation: key.generation,
            }),
        });
    },
);
