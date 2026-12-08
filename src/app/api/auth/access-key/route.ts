/**
 * POST /api/auth/access-key — spend an access key for this account (#3463).
 *
 * The way OUT of the access hold, as `accept-terms` is out of the consent
 * gate: a new account is held at `/access-key` (web) or answered 403
 * `ACCESS_KEY_REQUIRED` (phone) until a key is spent here. The JWT re-reads
 * `accessGrantedAt` while the hold is on, so the client only refreshes its
 * session afterwards.
 *
 * ── one answer for every bad key ──
 *
 * Unknown, spent and revoked are all `ACCESS_KEY_INVALID`: the person does
 * the same thing about each (asks for another), and telling them apart would
 * tell a guesser which codes exist. The login preset's rate limit — ten tries
 * per quarter-hour — keeps guessing hopeless against ~39 bits.
 *
 * Idempotent for an account already let in: 200, nothing spent.
 */
import { NextRequest } from 'next/server';

import { authRefusingSuspended } from '@/lib/auth/session-gate';
import { withApiErrorHandling } from '@/lib/errors/api';
import { codedBadRequest } from '@/lib/errors/types';
import { jsonResponse } from '@/lib/api-response';
import { normaliseAccessKeyCode } from '@/lib/access-keys/code';
import { redeemAccessKey } from '@/app-layer/usecases/access-keys';
import { LOGIN_LIMIT } from '@/lib/security/rate-limit';
import { logger } from '@/lib/observability/logger';

export const runtime = 'nodejs';

export const POST = withApiErrorHandling(
    async (req: NextRequest) => {
        const session = await authRefusingSuspended();
        if (!session?.user?.id) {
            return jsonResponse({ error: 'unauthenticated' }, { status: 401 });
        }

        const body = (await req.json().catch(() => null)) as { key?: unknown } | null;
        const code = normaliseAccessKeyCode(body?.key);
        const outcome = code ? await redeemAccessKey({ userId: session.user.id, code }) : 'invalid';

        logger.info('access-key.redeem', {
            component: 'auth',
            userId: session.user.id,
            // Never the code: a log line is no place for a key someone could spend.
            outcome,
        });

        if (outcome === 'invalid') {
            throw codedBadRequest('ACCESS_KEY_INVALID', 'This access key is not valid');
        }
        return jsonResponse({ ok: true, granted: outcome === 'granted' });
    },
    { rateLimit: { config: LOGIN_LIMIT, scope: 'access-key' } },
);
