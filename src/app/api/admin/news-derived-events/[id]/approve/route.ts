import { NextRequest, NextResponse } from 'next/server';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';
import {
    verifyPlatformApiKey,
    PlatformAdminError,
    type PlatformKeyGeneration,
} from '@/lib/auth/platform-admin';
import { approveNewsDerivedEvent } from '@/app-layer/usecases/news-derived-events';

/**
 * Promote a PROPOSED news-derived calendar event to APPROVED — the ONLY
 * path that makes it visible on any tenant's calendar
 * (`loadNewsDerivedEventEvents` in calendar.ts reads
 * `status: 'APPROVED'` only). There is deliberately no auto-promotion
 * anywhere else in the codebase.
 *
 * Permission: platform-admin-key-gated — does not use requirePermission;
 * excluded from api-permission-coverage.test.ts guardrail with a reason
 * (mirrors the agri-events entries).
 */
export const POST = withApiErrorHandling(
    async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
        let key: { readonly generation: PlatformKeyGeneration };
        try {
            // The RETURN attributes the decision: it says which key generation
            // authorised it. Discarding it is how this route came to write a
            // caller-supplied header into the review record (#3358).
            key = verifyPlatformApiKey(req);
        } catch (err) {
            if (err instanceof PlatformAdminError) {
                return NextResponse.json({ error: err.message }, { status: err.status });
            }
            throw err;
        }

        const { id } = await params;
        const event = await approveNewsDerivedEvent(id, {
            // Attribution and correlation, kept apart: the actor is stored,
            // the request id is only logged.
            actor: { kind: 'platform-key', generation: key.generation },
            requestId: req.headers.get('x-request-id') ?? 'platform-admin',
        });

        return jsonResponse(event);
    },
);
