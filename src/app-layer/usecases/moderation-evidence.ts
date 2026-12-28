/**
 * Opening the saved copy of a reported item — #3758, part 1 (owner ruling
 * 2026-12-22: "Yes, before launch").
 *
 * A notice gets a `ReportSnapshot` when it is filed: the reported item's text
 * as the server captured it, ENCRYPTED at rest. Until this module nothing read
 * it back, so a moderator deciding a notice about a direct message — the one
 * kind they cannot open live — decided without the content, and the Art 18
 * runbook told them to ask the reporter for screenshots.
 *
 * ## Opening is a deliberate act, one notice at a time
 *
 * The queue (`listNotices`) still carries no body. A moderator reads a copy by
 * asking for ONE notice's, and that request is what gets recorded. A queue that
 * shipped every body would make "a moderator read this private message" a
 * by-product of scrolling, with nothing to say who read what.
 *
 * ## The audit entry IS the control
 *
 * Every opening appends `MODERATION_EVIDENCE_OPENED` to the `moderation` chain
 * of `PlatformAuditLog`, naming the notice, the subject KIND and who opened it
 * (`moderatorRefFor`). Never the text, and never the subject id: `detailsJson`
 * is not an encrypted column, and the chain is read by people who are not
 * entitled to the content.
 *
 * The append runs BEFORE the text is returned, and a failed append throws
 * `MODERATION_EVIDENCE_UNRECORDED` (503) instead of returning it. That is the
 * opposite of `actOnNotice`, which records its decision best-effort AFTER
 * committing — and the asymmetry is the point. There, the business write has
 * already happened and failing it afterwards would be worse. Here, the read has
 * not happened yet, and reading a private message with nothing recording that
 * you did is exactly what the entry exists to prevent. Refusing costs a retry.
 *
 * The opening is recorded whether or not anything was captured, so "who looked
 * at this notice's evidence" has one answer regardless of what they found.
 *
 * ## What is returned, and what is not
 *
 * The captured copy, its subject kind and id, `capturedAt` and `captureError`.
 * Never the reporter: the queue exposes `anonymous` only, and a moderator who
 * knows who reported something is invited to decide on the reporter. Never the
 * surrounding conversation: the snapshot is the reported item alone, and this
 * reads nothing else.
 *
 * ## The accounts behind the item (#3850)
 *
 * Suspending an account takes its id, and nothing in the console showed one: a
 * listing's copy names no seller, a farm page's names no owner. So the answer
 * carries `accountIds`, resolved by the same function that addresses the Art 17
 * statement — one rule for "who answers for this". It only offers ids; which
 * account to act on, and whether, stays the moderator's decision.
 *
 * The copy is read through the Prisma client, whose extension decrypts it.
 * Raw SQL would return the `v1:`/`v2:` envelope.
 *
 * It is a COPY: the live item may since have been edited, retracted or removed,
 * and the snapshot is unaffected. That is what makes it evidence.
 *
 * ## The photo or voice note (part 2)
 *
 * `media` says whether the item had one and whether it was copied; the bytes
 * come from `openNoticeEvidenceMedia` alone, which records its own opening
 * (`part: 'media'`) before it hands anything over, on the same terms as the
 * text. The storage key stays inside this module.
 */
import prisma from '@/lib/prisma';
import { appendPlatformAuditEntry } from '@/lib/audit/platform-audit-writer';
import { AppError, codedNotFound } from '@/lib/errors/types';
import { readableOrNull } from '@/lib/db/per-tenant-content';
import { logger } from '@/lib/observability/logger';
import { storageErrorCode } from '@/lib/storage/error-code';
import { storedAttachment, type StoredAttachment } from './channel-media';
import { resolveContentRecipients } from './statement-queue';
import {
    actorUserIdFor,
    moderatorRefFor,
    type ModerationActor,
} from '@/lib/auth/platform-admin';

/** What the reported item had attached, when it was reported. */
export interface NoticeEvidenceMedia {
    kind: 'photo' | 'voice';
    mime: string;
    sizeBytes: number | null;
    durationMs: number | null;
    /** Of the original, as recorded when it was uploaded. */
    sha256: string | null;
    /** NULL when the copy can be opened; otherwise why it cannot. */
    captureError: string | null;
}

