/**
 * Trust & safety — filing a DSA Art 16 notice, and reading your own back
 * (P5.2, #1593).
 *
 * ## The read and the write run in DIFFERENT contexts, and that is the design
 *
 * It looks like an inconsistency and it is the whole shape of P5.1's RLS:
 *
 *   * **Reading** your own notices goes through `runInUserContext`, because
 *     `content_report_reporter_read` matches on `app.user_id` — which only
 *     that runner sets. Under a tenant context the variable is unset,
 *     `current_setting(…, true)` yields NULL, the arm matches nothing, and the
 *     call returns ZERO ROWS WITHOUT ERROR. That is why `listOwnReports`
 *     cannot be "simplified" to the raw client or to a tenant context: both
 *     would look like a user who has filed nothing.
 *
 *   * **Writing** goes through the privileged client, because there is
 *     deliberately no `app_user` INSERT arm. P5.1's migration says why: a
 *     reporter who could INSERT directly could forge `reporterUserId` or set
 *     any `status`. So the route authenticates the person, this module
 *     validates and sanitises, and the write runs privileged with the reporter
 *     taken from the verified session.
 *
 * The consequence worth stating plainly: **nothing in this module may put a
 * client-supplied value into `reporterUserId`.** The anonymous path writes
 * NULL and the signed-in path writes `ctx.userId`. There is no third case.
 *
 * ## The snapshot is captured here, not by the client
 *
 * P5's text requires it: "the report snapshot is captured server-side; client
 * text is ignored". `FileReportSchema` has no snapshot field at all, which is
 * the strongest form of ignoring it — a client cannot supply one even by
 * accident.
 *
 * Capture is BEST EFFORT and its failure is recorded rather than thrown. A
 * notice whose evidence could not be captured is still a notice the operator
 * owes an answer to under Art 16, so losing the notice because the listing was
 * deleted half a second earlier would be the wrong trade. `captureError` holds
 * the reason, because the answer a moderator gives differs by cause.
 *
 * ## A photo or voice note is COPIED (#3758, part 2)
 *
 * The author's deletion and the account erasure delete the original bytes, so
 * naming the attachment was not evidence. `keepMediaCopy` copies it under a key
 * of our own, with the same rule as the text: it never fails the notice, and it
 * holds the filing up for `MEDIA_COPY_WAIT_MS` at most. The copy goes with the
 * rest of the case, in `dsa-record-retention`.
 */
import { randomUUID } from 'node:crypto';
import { extname } from 'node:path';

import type { UserContext } from '@/app-layer/types';
import { runInUserContext } from '@/lib/db-context';
import prisma from '@/lib/prisma';
import { sanitizePlainText } from '@/lib/security/sanitize';
import { logger } from '@/lib/observability/logger';
import { getStorageProvider } from '@/lib/storage';
import { storageErrorCode } from '@/lib/storage/error-code';
import { PERSON_CHAT_MEDIA_LIMIT_BYTES } from '@/lib/upload/person-media-quota';
import type { z } from 'zod';
import type { FileReportSchema } from '@/lib/schemas';
import { findFarmBrandByPublicHandle, readPublicFarmProfile } from './public-farm-profile';

type FileReportInput = z.infer<typeof FileReportSchema>;

/** What the caller gets back. Deliberately minimal — see `fileNotice`. */
export interface FiledReport {
    id: string;
    status: 'RECEIVED';
}

/** A notice as its own reporter may read it back. */
export interface OwnReport {
    id: string;
    createdAt: Date;
    subjectKind: string;
    subjectId: string;
    reasonCode: string;
    detail: string | null;
    status: string;
}

/** The reported item's own attachment, as its row describes it. */
interface ReportedMedia {
    key: string;
    mime: string;
    bytes: number | null;
    sha256: string | null;
    durationMs: number | null;
    authorUserId: string;
}

/** `mediaCaptureError` while the copy is running; what a crash leaves behind. */
export const MEDIA_COPY_PENDING = 'MEDIA_COPY_PENDING';
/** `mediaCaptureError` when it could not be copied: the original is gone, or storage refused. */
export const MEDIA_COPY_FAILED = 'MEDIA_COPY_FAILED';
/** `mediaCaptureError` when this author's copies already fill `AUTHOR_COPIES_LIMIT_BYTES`. */
export const MEDIA_COPY_OVER_LIMIT = 'MEDIA_COPY_OVER_LIMIT';

