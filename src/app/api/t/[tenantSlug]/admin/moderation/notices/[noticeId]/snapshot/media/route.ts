import type { NextRequest } from 'next/server';

import { openNoticeEvidenceMedia } from '@/app-layer/usecases/moderation-evidence';
import { assertModerationConsolePerson } from '@/lib/auth/moderation-console-gate';
import { withApiErrorHandling } from '@/lib/errors/api';
import { wholeObjectResponse } from '@/lib/http/byte-range';
import { requirePermission } from '@/lib/security/permission-middleware';

/**
 * The saved photo or voice note of ONE reported item, for a PERSON (#3758,
 * part 2). Gated, attributed and recorded exactly like the text's route beside
 * it: `admin.manage` on the platform tenant, and nothing leaves the server
 * before the opening is in the chain. The answer is the whole file; a `Range`
 * is ignored, because each request is one recorded opening.
 */
export const GET = withApiErrorHandling(
    requirePermission<{ tenantSlug: string; noticeId: string }>(
        'admin.manage',
        async (req: NextRequest, { params }, ctx) => {
            assertModerationConsolePerson(ctx);
            const copy = await openNoticeEvidenceMedia({
                noticeId: params.noticeId,
                actor: { kind: 'user', userId: ctx.userId },
            });
            return wholeObjectResponse(req, { size: copy.sizeBytes, open: copy.open }, {
                'Content-Type': copy.mime,
                'Cache-Control': 'no-store',
                'X-Content-Type-Options': 'nosniff',
            });
        },
    ),
);
