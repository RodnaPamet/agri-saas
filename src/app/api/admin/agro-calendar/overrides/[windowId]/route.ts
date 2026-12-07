import { NextRequest, NextResponse } from 'next/server';

import { clearCalendarOverride } from '@/app-layer/usecases/agro-calendar-overrides';
import { platformKeyGate } from '@/lib/auth/platform-key-gate';
import { withApiErrorHandling } from '@/lib/errors/api';
import { LOGIN_LIMIT } from '@/lib/security/rate-limit';

export const runtime = 'nodejs';

/** Clear a window's override, keyed door (#3095). 204, or 404 when nothing is live. */
export const DELETE = withApiErrorHandling(
    async (req: NextRequest, { params }: { params: Promise<{ windowId: string }> }) => {
        const gate = platformKeyGate(req);
        if (!gate.ok) return gate.response;
        const { windowId } = await params;
        await clearCalendarOverride(windowId, { kind: 'platform-key', generation: gate.actor.generation });
        return new Response(null, { status: 204 });
    },
    { rateLimit: { config: LOGIN_LIMIT, scope: 'platform-agro-calendar' } },
);