/**
 * How much of ONE author's media is kept as copies, the same as they may keep
 * themselves. Deleting a photo gives its bytes back to their own limit and
 * leaves the copy, so without this a loop of post, report, delete would fill
 * the disk for six years. Never shown to the author: a limit that did not move
 * after a deletion would tell them they had been reported.
 */
const AUTHOR_COPIES_LIMIT_BYTES = PERSON_CHAT_MEDIA_LIMIT_BYTES;

/** How long filing a notice waits for the copy. The copy itself carries on. */
export const MEDIA_COPY_WAIT_MS = 2_000;

/**
 * How old a copy another notice may share. Far inside the six years a record is
 * kept, so a new notice can never point at a copy the retention sweep is about
 * to delete.
 */
const SHARED_COPY_MAX_AGE_MS = 365 * 24 * 60 * 60 * 1000;

/** Bytes of copies held of this person's posts and messages, a shared copy once. */
async function authorCopiesBytes(authorUserId: string): Promise<number> {
    const [row] = await prisma.$queryRaw<{ total: bigint }[]>`
        SELECT COALESCE(SUM(k.bytes), 0)::bigint AS total FROM (
            SELECT MAX(s."mediaBytes") AS bytes FROM "ReportSnapshot" s
            WHERE s."mediaKey" IS NOT NULL AND (
                (s."subjectKind" = 'CHANNEL_POST' AND s."subjectId" IN
                    (SELECT id FROM "ChannelPost" WHERE "authorUserId" = ${authorUserId}))
             OR (s."subjectKind" = 'DIRECT_MESSAGE' AND s."subjectId" IN
                    (SELECT id FROM "DirectMessage" WHERE "senderUserId" = ${authorUserId})))
            GROUP BY s."mediaKey") k`;
    return Number(row?.total ?? 0);
}

/**
 * Where the copy for this snapshot goes, and what its row says until it is made.
 *
 * Many people report one post, and an anonymous caller can report it again and
 * again: a copy each would let them fill the disk, for six years. So a second
 * notice about the same bytes names the copy the first one made.
 */
async function mediaCopyTarget(
    snapshotId: string,
    subject: { subjectKind: FileReportInput['subjectKind']; subjectId: string },
    media: ReportedMedia,
): Promise<{ key: string | null; error: string | null }> {
    const kept = media.sha256
        ? await prisma.reportSnapshot.findFirst({
            where: {
                ...subject,
                mediaSha256: media.sha256,
                mediaKey: { not: null },
                mediaCaptureError: null,
                capturedAt: { gte: new Date(Date.now() - SHARED_COPY_MAX_AGE_MS) },
            },
            orderBy: { capturedAt: 'desc' },
            select: { mediaKey: true },
        })
        : null;
    if (kept?.mediaKey) return { key: kept.mediaKey, error: null };
    if (await authorCopiesBytes(media.authorUserId) + (media.bytes ?? 0) > AUTHOR_COPIES_LIMIT_BYTES) {
        return { key: null, error: MEDIA_COPY_OVER_LIMIT };
    }
    return { key: `dsa-evidence/${snapshotId}${extname(media.key)}`, error: MEDIA_COPY_PENDING };
}

/**
 * Copy the attachment's bytes to the key the snapshot row already names, then
 * record how it went. Never throws, and returns after `MEDIA_COPY_WAIT_MS` even
 * when storage has not answered: the copy goes on and records its own result.
 *
 * `copy`, not a read piped into a write: a missing original is then an ordinary
 * rejection, where a lazily opened stream raises an unhandled `error`.
 */
