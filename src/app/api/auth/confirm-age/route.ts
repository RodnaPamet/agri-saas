/**
 * POST /api/auth/confirm-age — record this person's 18+ declaration (OD33).
 *
 * The way OUT of the age hold, as `accept-terms` is out of the consent gate.
 * An account made before the declaration existed is held at `/confirm-age`
 * (web) or answered 403 `AGE_CONFIRMATION_REQUIRED` (phone) while the
 * `auth.age-confirmation` flag is on for it; this records the declaration and
 * the JWT, which re-reads `ageConfirmedAt` while the hold is on, clears the
 * claim on the next refresh.
 *
 * A NEW account never needs this route: it declares at `register/start`, or at
 * `accept-terms` after a provider sign-in. It is nonetheless open to any
 * signed-in person whether or not they are held, so a client can record the
 * declaration ahead of the flag going on — the column is the record, not the
 * hold.
 *
 * ── a declaration, not a verification ──
 *
 * The body carries `{ "ageConfirmed": true }` and nothing else. No date of
 * birth is collected (owner ruling 2026-12-21): the product holds the
 * person's statement and when they made it.
 *
 * ── identity, not truthiness; idempotent; never re-stamps ──
 *
 * Same rules as `accept-terms`, for the same reasons: `'yes'` and `1` are
 * truthy, and the timestamp is the artifact, so a replayed POST answers 200
 * and leaves the first recorded time alone.
 *
 * Under `/api/auth/`, so every hold's allowlist already admits it and the Edge
 * already passes it — a route the held session cannot reach would 403 the one
 * call that releases it, which is the seam six routes here have shipped
 * severed at.
 */
import { NextRequest } from 'next/server';

import { authRefusingSuspended } from '@/lib/auth/session-gate';
import prisma from '@/lib/prisma';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';
import { API_MUTATION_LIMIT } from '@/lib/security/rate-limit';
import { logger } from '@/lib/observability/logger';

export const POST = withApiErrorHandling(
    async (req: NextRequest) => {
        const session = await authRefusingSuspended();
        if (!session?.user?.id) {
            return jsonResponse({ error: 'unauthenticated' }, { status: 401 });
        }

        const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
        if (body?.ageConfirmed !== true) {
            return jsonResponse({ error: 'age_not_confirmed' }, { status: 400 });
        }

        const claimed = await prisma.user.updateMany({
            where: { id: session.user.id, ageConfirmedAt: null },
            data: { ageConfirmedAt: new Date() },
        });

        logger.info('confirm-age.recorded', {
            component: 'auth',
            event: 'age_confirmed',
            userId: session.user.id,
            // 0 is the idempotent replay, not a failure.
            firstTime: claimed.count === 1,
        });

        return jsonResponse({ ok: true });
    },
    {
        // A once-per-user write behind a session: the generic tier, as
        // `accept-terms` takes, to stop a replay loop costing a round trip.
        rateLimit: { config: API_MUTATION_LIMIT, scope: 'confirm-age' },
    },
);
