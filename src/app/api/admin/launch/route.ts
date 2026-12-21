/**
 * The launch console (P11.8, #1202, OD29). `GET` reads the launch state and
 * the live social SLO verdict; `POST` opens the launch, or a rehearsal of it.
 *
 * HTTP boundary only. The snapshot, the flag writes and the chain entries live
 * in `@/app-layer/usecases/launch`.
 *
 * Platform-key gated, like the flag console it writes through: the launch
 * widens deployment-wide flags, so `admin.manage`, which every farm's ADMIN
 * holds, would be the wrong boundary. The Edge 401s an `x-platform-admin-key`
 * request before any handler runs, so this path is EXACT in
 * `PUBLIC_PATH_EXACT` and its child is under a `PUBLIC_PATH_PREFIXES` entry
 * (`src/lib/auth/guard.ts`).
 *
 * There is no route that touches `FEATURE_FLAGS_FORCE_OFF`, and there must
 * never be one (CLAUDE.md, runtime feature flags).
 */
import { NextRequest, NextResponse } from 'next/server';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';
import { platformKeyGate } from '@/lib/auth/platform-key-gate';
import { moderatorRefFor } from '@/lib/auth/platform-admin';
import { API_READ_LIMIT, LOGIN_LIMIT } from '@/lib/security/rate-limit';
import { enforceRateLimit } from '@/lib/security/rate-limit-middleware';
import { OpenLaunchBody } from '@/app-layer/schemas/launch.schemas';
import { openLaunch, readLaunchState } from '@/app-layer/usecases/launch';
import { readLaunchGuardStatus } from '@/app-layer/jobs/launch-rollback-guard';

export const runtime = 'nodejs';

export const GET = withApiErrorHandling(
    async (req: NextRequest) => {
        const gate = platformKeyGate(req);
        if (!gate.ok) return gate.response;

        // Enforced HERE, after the gate (#3155 shape): the wrapper's limiter
        // cannot act on a GET. API_READ_LIMIT (120/min, no lockout) rather
        // than LOGIN_LIMIT, because this is an incident console an operator
        // polls while something is wrong, and a lockout would cost them the
        // screen. It still bounds how fast a leaked key can read it.
        const limited = await enforceRateLimit(req, { scope: 'platform-launch-console-read', config: API_READ_LIMIT });
        if (limited.response) return limited.response;

        return jsonResponse({
            launch: await readLaunchState(),
            guard: await readLaunchGuardStatus(),
        });
    },
    { rateLimit: false },
);

export const POST = withApiErrorHandling(
    async (req: NextRequest) => {
        const gate = platformKeyGate(req);
        if (!gate.ok) return gate.response;

        let raw: unknown;
        try {
            raw = await req.json();
        } catch {
            return NextResponse.json({ error: 'invalid_request' }, { status: 400 });
        }
        const body = OpenLaunchBody.parse(raw);

        const launch = await openLaunch({ mode: body.mode, actor: moderatorRefFor(gate.actor) });
        return jsonResponse({ launch }, { status: 201 });
    },
    { rateLimit: { config: LOGIN_LIMIT, scope: 'platform-launch-console' } },
);
