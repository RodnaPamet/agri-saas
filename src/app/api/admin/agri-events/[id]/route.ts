import { NextRequest, NextResponse } from 'next/server';
import { withApiErrorHandling } from '@/lib/errors/api';
import { platformKeyGate } from '@/lib/auth/platform-key-gate';
import { UpdateAgriEventSchema } from '@/app-layer/schemas/agri-event.schemas';
import { updateAgriEvent, deleteAgriEvent } from '@/app-layer/usecases/agri-events';

/**
 * Platform-admin edit/removal of a single global agriculture event (#15).
 * See the sibling `../route.ts` for why curation is platform-level, and for the
 * session door the owner console uses (#3078).
 *
 * The local `guard()` that returned `NextResponse | null` is gone: it discarded
 * the key generation, so these writes logged a caller-chosen `x-request-id` as
 * the only trace of who made them. `platformKeyGate` hands back the actor.
 *
 * Permission: platform-admin-key-gated — does not use requirePermission;
 * excluded from api-permission-coverage.test.ts guardrail with a reason.
 */

export const PATCH = withApiErrorHandling(
    async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
        const gate = platformKeyGate(req);
        if (!gate.ok) return gate.response;

        const { id } = await params;
        const body = UpdateAgriEventSchema.parse(await req.json());
        const event = await updateAgriEvent(id, body, {
            actor: gate.actor,
            requestId: req.headers.get('x-request-id') ?? 'platform-admin',
        });

        return NextResponse.json({ id: event.id });
    },
);

export const DELETE = withApiErrorHandling(
    async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
        const gate = platformKeyGate(req);
        if (!gate.ok) return gate.response;

        const { id } = await params;
        await deleteAgriEvent(id, {
            actor: gate.actor,
            requestId: req.headers.get('x-request-id') ?? 'platform-admin',
        });

        return new NextResponse(null, { status: 204 });
    },
);
