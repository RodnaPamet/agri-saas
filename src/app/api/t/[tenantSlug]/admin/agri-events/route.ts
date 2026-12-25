import { NextRequest } from 'next/server';

import { CreateAgriEventSchema, isAgriEventSpanError } from '@/app-layer/schemas/agri-event.schemas';
import { createAgriEvent, listAgriEventsForConsole } from '@/app-layer/usecases/agri-events';
import { jsonResponse } from '@/lib/api-response';
import { assertPlatformSupport } from '@/lib/auth/platform-support';
import { withApiErrorHandling } from '@/lib/errors/api';
import { codedBadRequest } from '@/lib/errors/types';
import { readIdempotencyKey } from '@/lib/http/idempotency-key';
import { requirePermission } from '@/lib/security/permission-middleware';

/**
 * «Каталог на събитията» — the owner console's SESSION door onto the global events
 * catalogue (#3078).
 *
 * ## Why a second door
 *
 * `POST|PATCH|DELETE /api/admin/agri-events` have existed since #15 behind
 * `PLATFORM_ADMIN_API_KEY`, and production held ZERO `AgriEvent` rows, because
 * adding one meant holding the key and composing a request by hand. That is
 * the #2844 shape — a complete mechanism nothing offers a person — and it is
 * why P9.4's EVENT channel card reports itself `dormant` every night.
 *
 * Owner ruling 2026-12-20: events are entered BY HAND by the owner or the
 * moderation deputy. So the answer is a page, and a page needs a door a
 * browser can use: a session, never a key in the bundle. The keyed routes stay
 * for scripts. Same shape as farm-claims (#2963) and the agro-calendar
 * overrides (#3095).
 *
 * ## Two gates
 *
 * `admin.manage` is the audited role floor and NOT the isolation: every farm's
 * admin holds it, and `AgriEvent` is tenantless, so an ADMIN of any farm could
 * otherwise put an event in every farm's calendar and every crop channel.
 * `assertPlatformSupport(ctx)` 404s everywhere but the platform tenant.
 *
 * ## Attribution
 *
 * From the SESSION — `{ kind: 'user', userId: ctx.userId }`, rendered by
 * `moderatorRefFor` as `user:<id>` in the usecase's log line. The body schema
 * has no such field, and zod strips one a caller adds.
 */
export const GET = withApiErrorHandling(
    requirePermission('admin.manage', async (_req: NextRequest, _args, ctx) => {
        assertPlatformSupport(ctx);
        return jsonResponse(await listAgriEventsForConsole());
    }),
);

export const POST = withApiErrorHandling(
    requirePermission('admin.manage', async (req: NextRequest, _args, ctx) => {
        assertPlatformSupport(ctx);
        let raw: unknown;
        try {
            raw = await req.json();
        } catch {
            throw codedBadRequest('INVALID_JSON', 'The request could not be read.');
        }
        const parsed = CreateAgriEventSchema.safeParse(raw);
        if (!parsed.success) {
            if (isAgriEventSpanError(parsed.error)) {
                throw codedBadRequest('AGRI_EVENT_ENDS_BEFORE_START', 'endsAt must not precede startsAt');
            }
            throw codedBadRequest('INVALID_BODY', 'The event could not be saved.');
        }
        const event = await createAgriEvent(
            parsed.data,
            { actor: { kind: 'user', userId: ctx.userId }, requestId: ctx.requestId },
            { ctx, key: readIdempotencyKey(req) },
        );
        return jsonResponse({ id: event.id }, { status: 201 });
    }),
);

export const runtime = 'nodejs';
