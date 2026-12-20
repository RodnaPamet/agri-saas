import { NextRequest } from 'next/server';

import { isAgriEventSpanError, UpdateAgriEventSchema } from '@/app-layer/schemas/agri-event.schemas';
import { deleteAgriEvent, updateAgriEvent } from '@/app-layer/usecases/agri-events';
import { jsonResponse } from '@/lib/api-response';
import { assertPlatformSupport } from '@/lib/auth/platform-support';
import { withApiErrorHandling } from '@/lib/errors/api';
import { codedBadRequest } from '@/lib/errors/types';
import { requirePermission } from '@/lib/security/permission-middleware';

/**
 * Edit or remove one global event from the owner console (#3078). The second
 * door's reasoning — and why `admin.manage` alone is not a gate — is on the
 * collection route beside this one.
 *
 * DELETE is a real delete, for every farm at once. The console puts it behind
 * the Epic 67 undo window, so the request this route receives is the one that
 * survived five seconds of «Отмени»; there is nothing to restore afterwards.
 */
export const PATCH = withApiErrorHandling(
    requirePermission<{ tenantSlug: string; eventId: string }>(
        'admin.manage',
        async (req: NextRequest, { params }, ctx) => {
            assertPlatformSupport(ctx);
            let raw: unknown;
            try {
                raw = await req.json();
            } catch {
                throw codedBadRequest('INVALID_JSON', 'The request could not be read.');
            }
            const parsed = UpdateAgriEventSchema.safeParse(raw);
            if (!parsed.success) {
                if (isAgriEventSpanError(parsed.error)) {
                    throw codedBadRequest('AGRI_EVENT_ENDS_BEFORE_START', 'endsAt must not precede startsAt');
                }
                throw codedBadRequest('INVALID_BODY', 'The event could not be saved.');
            }
            const event = await updateAgriEvent(params.eventId, parsed.data, {
                actor: { kind: 'user', userId: ctx.userId },
                requestId: ctx.requestId,
            });
            return jsonResponse({ id: event.id });
        },
    ),
);

export const DELETE = withApiErrorHandling(
    requirePermission<{ tenantSlug: string; eventId: string }>(
        'admin.manage',
        async (_req: NextRequest, { params }, ctx) => {
            assertPlatformSupport(ctx);
            await deleteAgriEvent(params.eventId, {
                actor: { kind: 'user', userId: ctx.userId },
                requestId: ctx.requestId,
            });
            return new Response(null, { status: 204 });
        },
    ),
);

export const runtime = 'nodejs';