/**
 * One notice's evidence. `state` separates the two answers a moderator acts on
 * differently: a copy to read, or a notice whose evidence is missing and which
 * still has to be answered under Art 16 — where the REASON is the signal.
 */
export type NoticeEvidence =
    | {
          state: 'captured';
          noticeId: string;
          subjectKind: string;
          subjectId: string;
          capturedAt: Date;
          captureError: null;
          body: string;
          /** See `accountsBehind`. */
          accountIds: string[];
          /** NULL when the item had no attachment, or it was never captured. */
          media: NoticeEvidenceMedia | null;
      }
    | {
          state: 'not_captured';
          noticeId: string;
          subjectKind: string;
          subjectId: string;
          /** NULL when no snapshot row exists at all. */
          capturedAt: Date | null;
          /**
           * The capture path's reason, or `NO_SNAPSHOT` when there is no row —
           * a notice filed before capture existed, or a capture that never ran.
           */
          captureError: string;
          body: null;
          accountIds: string[];
          /** NULL when the item had no attachment, or it was never captured. */
          media: NoticeEvidenceMedia | null;
      };

/** `captureError` when a notice has no snapshot row at all. */
export const NO_SNAPSHOT = 'NO_SNAPSHOT';

/**
 * `captureError` when a copy exists and this server cannot decrypt it — a key
 * that is gone or a lookup that failed. The extension then passes the envelope
 * through, and showing `v1:…` as the reported words would be both wrong and a
 * leak of the storage format, so it is answered as "no readable copy".
 */
export const COPY_UNREADABLE = 'COPY_UNREADABLE';

/**
 * The live accounts that answer for a reported item: a listing's seller, a
 * message's sender, a post's author, a farm page's ACTIVE owners.
 *
 * Empty unless the capture READ the item (or found it already retracted). A
 * capture refused because the notifier could not see the item must not become a
 * way to learn who wrote it. A farm page is resolved through the farm pinned at
 * capture, never through the address, which may have passed to another farm.
 *
 * Ids that no longer name a live account are dropped — an erased author's
 * column holds a pseudonym, and there is nothing left to suspend.
 */
async function accountsBehind(
    notice: { subjectKind: string; subjectId: string },
    snapshot: { captureError: string | null; resolvedSubjectId: string | null } | null,
): Promise<string[]> {
    if (!snapshot) return [];
    if (snapshot.captureError !== null && snapshot.captureError !== 'SUBJECT_DELETED') return [];
    const subjectId =
        notice.subjectKind === 'PROFILE' ? snapshot.resolvedSubjectId : notice.subjectId;
    if (!subjectId) return [];
    const ids = await resolveContentRecipients(notice.subjectKind, subjectId);
    if (ids.length === 0) return [];
    const live = await prisma.user.findMany({
        where: { id: { in: ids }, pseudonymisedAt: null },
        select: { id: true },
    });
    const alive = new Set(live.map((u) => u.id));
    return ids.filter((id) => alive.has(id));
}

const MEDIA_COLUMNS = {
    mediaKey: true,
    mediaMime: true,
    mediaBytes: true,
    mediaSha256: true,
    mediaDurationMs: true,
    mediaCaptureError: true,
} as const;

/** The notice and its newest snapshot, or the not-found. */
async function loadEvidence(noticeId: string) {
    // `select`, never the whole row: `reporterUserId` must not be loaded into
    // a value that a later edit could spread into the response.
    const notice = await prisma.contentReport.findUnique({
        where: { id: noticeId },
        select: { id: true, subjectKind: true, subjectId: true },
    });
    if (!notice) {
        throw codedNotFound('MODERATION_NOTICE_NOT_FOUND', 'That notice no longer exists.');
    }

    // Newest capture first: a retried capture writes a second row, and the
    // later one is what the server last saw.
    const snapshot = await prisma.reportSnapshot.findFirst({
        where: { reportId: notice.id },
        orderBy: [{ capturedAt: 'desc' }, { id: 'desc' }],
        select: { capturedAt: true, captureError: true, body: true, resolvedSubjectId: true, ...MEDIA_COLUMNS },
    });
    return { notice, snapshot };
}