async function keepMediaCopy(snapshotId: string, reportId: string, media: ReportedMedia, key: string): Promise<void> {
    const copying = (async () => {
        let result: { mediaBytes?: number; mediaCaptureError: string | null };
        try {
            const storage = getStorageProvider();
            await storage.copy(media.key, key);
            const { sizeBytes } = await storage.head(key);
            // A copy of another size is not the item that was reported.
            const whole = media.bytes === null || sizeBytes === media.bytes;
            result = { mediaBytes: sizeBytes, mediaCaptureError: whole ? null : MEDIA_COPY_FAILED };
        } catch (err) {
            result = { mediaCaptureError: MEDIA_COPY_FAILED };
            logger.warn('trust-safety.media_copy_failed', {
                component: 'trust-safety',
                reportId,
                error: storageErrorCode(err),
            });
        }
        await prisma.reportSnapshot.update({ where: { id: snapshotId }, data: result, select: { id: true } });
    })().catch((err: unknown) => {
        // The row keeps MEDIA_COPY_PENDING, which the moderator reads as "not shown".
        logger.error('trust-safety.media_copy_unrecorded', {
            component: 'trust-safety',
            reportId,
            error: err instanceof Error ? err.message : String(err),
        });
    });

    let timer: NodeJS.Timeout | undefined;
    const waited = new Promise<void>((resolve) => { timer = setTimeout(resolve, MEDIA_COPY_WAIT_MS); });
    await Promise.race([copying, waited]);
    clearTimeout(timer);
}

/**
 * Capture the reported content as evidence, on the privileged path.
 *
 * Returns nothing: the row is the output, and a failure is written to
 * `captureError` rather than raised. A thrown error here would lose the notice.
 *
 * The five subject kinds have unrelated shapes and three exist today, which is
 * why this resolves by `switch` rather than through a registry: a registry with
 * three entries and two holes reads as complete. (Four and two until #2833 —
 * the counts are in the prose because a registry's completeness is exactly what
 * they argue about, so they have to move when a kind does.)
 *
 * `reporterUserId` is a parameter because ONE kind needs it: `DIRECT_MESSAGE`
 * must assert the reporter is a participant. It is threaded rather than read
 * from a context because this function runs after the notice is durable, on
 * the privileged client, where there is no request context to consult.
 */
