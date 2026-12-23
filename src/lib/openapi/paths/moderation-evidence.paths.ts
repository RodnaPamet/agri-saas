/**
 * Opening the saved copy of a reported item — both doors (#3758, part 1).
 *
 * The keyed door is for scripts; the session door is what the «Сигнали»
 * console calls, and attributes the opening to a person.
 */
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';

import { z } from '@/lib/openapi/zod';

import { codedErrorResponses, op } from './helpers';

const NoticeParams = z.object({
    noticeId: z.string().openapi({ param: { name: 'noticeId', in: 'path' } }),
});
const TenantNoticeParams = NoticeParams.extend({
    tenantSlug: z.string().openapi({ param: { name: 'tenantSlug', in: 'path' } }),
});

const NoticeEvidence = z
    .object({
        state: z.enum(['captured', 'not_captured']).openapi({
            description:
                '`captured` — `body` is the copy. `not_captured` — there is nothing to read, '
                + 'and `captureError` says why; the notice still has to be answered.',
        }),
        noticeId: z.string(),
        subjectKind: z.string(),
        subjectId: z.string(),
        capturedAt: z.string().datetime({ offset: true }).nullable().openapi({
            description: 'When the server captured the copy — not when the notice was filed. '
                + 'NULL when no capture exists at all.',
        }),
        captureError: z.string().nullable().openapi({
            description:
                'NULL when captured. Otherwise the capture path\'s reason '
                + '(`SUBJECT_NOT_FOUND`, `SUBJECT_NOT_VISIBLE`, `SUBJECT_KIND_NOT_CAPTURABLE`, …), '
                + '`NO_SNAPSHOT` when no capture row exists, or `COPY_UNREADABLE` when a copy '
                + 'exists and this server cannot decrypt it (its envelope is never returned).',
        }),
        body: z.string().nullable().openapi({
            description:
                'The reported item\'s text as captured when the notice was filed — a COPY, so it '
                + 'still reads after the live item was edited, retracted or removed. NULL unless '
                + '`state` is `captured`.',
        }),
        accountIds: z.array(z.string()).openapi({
            description:
                'User ids of the live accounts that answer for the reported item: a listing\'s '
                + 'seller, an exchange message\'s sender, a channel post\'s author, a farm page\'s '
                + 'ACTIVE owners. What `suspendUserId` takes. Empty for every other kind, and '
                + 'whenever the capture did not read the item.',
        }),
    })
    .openapi('NoticeEvidence', {
        description:
            'One notice\'s saved copy. Never the reporter\'s identity, never the surrounding '
            + 'conversation.',
    });

const RECORDED =
    '\n\n**Every opening is recorded first.** `MODERATION_EVIDENCE_OPENED` is appended to the '
    + '`moderation` chain of the platform audit log — notice id, subject kind and who opened it, '
    + 'never the text — BEFORE anything is returned. When that entry cannot be written the text '
    + 'is withheld and the answer is 503 `MODERATION_EVIDENCE_UNRECORDED`: reading a private '
    + 'message with nothing recording who did is what the entry exists to prevent. The opening '
    + 'is recorded whether or not anything was captured.'
    + '\n\nOne notice per request, deliberately: the queue carries no bodies, so reading a copy '
    + 'is always a deliberate act. `Cache-Control: no-store`.';

const ERRORS = codedErrorResponses({
    404: 'MODERATION_NOTICE_NOT_FOUND — no such notice.',
    503: 'MODERATION_EVIDENCE_UNRECORDED — the opening could not be recorded, so the copy '
        + 'was not shown. Retry.',
});

export function registerModerationEvidencePaths(registry: OpenAPIRegistry): void {
    op(registry, {
        method: 'get',
        path: '/api/admin/moderation/notices/{noticeId}/snapshot',
        operationId: 'openModerationNoticeEvidence',
        summary: 'Moderation — open the saved copy of a reported item',
        description:
            'Platform-admin key. The opening is attributed to the key generation '
            + '(`platform-key:<generation>`), not a person — the session door below names a person.'
            + RECORDED,
        tags: ['Moderation'],
        params: NoticeParams,
        extraResponses: ERRORS,
        success: { status: 200, description: 'The notice\'s evidence.', schema: NoticeEvidence },
    });

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/admin/moderation/notices/{noticeId}/snapshot',
        operationId: 'openModerationNoticeEvidenceFromConsole',
        summary: 'Open the saved copy of a reported item',
        description:
            'The «Сигнали» console\'s door. `admin.manage` on the platform-support tenant only — '
            + 'every other tenant gets a 404, because the copy is tenantless evidence and often a '
            + 'private message. The opening is attributed to the signed-in person (`user:<id>`).'
            + RECORDED,
        tags: ['Admin'],
        params: TenantNoticeParams,
        extraResponses: codedErrorResponses({
            404: 'MODERATION_NOTICE_NOT_FOUND, or not the platform-support tenant.',
            503: 'MODERATION_EVIDENCE_UNRECORDED — the opening could not be recorded, so the '
                + 'copy was not shown. Retry.',
        }),
        success: { status: 200, description: 'The notice\'s evidence.', schema: NoticeEvidence },
    });
}
