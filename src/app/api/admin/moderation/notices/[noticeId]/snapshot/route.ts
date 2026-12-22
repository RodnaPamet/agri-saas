/**
 * `GET /api/admin/moderation/notices/{noticeId}/snapshot` — open the saved
 * copy of ONE reported item (#3758, part 1). Keyed door, for scripts and for
 * an operator without the web console.
 *
 * Every opening is recorded in the `moderation` chain BEFORE the text is
 * returned, and the text is withheld when it cannot be — see
 * `usecases/moderation-evidence.ts`. Never the reporter, never the surrounding
 * conversation. `no-store`: a private message must not sit in a cache.
 *
 * Under `/api/admin/moderation/`, which is a `PUBLIC_PATH_PREFIXES` entry so
 * the Edge admits an `x-platform-admin-key` request; the key is checked here.
 */
import type { NextRequest } from 'next/server';

import { openNoticeEvidence } from '@/app-layer/usecases/moderation-evidence';
import { jsonResponse } from '@/lib/api-response';
import { platformKeyGate } from '@/lib/auth/platform-key-gate';
import { withApiErrorHandling } from '@/lib/errors/api';
import { LOGIN_LIMIT } from '@/lib/security/rate-limit';
import { enforceRateLimit } from '@/lib/security/rate-limit-middleware';

export const runtime = 'nodejs';

export const GET = withApiErrorHandling(
    async (req: NextRequest, { params }: { params: Promise<{ noticeId: string }> }) => {
        const gate = platformKeyGate(req);
        if (!gate.ok) return gate.response;

        // Inline, after the gate — #3155: the wrapper's rate limit covers
        // mutations only, and an unauthenticated caller must not spend this.
        const limited = await enforceRateLimit(req, {
            scope: 'platform-moderation-evidence',
            config: LOGIN_LIMIT,
        });
        if (limited.response) return limited.response;

        const { noticeId } = await params;
        const evidence = await openNoticeEvidence({ noticeId, actor: gate.actor });
        return jsonResponse(evidence, { headers: { 'Cache-Control': 'no-store' } });
    },
    { rateLimit: false },
);
