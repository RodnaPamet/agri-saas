/**
 * `GET /api/admin/moderation/notices/{noticeId}/snapshot/media` — the saved
 * photo or voice note of ONE reported item (#3758, part 2). Keyed door; the
 * same key, limiter and record-first rule as the text beside it.
 */
import type { NextRequest } from 'next/server';

import { openNoticeEvidenceMedia } from '@/app-layer/usecases/moderation-evidence';
import { platformKeyGate } from '@/lib/auth/platform-key-gate';
import { withApiErrorHandling } from '@/lib/errors/api';
import { wholeObjectResponse } from '@/lib/http/byte-range';
import { LOGIN_LIMIT } from '@/lib/security/rate-limit';
import { enforceRateLimit } from '@/lib/security/rate-limit-middleware';

export const runtime = 'nodejs';

export const GET = withApiErrorHandling(
    async (req: NextRequest, { params }: { params: Promise<{ noticeId: string }> }) => {
        const gate = platformKeyGate(req);
        if (!gate.ok) return gate.response;

        // Inline, after the gate — #3155, as in the text's route.
        const limited = await enforceRateLimit(req, {
            scope: 'platform-moderation-evidence',
            config: LOGIN_LIMIT,
        });
        if (limited.response) return limited.response;

        const { noticeId } = await params;
        const copy = await openNoticeEvidenceMedia({ noticeId, actor: gate.actor });
        return wholeObjectResponse(req, { size: copy.sizeBytes, open: copy.open }, {
            'Content-Type': copy.mime,
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
        });
    },
    { rateLimit: false },
);
