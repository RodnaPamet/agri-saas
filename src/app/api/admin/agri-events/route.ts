import { NextRequest, NextResponse } from 'next/server';
import { withApiErrorHandling } from '@/lib/errors/api';
import { platformKeyGate } from '@/lib/auth/platform-key-gate';
import { CreateAgriEventSchema } from '@/app-layer/schemas/agri-event.schemas';
import { createAgriEvent } from '@/app-layer/usecases/agri-events';

/**
 * Platform-admin curation of the GLOBAL agriculture-events catalogue (#15).
 *
 * `AgriEvent` has no tenantId — every tenant reads the same rows — so the write
 * path deliberately lives OUTSIDE `/api/t/[tenantSlug]/**`. A tenant-facing
 * write would let one farm edit what every other farm sees.
 *
 * This is the KEYED door, for scripts. A person uses the owner console
 * «Събития», whose session door is `/api/t/{slug}/admin/agri-events` (#3078):
 * a browser cannot hold this key without inlining it into every user's bundle.
 *
 * The actor comes from `platformKeyGate` — the key GENERATION, never a header
 * (#3358). `x-request-id` is kept for correlation only.
 *
 * Permission: platform-admin-key-gated — does not use requirePermission;
 * excluded from api-permission-coverage.test.ts guardrail with a reason.
 */
export const POST = withApiErrorHandling(async (req: NextRequest) => {
    const gate = platformKeyGate(req);
    if (!gate.ok) return gate.response;

    const body = CreateAgriEventSchema.parse(await req.json());
    const event = await createAgriEvent(body, {
        actor: gate.actor,
        requestId: req.headers.get('x-request-id') ?? 'platform-admin',
    });

    return NextResponse.json({ id: event.id }, { status: 201 });
});
