import { NextRequest } from 'next/server';

import { openNoticeEvidence } from '@/app-layer/usecases/moderation-evidence';
import { jsonResponse } from '@/lib/api-response';
import { assertModerationConsolePerson } from '@/lib/auth/moderation-console-gate';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';

/**
 * Open the saved copy of ONE reported item, for a PERSON — the moderation
 * console's second door (#3758, part 1; the keyed twin is
 * `/api/admin/moderation/notices/{noticeId}/snapshot`).
 *
 * `admin.manage` is necessary and NOT sufficient: every farm's admin holds it,
 * and the snapshot is TENANTLESS evidence — often a private message.
 * `assertPlatformSupport` restricts it to the platform tenant and 404s
 * everywhere else.
 *
 * The opening is recorded under the session's user (`user:<id>`) before any
 * text leaves the server, and the text is withheld when that cannot be
 * written. `no-store` so the copy is never cached.
 */
export const GET = withApiErrorHandling(
    requirePermission<{ tenantSlug: string; noticeId: string }>(
        'admin.manage',
        async (_req: NextRequest, { params }, ctx) => {
            assertModerationConsolePerson(ctx);
            const evidence = await openNoticeEvidence({
                noticeId: params.noticeId,
                actor: { kind: 'user', userId: ctx.userId },
            });
            return jsonResponse(evidence, { headers: { 'Cache-Control': 'no-store' } });
        },
    ),
);