async function captureSnapshot(
    reportId: string,
    subjectKind: FileReportInput['subjectKind'],
    subjectId: string,
    reporterUserId: string | null,
): Promise<void> {
    let body: string | null = null;
    let captureError: string | null = null;
    // `PROFILE` only — see `ReportSnapshot.resolvedSubjectId`.
    let resolvedSubjectId: string | null = null;
    // Set only by an arm that has already decided the text may be captured.
    let media: ReportedMedia | null = null;

    try {
        switch (subjectKind) {
            case 'LISTING': {
                // ONLY a listing the reporter could have seen. This runs on the
                // privileged client and the anonymous route reaches it, so a
                // read by id alone copied a WITHDRAWN, expired, deletion-
                // suppressed or moderator-removed listing into a durable
                // snapshot — content its seller had taken down, or that we
                // had, kept on behalf of somebody who could not see it.
                //
                // The same four conditions the browse feed and the share kit
                // (`getShareableListing`) apply, IN THE `where`: a hidden
                // listing is never read, rather than read and discarded.
                const row = await prisma.exchangeListing.findFirst({
                    where: {
                        id: subjectId,
                        status: 'ACTIVE',
                        suppressedForDeletionAt: null,
                        hiddenForSuspensionAt: null,
                        removedByModerationAt: null,
                        OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
                    },
                    select: { commodity: true, description: true, sellerDisplayName: true },
                });
                if (!row) {
                    // Hidden or absent — told apart for the MODERATOR only
                    // (`ReportSnapshot` denies `app_user`; the notifier still
                    // gets `{ id, status }`), and by an id-only read, so no
                    // hidden content is loaded to make the distinction.
                    const exists = await prisma.exchangeListing.findUnique({
                        where: { id: subjectId },
                        select: { id: true },
                    });
                    captureError = exists ? 'SUBJECT_NOT_VISIBLE' : 'SUBJECT_NOT_FOUND';
                    break;
                }
                body = [
                    `commodity: ${row.commodity}`,
                    `seller: ${row.sellerDisplayName ?? '(anonymous)'}`,
                    '',
                    row.description ?? '',
                ].join('\n');
                break;
            }
            case 'CHANNEL_POST': {
                // PUBLIC content, so this is the `LISTING` shape and NOT the
                // `DIRECT_MESSAGE` one. No participation is asserted and none
                // should be: `channel_post_select` admits any authenticated
                // caller, so the reporter could already read every word of
                // this. Adding a membership check would refuse a notice about
                // a post the reporter can see, which is the opposite of what
                // Art 16 asks for.
                //
                // `body` is PLAINTEXT by design (P9.1 — P9.7 needs channel
                // posts searchable), so there is no decryption here and no
                // read-the-metadata-first dance. That dance exists for
                // `DIRECT_MESSAGE` precisely to stop a non-participant causing
                // the plaintext to exist; here the plaintext is already
                // readable by everyone.
                const row = await prisma.channelPost.findUnique({
                    where: { id: subjectId },
                    select: {
                        body: true,
                        authorUserId: true,
                        kind: true,
                        deletedAt: true,
                        channel: { select: { key: true, nameBg: true } },
                        attachmentKey: true,
                        attachmentMime: true,
                        attachmentBytes: true,
                        attachmentSha256: true,
                        attachmentDurationMs: true,
                    },
                });
                if (row?.deletedAt) {
                    // Retracted by its author (#3853): the words are already
                    // overwritten, so a copy would be an empty body that reads
                    // as captured.
                    captureError = 'SUBJECT_DELETED';
                    break;
                }
                // The attachment is RECORDED, the DIRECT_MESSAGE arm's rule
                // carried one step further. A photo-only or voice-only post has
                // an empty body, so without this line the moderator received
                // an empty snapshot — indistinguishable from a failed capture,
                // and silent about the very thing reported. The sha256 is what
                // proves later that the bytes a moderator opens are the bytes
                // that were reported; the storage key is NOT in this text,
                // which a moderator reads.
                const attachment = row?.attachmentMime
                    ? [
                        `attachment: ${row.attachmentMime}, ${row.attachmentBytes ?? 0} bytes`,
                        ...(row.attachmentDurationMs != null
                            ? [`duration: ${row.attachmentDurationMs} ms`]
                            : []),
                        `sha256: ${row.attachmentSha256 ?? 'unknown'}`,
                    ]
                    : ['attachment: none'];
                body = row
                    ? [
                        `channel: ${row.channel.nameBg} (${row.channel.key})`,
                        `kind: ${row.kind}`,
                        ...attachment,
                        '',
                        row.body,
                    ].join('\n')
                    : null;
                if (!row) captureError = 'SUBJECT_NOT_FOUND';
                if (row?.attachmentKey && row.attachmentMime) {
                    media = {
                        key: row.attachmentKey,
                        mime: row.attachmentMime,
                        bytes: row.attachmentBytes,
                        sha256: row.attachmentSha256,
                        durationMs: row.attachmentDurationMs,
                        authorUserId: row.authorUserId,
                    };
                }
                break;
            }
            case 'MESSAGE': {
                // A PRIVATE negotiation, so the DIRECT_MESSAGE arm's rule (#3215).
                // This read the body for any id from anyone — including the
                // anonymous route, which has no reporter at all — so an id from
                // a log, a screenshot or a farm the reporter has since left
                // copied a private thread into the moderation queue, with the
                // same `{ id, RECEIVED }` answer either way.
                if (!reporterUserId) {
                    captureError = 'SUBJECT_REQUIRES_A_REPORTER';
                    break;
                }
                // Metadata first, without the body: a non-party must never
                // cause the plaintext to exist.
                const meta = await prisma.exchangeMessage.findUnique({
                    where: { id: subjectId },
                    select: {
                        thread: {
                            select: {
                                inquirerTenantId: true,
                                inquirerUserId: true,
                                listing: { select: { sellerTenantId: true, sellerUserId: true } },
                            },
                        },
                    },
                });
                if (!meta) {
                    captureError = 'SUBJECT_NOT_FOUND';
                    break;
                }
                // The thread's audience, as `exchange_thread_audience` draws it:
                // the two people in the conversation, or an ACTIVE owner or
                // admin of either farm.
                const { thread } = meta;
                const isPerson = reporterUserId === thread.inquirerUserId
                    || reporterUserId === thread.listing.sellerUserId;
                const isFarmAdmin = isPerson ? false : (await prisma.tenantMembership.count({
                    where: {
                        userId: reporterUserId,
                        status: 'ACTIVE',
                        role: { in: ['OWNER', 'ADMIN'] },
                        tenantId: { in: [thread.inquirerTenantId, thread.listing.sellerTenantId] },
                    },
                })) > 0;
                if (!isPerson && !isFarmAdmin) {
                    captureError = 'SUBJECT_NOT_VISIBLE_TO_REPORTER';
                    break;
                }
                const row = await prisma.exchangeMessage.findUnique({
                    where: { id: subjectId },
                    select: { body: true, senderTenantId: true, createdAt: true },
                });
                // The decrypted body, because the capture runs on the
                // privileged client and the middleware decrypts there. This is
                // private conversation, which is precisely why `ReportSnapshot`
                // denies `app_user` and the reporter cannot read it back.
                body = row
                    ? [
                        `sender tenant: ${row.senderTenantId}`,
                        `sent: ${row.createdAt.toISOString()}`,
                        '',
                        row.body,
                    ].join('\n')
                    : null;
                if (!row) captureError = 'SUBJECT_NOT_FOUND';
                break;
            }
            case 'DIRECT_MESSAGE': {
                // THE ONLY KIND THAT CHECKS WHO IS ASKING (#2833).
                //
                // Every other kind here is something the reporter could see
                // anyway — a listing is public, an exchange message is in a
                // thread they are party to. A direct message is not: this
                // function runs on the PRIVILEGED client, so a crafted id
                // would capture two strangers' private conversation into the
                // moderation queue, and the reporter would get the same
                // `{ id, RECEIVED }` either way. The notice form would be a
                // read oracle with the answer delivered to a moderator.
                if (!reporterUserId) {
                    // Defence in depth: `POST /api/public/notices` refuses
                    // this kind outright, because there is no principal to
                    // check against. If that refusal is ever removed, this
                    // records a miss rather than capturing the message.
                    captureError = 'SUBJECT_REQUIRES_A_REPORTER';
                    break;
                }

                // READ THE METADATA WITHOUT THE BODY FIRST. Selecting `body`
                // here would decrypt a stranger's message and then discard it
                // — the right outcome reached by the wrong route, and one
                // `select` edit away from storing it. A non-participant must
                // never cause the plaintext to exist.
                const meta = await prisma.directMessage.findUnique({
                    where: { id: subjectId },
                    select: {
                        conversationId: true,
                        senderUserId: true,
                        createdAt: true,
                        deletedAt: true,
                        attachmentMime: true,
                        attachmentBytes: true,
                    },
                });
                if (!meta) {
                    captureError = 'SUBJECT_NOT_FOUND';
                    break;
                }

                // `findFirst` on both columns rather than the compound unique:
                // the generated key name is a Prisma artefact, and a rename
                // there would be a silent miss here.
                //
                // `leftAt` is deliberately NOT filtered. Somebody who has left
                // the conversation still SAW the message, and their row is kept
                // precisely so their history resolves — refusing them would
                // mean leaving a conversation destroys your ability to report
                // what was said in it.
                const participant = await prisma.conversationParticipant.findFirst({
                    where: { conversationId: meta.conversationId, userId: reporterUserId },
                    select: { id: true },
                });
                if (!participant) {
                    captureError = 'SUBJECT_NOT_VISIBLE_TO_REPORTER';
                    break;
                }

                if (meta.deletedAt) {
                    // P5.3's rule: a deleted message has nothing to capture,
                    // and its snapshot would be an empty body indistinguishable
                    // from a capture failure. The row still HOLDS the plaintext
                    // until a retraction overwrites it, so this is a refusal to
                    // look rather than an absence of anything to see.
                    captureError = 'SUBJECT_DELETED';
                    break;
                }

                // The photo's key is read HERE and not with the metadata, for
                // the body's reason: nothing private before the check.
                const row = await prisma.directMessage.findUnique({
                    where: { id: subjectId },
                    // `editedAt` with the words it describes, in one read.
                    select: { body: true, editedAt: true, attachmentKey: true, attachmentSha256: true },
                });
                if (!row) {
                    // Deleted between the two reads. Not impossible, and the
                    // honest answer is the same as never having found it.
                    captureError = 'SUBJECT_NOT_FOUND';
                    break;
                }

                // The attachment is NAMED here and its key is not. A photo-only
                // message has a null body, and without this line a moderator
                // cannot tell that from a failed capture.
                const photo = meta.attachmentMime
                    ? `photo: ${meta.attachmentMime}, ${meta.attachmentBytes ?? 0} bytes`
                    : 'photo: none';
                body = [
                    `sender: ${meta.senderUserId}`,
                    `sent: ${meta.createdAt.toISOString()}`,
                    // These are the words as they stood at the report. After an
                    // edit they need not be the ones first sent.
                    `edited: ${row.editedAt?.toISOString() ?? 'no'}`,
                    photo,
                    '',
                    row.body ?? '',
                ].join('\n');
                if (row.attachmentKey && meta.attachmentMime) {
                    media = {
                        key: row.attachmentKey,
                        mime: meta.attachmentMime,
                        bytes: meta.attachmentBytes,
                        sha256: row.attachmentSha256,
                        durationMs: null,
                        authorUserId: meta.senderUserId,
                    };
                }
                break;
            }
            case 'PROFILE': {
                // A public farm page — owner ruling 2026-12-21. The subject id
                // is the HANDLE in `/f/{handle}`.
                //
                // THE PUBLISHED PROJECTION ONLY, read through the same function
                // the public page renders from. `FarmBrand` holds the owner's
                // draft, hidden fields (the eye toggles) and an unpublished
                // page's text, none of which a notifier could have seen — so
                // copying it would hand a moderator content that was never
                // public, the P11.9 rule for a hidden listing. A page that is
                // not live (withdrawn, never published, already taken down)
                // has no projection row, and records `SUBJECT_NOT_FOUND`
                // exactly as a made-up handle does: the response is uniform
                // either way, so this is not an oracle.
                const page = await readPublicFarmProfile(subjectId);
                if (!page) {
                    captureError = 'SUBJECT_NOT_FOUND';
                    break;
                }
                // Pin the FARM, not the address. The handle is the owner's to
                // change and, once freed, another farm's to claim; a decision
                // taken days later must act on the farm the notifier saw. The
                // projected handle is what was live, so it resolves here.
                const brand = await findFarmBrandByPublicHandle(prisma, page.handle);
                resolvedSubjectId = brand?.id ?? null;
                // Media are recorded as their public URLs, not copied: the
                // bytes stay where the page served them, and a takedown
                // withdraws them with the projection.
                body = [
                    `handle: ${page.handle}`,
                    `name: ${page.displayName}`,
                    `tagline: ${page.tagline ?? ''}`,
                    `oblast: ${page.oblast ?? ''}`,
                    `crops: ${page.crops.join(', ')}`,
                    `logo: ${page.logoUrl ?? 'none'}`,
                    `photos: ${page.photoUrls.length ? page.photoUrls.join(' ') : 'none'}`,
                    `projected: ${page.projectedAt.toISOString()}`,
                    '',
                    page.about ?? '',
                ].join('\n');
                break;
            }
            case 'THREAD':
                // A THREAD is a collection whose capture shape is P5.4's
                // question. Recorded as unsupported rather than silently
                // empty, so the queue can tell "nothing to capture" from
                // "nobody implemented this".
                captureError = 'SUBJECT_KIND_NOT_CAPTURABLE';
                break;
        }
    } catch (err) {
        // A capture failure must not lose the notice. Narrow, because a
        // swallowed programming error here would read as a missing subject.
        captureError = 'CAPTURE_FAILED';
        logger.warn('trust-safety.snapshot_capture_failed', {
            component: 'trust-safety',
            reportId,
            subjectKind,
            // `error`, not `err`: the context type reserves `err` for a real
            // Error and a caught value is `unknown`.
            error: err instanceof Error ? err.message : String(err),
        });
    }

    const id = `rs-${randomUUID()}`;
    try {
        // A lookup that fails costs the copy, never the text.
        const target = media
            ? await mediaCopyTarget(id, { subjectKind, subjectId }, media).catch((err: unknown) => {
                logger.warn('trust-safety.media_copy_failed', {
                    component: 'trust-safety', reportId, error: storageErrorCode(err),
                });
                return { key: null, error: MEDIA_COPY_FAILED };
            })
            : null;
        await prisma.reportSnapshot.create({
            data: {
                id,
                reportId,
                subjectKind,
                subjectId,
                // NOT NULL in the schema, so an uncapturable subject stores the
                // empty string and says why in `captureError`. A nullable column
                // would make "captured nothing" and "captured an empty listing"
                // the same row.
                body: body ?? '',
                captureError,
                resolvedSubjectId,
                ...(media && target
                    ? {
                        mediaKey: target.key,
                        mediaMime: media.mime,
                        mediaBytes: media.bytes,
                        mediaSha256: media.sha256,
                        mediaDurationMs: media.durationMs,
                        mediaCaptureError: target.error,
                    }
                    : {}),
            },
        });
        // After the row, so there is never a copy that no row knows about.
        if (media && target?.key && target.error) await keepMediaCopy(id, reportId, media, target.key);
    } catch (err) {
        // The notice is already stored. Failing here told the reporter it was
        // not, and a second try filed it twice; the console shows `NO_SNAPSHOT`.
        logger.error('trust-safety.snapshot_not_stored', {
            component: 'trust-safety',
            reportId,
            subjectKind,
            error: err instanceof Error ? err.message : String(err),
        });
    }
}