/** Append the opening, or refuse: nothing is handed over unrecorded. */
async function recordOpening(
    notice: { id: string; subjectKind: string },
    actor: ModerationActor,
    { captured, part }: { captured: boolean; part?: 'media' },
): Promise<void> {
    try {
        await appendPlatformAuditEntry({
            scope: 'moderation',
            action: 'MODERATION_EVIDENCE_OPENED',
            actorUserId: actorUserIdFor(actor),
            detailsJson: {
                reportId: notice.id,
                subjectKind: notice.subjectKind,
                moderatorRef: moderatorRefFor(actor),
                captured,
                ...(part ? { part } : {}),
            },
        });
    } catch (err) {
        logger.error('moderation.evidence_audit_failed', {
            component: 'moderation',
            reportId: notice.id,
            error: err instanceof Error ? err.message : String(err),
        });
        throw new AppError(
            'The opening could not be recorded, so the copy was not shown. Try again.',
            'MODERATION_EVIDENCE_UNRECORDED',
            503,
        );
    }
}

export async function openNoticeEvidence(input: {
    noticeId: string;
    actor: ModerationActor;
}): Promise<NoticeEvidence> {
    const { notice, snapshot } = await loadEvidence(input.noticeId);

    const body =
        snapshot && snapshot.captureError === null
            ? readableOrNull(snapshot.body, 'moderation-evidence', notice.id)
            : null;

    await recordOpening(notice, input.actor, { captured: body !== null });

    // After the entry, like the text: who wrote something is part of what an
    // opening discloses.
    const accountIds = await accountsBehind(notice, snapshot);
    const media: NoticeEvidenceMedia | null = snapshot?.mediaMime
        ? {
              kind: snapshot.mediaMime.startsWith('audio/') ? 'voice' : 'photo',
              mime: snapshot.mediaMime,
              sizeBytes: snapshot.mediaBytes,
              durationMs: snapshot.mediaDurationMs,
              sha256: snapshot.mediaSha256,
              captureError: snapshot.mediaCaptureError,
          }
        : null;

    if (!snapshot || body === null) {
        return {
            state: 'not_captured',
            noticeId: notice.id,
            subjectKind: notice.subjectKind,
            subjectId: notice.subjectId,
            capturedAt: snapshot?.capturedAt ?? null,
            captureError: !snapshot ? NO_SNAPSHOT : (snapshot.captureError ?? COPY_UNREADABLE),
            body: null,
            accountIds,
            media,
        };
    }
    return {
        state: 'captured',
        noticeId: notice.id,
        subjectKind: notice.subjectKind,
        subjectId: notice.subjectId,
        capturedAt: snapshot.capturedAt,
        captureError: null,
        body,
        accountIds,
        media,
    };
}

/**
 * The saved copy of the item's photo or voice note.
 *
 * One call is one opening, so the route answers no `Range` request: a player
 * that fetched the file in pieces would write an entry for each.
 */
export async function openNoticeEvidenceMedia(input: {
    noticeId: string;
    actor: ModerationActor;
}): Promise<StoredAttachment> {
    const { notice, snapshot } = await loadEvidence(input.noticeId);
    const key = snapshot?.mediaCaptureError === null ? snapshot.mediaKey : null;

    let copy: StoredAttachment | null = null;
    if (key && snapshot?.mediaMime) {
        try {
            // `null` for the size: storage is asked, so a file that is gone is
            // found here and not halfway through the answer.
            copy = await storedAttachment(key, snapshot.mediaMime, snapshot.mediaSha256, null);
        } catch (err) {
            logger.error('moderation.evidence_media_missing', {
                component: 'moderation',
                reportId: notice.id,
                error: storageErrorCode(err),
            });
        }
    }

    await recordOpening(notice, input.actor, { captured: copy !== null, part: 'media' });
    if (!copy) {
        throw codedNotFound('MODERATION_EVIDENCE_MEDIA_NOT_FOUND', 'There is no saved photo or recording to open.');
    }
    return copy;
}