/**
 * File a notice.
 *
 * `reporterUserId` is the ONLY difference between the anonymous and signed-in
 * paths, and it is a parameter here rather than a field on the input so that
 * no caller can route a body value into it.
 *
 * The response is deliberately minimal — an id and `RECEIVED`. It must not
 * reveal whether the subject existed: `SUBJECT_NOT_FOUND` goes to
 * `captureError` for the moderator, not to the notifier, because a notice form
 * that confirms which ids are real is an enumeration oracle on an
 * unauthenticated route.
 */
export async function fileNotice(
    input: FileReportInput,
    reporterUserId: string | null,
): Promise<FiledReport> {
    const id = `cr-${randomUUID()}`;

    await prisma.contentReport.create({
        data: {
            id,
            // Never from the body. `FileReportSchema.strip()` drops a
            // client-supplied `reporterUserId`; this is the other half of that.
            reporterUserId,
            subjectKind: input.subjectKind,
            subjectId: input.subjectId,
            reasonCode: input.reasonCode,
            // Sanitised on the WRITE path, which is what moves ContentReport
            // out of KNOWN_UNCOVERED in sanitize-rich-text-coverage. An empty
            // string after sanitising is stored as NULL: "they wrote only
            // markup" and "they wrote nothing" are the same fact to a
            // moderator.
            detail: input.detail ? (sanitizePlainText(input.detail) || null) : null,
            // `status` defaults to RECEIVED in the schema and is NOT accepted
            // from the body.
        },
    });

    // After the notice is durable, so a capture failure cannot lose it.
    await captureSnapshot(id, input.subjectKind, input.subjectId, reporterUserId);

    logger.info('trust-safety.notice_filed', {
        component: 'trust-safety',
        reportId: id,
        subjectKind: input.subjectKind,
        reasonCode: input.reasonCode,
        // Whether it was anonymous, NOT who filed it. A reporter id in a log
        // line is the identifier DECISION 5 declined to store in the row.
        anonymous: reporterUserId === null,
    });

    return { id, status: 'RECEIVED' };
}

/**
 * The caller's own notices, newest first.
 *
 * `runInUserContext` is required, not preferred — see the module docblock. The
 * policy arm is what filters; this query has no `where` on `reporterUserId` ON
 * PURPOSE, so that the test asserting a reporter sees exactly their own rows
 * is testing the POLICY rather than a `where` clause that would pass with the
 * policy dropped.
 */
export async function listOwnReports(ctx: UserContext): Promise<OwnReport[]> {
    return runInUserContext(ctx, async (db) => {
        const rows = await db.contentReport.findMany({
            orderBy: { createdAt: 'desc' },
            take: 100,
            select: {
                id: true,
                createdAt: true,
                subjectKind: true,
                subjectId: true,
                reasonCode: true,
                detail: true,
                status: true,
            },
        });
        return rows.map((r) => ({ ...r }));
    });
}
