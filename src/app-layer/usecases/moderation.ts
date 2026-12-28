/**
 * The moderation console's usecases (P5.4a, #1595).
 *
 * ## Everything here runs on the PRIVILEGED client, and that is the design
 *
 * `ModerationAction` and `StatementOfReasons` deny `app_user` for every
 * command, and `ContentReport` admits only a reporter reading their own row.
 * So there is no tenant or person context that could serve this surface — the
 * caller is a platform admin holding an API key, with no `User` in scope at
 * all.
 *
 * That is why `no-direct-prisma` needs an entry for this file: the global
 * handle is not a shortcut here, it is the only client the policies permit.
 * What stands in for RLS is the route gate (`verifyPlatformApiKey`), and the
 * thing to check in review is that nothing here takes a tenant or a user id
 * from a request body.
 *
 * ## `moderatorRef` is a key GENERATION, not a person
 *
 * There is one `PLATFORM_ADMIN_API_KEY` for every operator, so the most
 * precise attribution the credential model can produce is which generation
 * authorised the action — current or previous. It narrows a compromise window
 * to one side of a rotation and is strictly more than a constant.
 *
 * It is **not** a person, and for a DSA trail that is a real limit: a
 * regulator asking "who decided this" gets "somebody holding the key".
 * Per-moderator attribution needs per-moderator credentials — #1599 (P5.8)
 * owns that, and whatever it decides is what this field should carry.
 *
 * `#1553` DECISION 7 is why it is a string and not a `userId` FK: accepting a
 * caller-supplied id would put an unverified name in an attribution field,
 * which is worse than an honest opaque one.
 *
 * ## Acting and answering are one transaction
 *
 * `actOnNotice` writes the `ModerationAction` and moves the notice's `status`
 * together. A notice marked ACTIONED with no action row, or an action with a
 * notice still RECEIVED, are both states a triage queue cannot recover from by
 * looking — so neither is reachable.
 */
import { randomUUID } from 'node:crypto';

import { Prisma } from '@prisma/client';

import prisma from '@/lib/prisma';
import { suspendAccountOnTx } from './account-suspension';
import {
    banPostAuthorOnTx,
    CHANNEL_BAN_ACTION_KINDS,
    channelBansForPosts,
    type ChannelBanState,
} from './channel-bans';
import {
    queueStatementForAction,
    resolveContentRecipients,
    STATEMENT_RECIPIENT_KINDS,
} from './statement-queue';
import { requestAccountDeletionOnTx } from './account-erasure';
import {
    reprojectFarmBrandOnTx,
    withdrawFarmPublicationOnTx,
} from './public-farm-profile';
import { appendPlatformAuditEntry } from '@/lib/audit/platform-audit-writer';
import { codedBadRequest, codedConflict, codedNotFound } from '@/lib/errors/types';
import { sanitizePlainText } from '@/lib/security/sanitize';
import { logger } from '@/lib/observability/logger';
import { moderatorRefFor, actorUserIdFor, type ModerationActor } from '@/lib/auth/platform-admin';

export type ReportStatus = 'RECEIVED' | 'TRIAGED' | 'ACTIONED' | 'REJECTED';
export type ModerationActionKind =
    | 'NONE'
    | 'CONTENT_REMOVED'
    | 'CHANNEL_BANNED'
    | 'ACCOUNT_SUSPENDED'
    | 'ACCOUNT_TERMINATED';

function isChannelBanKind(kind: string): boolean {
    return (CHANNEL_BAN_ACTION_KINDS as readonly string[]).includes(kind);
}

/** Page size when a caller pins none. Matches the other admin surfaces. */
const DEFAULT_QUEUE_PAGE = 50;

/** The attribution string stored on every action. See the module docblock. */
// Moved to `@/lib/auth/platform-admin` in #1667 — `suspendAccount` needs it
// too, and this module already imports from `account-suspension`, so importing
// it back would be a cycle. Re-exported so existing importers (and
// `p5-4a-moderation-console.test.ts`) are untouched.
export { moderatorRefFor } from '@/lib/auth/platform-admin';
export type { ModerationActor } from '@/lib/auth/platform-admin';

export interface QueuedNotice {
    id: string;
    createdAt: Date;
    subjectKind: string;
    subjectId: string;
    reasonCode: string;
    status: string;
    /** Whether the notifier gave an id. Never WHICH — see below. */
    anonymous: boolean;
    detail: string | null;
    /** Whether evidence was captured, and the reason if not. */
    snapshot: { capturedAt: Date; captureError: string | null } | null;
    /**
     * How many notices exist about this subject, this one included (#1600).
     *
     * DISPLAY ONLY. `notice-score-is-shadow-only` covers this field alongside
     * `NoticeScore`: nothing may `orderBy` it, because report VOLUME deciding
     * which Art 16 notice a human reads first is a queue order a brigade can
     * drive. A moderator reading "5 notices about this listing" is the point;
     * the queue staying oldest-first is the constraint.
     *
     * Minimum 1, never 0 — the notice being displayed is itself one of them.
     */
    subjectNoticeCount: number;
    /**
     * For a `PROFILE` notice, the farm a decision would ACT on — the one the
     * capture pinned (`ReportSnapshot.resolvedSubjectId`) — as it stands now.
     * NULL for every other kind, and for a page that was not live at capture.
     *
     * The notice shows the HANDLE the notifier saw, and that address may since
     * have moved: the farm renamed, and another farm may hold the old address.
     * A moderator who opened `/f/{subjectId}` would then be judging a page the
     * decision will not touch, so the console shows the pinned farm's current
     * name and address and flags `handleChanged` when they differ.
     */
    farm: { displayName: string | null; handle: string | null; handleChanged: boolean } | null;
    /**
     * The newest decision recorded on this notice, or NULL while undecided.
     * Its `id` is what «Възстанови» and the statement form ask for, and until
     * #3758's review nothing on the page showed it.
     *
     * A channel ban added to an already decided notice does not replace the
     * decision here: «Възстанови» needs the REMOVAL's id, and a ban shown in
     * its place would hide it (#3785).
     */
    latestAction: { id: string; actionKind: string } | null;
    /**
     * For a `CHANNEL_POST` notice, whether the post's author is banned from its
     * channel (#3785). NULL for every other kind and when there is nobody to
     * ban. Names no account.
     */
    channelBan: ChannelBanState | null;
}

/**
 * The triage queue.
 *
 * Ordered oldest-first within a status, because the operational question is
 * "what has been waiting longest" — P5's exit criterion is a median handling
 * time, and a newest-first queue optimises the wrong end of it.
 *
 * Except ACTIONED and REJECTED, newest first: nothing waits there. They are
 * read to restore, or to ban the author of a post just removed (#3785), and
 * oldest first put a notice decided a minute ago beyond the page.
 *
 * `reporterUserId` is deliberately NOT returned. A moderator decides on the
 * CONTENT, and knowing who reported it invites deciding on the reporter —
 * which is also why DSA Art 16 notices are answerable without the notifier
 * being identifiable at all. `anonymous` is returned because it changes
 * whether there is anyone to answer to.
 */
export async function listNotices(opts: {
    status?: ReportStatus;
    /**
     * Optional, because `parseLimitParam` returns `undefined` for an absent
     * `?limit=` — that is its way of saying "use the default", and the default
     * belongs here rather than in each route.
     */
    limit?: number;
}): Promise<QueuedNotice[]> {
    const take = opts.limit ?? DEFAULT_QUEUE_PAGE;
    const rows = await prisma.contentReport.findMany({
        where: opts.status ? { status: opts.status } : undefined,
        // The index P5.1 shipped for exactly this: `[status, createdAt]`.
        orderBy: {
            createdAt: opts.status === 'ACTIONED' || opts.status === 'REJECTED' ? 'desc' : 'asc',
        },
        take,
        select: {
            id: true,
            createdAt: true,
            subjectKind: true,
            subjectId: true,
            reasonCode: true,
            status: true,
            detail: true,
            reporterUserId: true,
        },
    });

    // One query for the snapshots rather than one per notice.
    const snaps = rows.length
        ? await prisma.reportSnapshot.findMany({
            where: { reportId: { in: rows.map((r) => r.id) } },
            select: {
                reportId: true,
                capturedAt: true,
                captureError: true,
                resolvedSubjectId: true,
            },
        })
        : [];
    const byReport = new Map(snaps.map((s) => [s.reportId, s]));

    // The farms PROFILE notices are pinned to — one query for the page.
    const pinnedFarmIds = [
        ...new Set(snaps.map((s) => s.resolvedSubjectId).filter((x): x is string => !!x)),
    ];
    const farms = pinnedFarmIds.length
        ? await prisma.farmBrand.findMany({
            where: { id: { in: pinnedFarmIds } },
            select: { id: true, displayName: true, handle: true, projectedHandle: true },
            take: pinnedFarmIds.length,
        })
        : [];
    const farmById = new Map(farms.map((f) => [f.id, f]));
    const farmFor = (r: { id: string; subjectKind: string; subjectId: string }) => {
        if (r.subjectKind !== 'PROFILE') return null;
        const pin = snaps.find((x) => x.reportId === r.id && x.resolvedSubjectId)?.resolvedSubjectId;
        const farm = pin ? farmById.get(pin) : undefined;
        if (!farm) return null;
        // The address the page answers at now, else the one it has claimed.
        const current = farm.projectedHandle ?? farm.handle;
        return {
            displayName: farm.displayName,
            handle: current,
            handleChanged: current !== r.subjectId.trim().toLowerCase(),
        };
    };

    /**
     * How many notices exist about each SUBJECT on this page (#1600).
     *
     * ## Why this exists at all
     *
     * `PUBLIC_NOTICE_LIMIT`'s docblock justified NOT capping per-subject by
     * saying "P5.2 records a per-subject count without enforcing it, so a
     * threshold can be chosen from data", and #1600 asked for a test of "the
     * per-subject counter P5.2 records". **Neither was true**: nothing anywhere
     * computed such a count. The capability had been INDEXED for —
     * `ContentReport` carries `@@index([subjectKind, subjectId])`, commented
     * "the triage queue's two access paths" — and never built, so no threshold
     * could have been chosen from data. Both claims are corrected in the same
     * change as this.
     *
     * ## DISPLAY ONLY, and that is an owner ruling with teeth behind it
     *
     * A moderator sees it; nothing may order the queue by it. P5.5b drew that
     * line for the AI score and its guard's docblock says the violation to
     * expect is a SORT rather than a read, because "order the triage queue by
     * score" looks like an improvement and is an unevaluated signal deciding
     * which Art 16 notices a human sees first. A raw count is a fact rather
     * than a model output — but it is still a number a brigade can drive, and
     * `notice-score-is-shadow-only` would not have caught an `orderBy` on it.
     * It covers this field now too.
     *
     * ## One `groupBy`, scoped to the page
     *
     * Not one count per row (D1 forbids a read in a loop), and not a global
     * tally (unbounded). The `in` list is the page's own subjects, so the query
     * is bounded by `take` and served by the index above.
     */
    const subjectCounts = rows.length
        ? await prisma.contentReport.groupBy({
            by: ['subjectKind', 'subjectId'],
            where: {
                OR: rows.map((r) => ({ subjectKind: r.subjectKind, subjectId: r.subjectId })),
            },
            _count: { _all: true },
        })
        : [];
    const countKey = (kind: string, id: string) => `${kind}\u0000${id}`;
    const bySubject = new Map(
        subjectCounts.map((c) => [countKey(c.subjectKind, c.subjectId), c._count._all]),
    );

    // The newest action per notice, ONE query for the page on the
    // `[reportId]` index — `distinct` keeps the first row per report under the
    // ordering, so the take is bounded by the page.
    const actions = rows.length
        ? await prisma.moderationAction.findMany({
            where: { reportId: { in: rows.map((r) => r.id) } },
            orderBy: [{ reportId: 'asc' }, { createdAt: 'desc' }, { id: 'desc' }],
            distinct: ['reportId'],
            select: { id: true, reportId: true, actionKind: true },
            take: rows.length,
        })
        : [];
    // The same read for a PERSON's decision about the content, preferred where it
    // finds one: see `latestAction`. The automatic hide is not one, and it would
    // otherwise stand in for the ban that decided the notice.
    const banOnly = actions.filter((a) => isChannelBanKind(a.actionKind)).map((a) => a.reportId);
    const decisions = banOnly.length
        ? await prisma.moderationAction.findMany({
            where: {
                reportId: { in: banOnly.filter((id): id is string => id !== null) },
                actionKind: { notIn: [...CHANNEL_BAN_ACTION_KINDS, 'CONTENT_AUTO_HIDDEN'] },
            },
            orderBy: [{ reportId: 'asc' }, { createdAt: 'desc' }, { id: 'desc' }],
            distinct: ['reportId'],
            select: { id: true, reportId: true, actionKind: true },
            take: banOnly.length,
        })
        : [];
    const actionByReport = new Map([...actions, ...decisions].map((a) => [a.reportId, a]));

    const channelBans = await channelBansForPosts(
        rows.filter((r) => r.subjectKind === 'CHANNEL_POST').map((r) => r.subjectId),
    );

    return rows.map((r) => ({
        id: r.id,
        createdAt: r.createdAt,
        subjectKind: r.subjectKind,
        subjectId: r.subjectId,
        reasonCode: r.reasonCode,
        status: r.status,
        // The FACT, not the identity.
        anonymous: r.reporterUserId === null,
        detail: r.detail,
        /**
         * Total notices about this subject, including this one — so the
         * minimum is 1 and never 0. DISPLAY ONLY; see the `groupBy` above.
         */
        subjectNoticeCount: bySubject.get(countKey(r.subjectKind, r.subjectId)) ?? 1,
        farm: farmFor(r),
        latestAction: actionByReport.has(r.id)
            ? { id: actionByReport.get(r.id)!.id, actionKind: actionByReport.get(r.id)!.actionKind }
            : null,
        channelBan: r.subjectKind === 'CHANNEL_POST' ? channelBans.get(r.subjectId) ?? null : null,
        snapshot: byReport.has(r.id)
            ? {
                capturedAt: byReport.get(r.id)!.capturedAt,
                captureError: byReport.get(r.id)!.captureError,
            }
            : null,
    }));
}

/**
 * Which subject kinds a removal can actually be carried out on.
 *
 * Derived from what the code below does, and NOT a second list of the enum:
 * `removeSubjectOnTx` has an arm per entry here and `default`s to a refusal, so
 * the two cannot disagree about a kind. `THREAD` is absent for the same reason
 * `captureSnapshot` records it `SUBJECT_KIND_NOT_CAPTURABLE` — a thread is a
 * collection whose removal shape nobody has decided.
 */
// `CHANNEL_POST` joins these (P9.3c, #2937) and `DIRECT_MESSAGE` deliberately
// does not. The difference is the AUDIENCE: a channel post is readable by every
// farm, so removing it is the proportionate answer and suspending its author
// while leaving it up would leave the content visible. A direct message reaches
// one person, and the owner ruled (2026-11-08) that suspension is the remedy
// there — `dm-is-reportable-not-removable` holds that absence.
//
// `PROFILE` joins them by owner ruling 2026-12-21 (pre-launch): a moderator
// must be able to take a public farm page down in-product. Its removable
// surface is the farm's `FarmBrand` — `removedByModerationAt` holds the page
// down and the `PublicFarmProfile` projection is withdrawn — and its subject
// NOTICE names the HANDLE the notifier saw, while every decision acts on the
// FarmBrand id that handle named at capture (`resolveNoticeTarget`).
export const REMOVABLE_SUBJECT_KINDS = ['LISTING', 'MESSAGE', 'CHANNEL_POST', 'PROFILE'] as const;

/**
 * The outcomes aimed at an ACCOUNT rather than at a piece of content — #2996.
 *
 * Extracted because the pair was spelled twice in this file and the second
 * spelling decided whether an Art 17 statement gets a recipient at all
 * (`actOnNotice`, below). A third reader now needs the same answer — the
 * unexplained-decisions view — and three spellings of one rule is how #1664
 * happened: two were individually correct and the divergence was a silent
 * disclosure rather than a wrong sentence.
 *
 * What makes these two a pair, rather than a list of kinds that happen to
 * start with the same word: their recipient is SUPPLIED (`suspendUserId`,
 * which `ActOnNoticeSchema` requires for exactly these) while every other
 * kind's is RESOLVED from the subject row. So for these a statement is always
 * expected, and for the rest it depends on whether the subject kind has a
 * recipient at all.
 */
export const ACCOUNT_ACTION_KINDS = ['ACCOUNT_SUSPENDED', 'ACCOUNT_TERMINATED'] as const;

/**
 * Should this decision have produced a statement of reasons? — #2996.
 *
 * The ONE derivation, so the view and the writer cannot disagree. #2996 asks
 * for the filter to be derived rather than typed, because "a list that drifts
 * from `REMOVABLE_SUBJECT_KINDS` is the defect #2955 was about, one level
 * along" — and the issue's own draft SQL hardcoded three action kinds, which
 * is the drift it warns against.
 *
 * Two clauses, each tracing to a decision already made elsewhere:
 *
 *   - `NONE` explains nothing. `actOnNotice` queues no statement for it
 *     because a rejected notice took no action against anybody — so a NONE
 *     row with no statement is the designed state, not a gap.
 *   - Otherwise a statement needs a RECIPIENT. For the account kinds that is
 *     supplied and always present. For a content kind it is resolved from the
 *     subject row, so the test is `STATEMENT_RECIPIENT_KINDS` — the kinds
 *     `resolveContentRecipients` actually has an arm for. THREAD is
 *     recipientless by design (#1690), so it is not a gap either.
 *
 * It derives from the ARM set and deliberately NOT from
 * `REMOVABLE_SUBJECT_KINDS`, though the two hold the same three values today:
 * removable asks "can this be taken down", the arm set asks "is there anyone
 * to tell", and #2955's guard makes the first a SUBSET of the second rather
 * than equal to it. A kind that gained an arm without becoming removable
 * would be a gap this view stopped seeing.
 *
 * It takes STRINGS rather than the Prisma enums deliberately: the view reads
 * rows back through a raw query, where these arrive as text, and a signature
 * that only accepted the enum would push a cast to the call site — which is
 * what `a-cast-erases-the-target` is about.
 */
export function expectsStatement(actionKind: string, subjectKind: string): boolean {
    if (actionKind === 'NONE') return false;
    if ((ACCOUNT_ACTION_KINDS as readonly string[]).includes(actionKind)) return true;
    return (STATEMENT_RECIPIENT_KINDS as readonly string[]).includes(subjectKind);
}

/**
 * Refuse an outcome this platform cannot carry out, before anything is written.
 *
 * `CONTENT_DEMOTED` used to be refused here and is now GONE from the enum
 * (#2868, owner decision 2026-11-09) — so this function no longer carries an
 * arm for it, and the 400 a sender now gets comes from
 * `MODERATION_ACTION_KINDS` one layer out. Confirmed before deleting:
 * production held ZERO `ModerationAction` rows, so no stored value needed
 * rewriting, and the cast in the migration would have aborted rather than
 * silently remapping one.
 *
 * What remains is the SUBJECT-dependent refusal: `CONTENT_REMOVED` is
 * performable on some subject kinds and not others, which no enum can express
 * because it is a property of the pair.
 */
function assertPerformable(
    actionKind: ModerationActionKind,
    subjectKind: string,
): void {
    if (
        (actionKind === 'CONTENT_REMOVED'
            && !(REMOVABLE_SUBJECT_KINDS as readonly string[]).includes(subjectKind))
        // Only a channel post names a channel to be banned from (#3785).
        || (actionKind === 'CHANNEL_BANNED' && subjectKind !== 'CHANNEL_POST')
    ) {
        throw codedBadRequest(
            'MODERATION_ACTION_NOT_PERFORMABLE',
            'This platform cannot carry out that outcome.',
        );
    }
}

/**
 * Hide the content a notice names, on the caller's transaction.
 *
 * STAMPS A COLUMN rather than deleting a row, because an Art 17 statement
 * carries redress and a decision somebody may appeal must be reversible. The
 * column is `removedByModerationAt` on both tables — never `status =
 * WITHDRAWN` and never `suppressedForDeletionAt`, both of which belong to
 * somebody else's decision (see the schema notes, and #1655).
 *
 * A removal that changes NOTHING refuses. `updateMany` reports its count, and
 * zero means the subject is not there — a notice can name an id that never
 * existed, and `captureSnapshot` already records that as `SUBJECT_NOT_FOUND`
 * while the reporter learns nothing, by design. Recording `CONTENT_REMOVED`
 * against it would deliver a statement about content we never had.
 *
 * It is NOT refused when the row is already removed: asking twice is
 * idempotent, because two notices about one listing are the ordinary case and
 * the second moderator must be able to close theirs.
 */
async function removeSubjectOnTx(
    tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0],
    subjectKind: string,
    subjectId: string,
): Promise<void> {
    const now = new Date();
    let touched = 0;
    switch (subjectKind) {
        case 'LISTING': {
            const { count } = await tx.exchangeListing.updateMany({
                where: { id: subjectId },
                data: { removedByModerationAt: now },
            });
            touched = count;
            break;
        }
        case 'CHANNEL_POST': {
            // A nullable timestamp, never a delete — an Art 17 statement
            // carries redress, and #2867's restore route clears exactly this
            // column. The feed already blanks the body for a removed post and
            // keeps the row, so a reply above it does not dangle; that is
            // asserted by `p9-3a-channel-core`.
            //
            // SEPARATE from `autoHiddenAt` (P9.3d) on purpose: one is a human
            // decision and the other a report threshold, they are reversed by
            // different acts, and collapsing them would make a statement of
            // reasons claim a moderator looked when none did.
            const { count } = await tx.channelPost.updateMany({
                where: { id: subjectId },
                data: { removedByModerationAt: now },
            });
            // `touched` is what the caller's `MODERATION_SUBJECT_GONE` check
            // reads. Omitting it left `touched` at 0, so EVERY removal of a
            // channel post reported the content as gone — caught by
            // `p9-3c-channel-moderation`'s first run. The sibling arms assign
            // it and this one did not.
            touched = count;
            break;
        }
        case 'MESSAGE': {
            const { count } = await tx.exchangeMessage.updateMany({
                where: { id: subjectId },
                data: { removedByModerationAt: now },
            });
            touched = count;
            break;
        }
        case 'PROFILE': {
            // A public farm page — owner ruling 2026-12-21. The HOLD is the
            // column, and the projection is withdrawn in the same transaction,
            // so `/f/{handle}`, its media, its OG image and the directory stop
            // answering at COMMIT rather than at the next refresh. The owner's
            // `published` switch is deliberately left alone: publishing again
            // is refused while the column is set, and a restore needs to know
            // whether the owner still wants the page up.
            // By FarmBrand ID — `resolveNoticeTarget` turned the notice's
            // handle into the farm it named at capture, so a rename or a
            // re-claimed handle cannot redirect this.
            const brand = await tx.farmBrand.findUnique({
                where: { id: subjectId },
                select: { id: true, tenantId: true, removedByModerationAt: true },
            });
            if (brand) {
                if (!brand.removedByModerationAt) {
                    await tx.farmBrand.update({
                        where: { id: brand.id },
                        data: { removedByModerationAt: now },
                    });
                }
                await withdrawFarmPublicationOnTx(tx, brand.tenantId, { unpublish: false });
                touched = 1;
            }
            break;
        }
        default:
            // Unreachable — `assertPerformable` ran first. Kept so adding a
            // kind to `REMOVABLE_SUBJECT_KINDS` without an arm here fails
            // loudly rather than recording an unperformed removal.
            throw codedBadRequest(
                'MODERATION_ACTION_NOT_PERFORMABLE',
                'This platform cannot carry out that outcome.',
            );
    }
    if (touched === 0) {
        throw codedBadRequest(
            'MODERATION_SUBJECT_GONE',
            'That content is no longer there to remove.',
        );
    }
}

/**
 * Record a decision on a notice.
 *
 * `NONE` is a real outcome and the reason `actionKind` is not nullable:
 * "looked and did nothing" must be distinguishable from "never looked", and an
 * absent row cannot express the first. A `NONE` action moves the notice to
 * REJECTED — the judgement — rather than leaving it RECEIVED.
 */
/** A notice in one of these has been decided, and is not decided again. */
const DECIDED_STATUSES: ReportStatus[] = ['ACTIONED', 'REJECTED'];

function isDecided(status: string): boolean {
    return (DECIDED_STATUSES as string[]).includes(status);
}

function noticeAlreadyDecided(status: string | null) {
    return codedConflict(
        'NOTICE_ALREADY_DECIDED',
        'This notice has already been decided.',
        status ? { status } : undefined,
    );
}

/**
 * The id a decision on this notice acts on — owner ruling 2026-12-21.
 *
 * The notice's own `subjectId` for every kind but `PROFILE`, whose subject is
 * a HANDLE: the only identifier `/f/{handle}` carries, and one the owner can
 * change and another farm can claim once it is free. Acting through it would
 * let a rename between notice and decision turn a takedown into
 * `MODERATION_SUBJECT_GONE`, and a re-claimed handle turn it into a takedown
 * of a different farm, with that farm's owners sent the statement.
 *
 * So it resolves through the FarmBrand id the capture recorded
 * (`ReportSnapshot.resolvedSubjectId`) and NEVER re-resolves the handle now. A
 * notice whose page was not live at capture has no recorded farm, and its
 * handle is returned unchanged — which no PROFILE arm finds (they look up by
 * id), so a removal refuses `MODERATION_SUBJECT_GONE` rather than guessing.
 */
async function resolveNoticeTarget(report: {
    id: string;
    subjectKind: string;
    subjectId: string;
}): Promise<string> {
    if (report.subjectKind !== 'PROFILE') return report.subjectId;
    const snapshot = await prisma.reportSnapshot.findFirst({
        where: { reportId: report.id, resolvedSubjectId: { not: null } },
        orderBy: { capturedAt: 'asc' },
        select: { resolvedSubjectId: true },
    });
    return snapshot?.resolvedSubjectId ?? report.subjectId;
}

export async function actOnNotice(input: {
    reportId: string;
    actionKind: ModerationActionKind;
    rationale: string;
    actor: ModerationActor;
    /**
     * REQUIRED by `ActOnNoticeSchema` when the outcome withholds access.
     * Supplied, never derived: a notice names CONTENT, and a reported listing
     * belongs to a farm whose members are several — see the schema.
     */
    suspendUserId?: string;
}): Promise<{ actionId: string; status: ReportStatus; suspended?: boolean }> {
    const report = await prisma.contentReport.findUnique({
        where: { id: input.reportId },
        select: { id: true, subjectKind: true, subjectId: true, status: true },
    });
    if (!report) return { actionId: '', status: 'RECEIVED' };

    // A notice is decided ONCE. Acting on one already ACTIONED or REJECTED
    // wrote a second `ModerationAction`, flipped the status, and auto-queued a
    // second Art 17 statement — a double submit from the console, or two
    // moderators on one notice, told the recipient about two decisions where
    // one was taken. Reversing a removal is `restoreRemovedContent`, which is
    // its own decision with its own row. Re-checked inside the transaction
    // below, which is what makes it hold under a race.
    if (isDecided(report.status)) {
        throw noticeAlreadyDecided(report.status);
    }

    // REFUSED BEFORE ANYTHING IS WRITTEN (#2865). A moderator picking an
    // outcome this platform cannot carry out is the defect; a 400 is worse to
    // use and a far better legal position than a delivered statement of
    // reasons asserting something untrue.
    assertPerformable(input.actionKind, report.subjectKind);

    // WHAT the decision acts on. For every kind but `PROFILE` this is the
    // notice's own subject id; a page's notice names a HANDLE, which is
    // resolved to the farm it named at capture. See `resolveNoticeTarget`.
    const subjectId = await resolveNoticeTarget(report);

    const actionId = `ma-${randomUUID()}`;
    const status: ReportStatus = input.actionKind === 'NONE' ? 'REJECTED' : 'ACTIONED';

    // ONE transaction. A notice marked ACTIONED with no action row, or an
    // action whose notice still reads RECEIVED, are both states the queue
    // cannot tell from a crash — so neither is reachable.
    //
    // INTERACTIVE since P5.9, where it was an array. The suspension has to be
    // in the SAME transaction as the decision that records it: an
    // `ACCOUNT_SUSPENDED` row with no suspension is #1635, and a suspension
    // with no row is an unexplained lockout. `suspendAccountOnTx` takes this
    // `tx` rather than opening its own, because a second pool connection
    // inside an open transaction is the #1191 P0.8 deadlock.
    let suspended: boolean | undefined;
    await prisma.$transaction(async (tx) => {
        // The ban itself, in the decision's transaction (#3785). Banning
        // somebody already banned is not refused, like removing twice: the
        // second moderator must be able to close their notice.
        //
        // BEFORE the action row, because it waits for the author's lock. A lift
        // that held it would otherwise be dated after this decision, and read
        // as having lifted a ban it came before.
        if (input.actionKind === 'CHANNEL_BANNED') await banPostAuthorOnTx(tx, subjectId);

        await tx.moderationAction.create({
            data: {
                id: actionId,
                reportId: report.id,
                moderatorRef: moderatorRefFor(input.actor),
                actionKind: input.actionKind,
                // Denormalised from the notice, never from the request. A
                // caller-supplied subject would let an action be recorded
                // against content it was not about.
                subjectKind: report.subjectKind,
                subjectId,
                rationale: sanitizePlainText(input.rationale),
            },
        });
        // CONDITIONAL on the notice still being undecided: the check above
        // ran outside this transaction, so two concurrent decisions can both
        // pass it. The loser's UPDATE matches no row and the whole
        // transaction — its action row included — rolls back.
        const moved = await tx.contentReport.updateMany({
            where: { id: report.id, status: { notIn: DECIDED_STATUSES } },
            data: { status },
        });
        if (moved.count === 0) {
            throw noticeAlreadyDecided(null);
        }

        // CONTENT_REMOVED REMOVES SOMETHING, which it did not until #2865.
        //
        // In the SAME transaction as the decision that records it, for #1635's
        // reason: a `CONTENT_REMOVED` row with the content still live is an
        // Art 17 statement — «Премахнахме съдържанието.», composed from this
        // very row by `statement-dispatch` — asserting a fact that is false.
        // The rule P5.9 set for the account kinds applies here verbatim: the
        // outcome cannot be recorded without being performed.
        //
        // So a subject this cannot act on REFUSES, rolling the transaction
        // back, rather than recording a decision nothing carries out. That is
        // the opposite of the usual best-effort posture in this module, and
        // deliberately: a moderation decision that is merely logged is a
        // compliance artefact about an event that did not happen.
        if (input.actionKind === 'CONTENT_REMOVED') {
            await removeSubjectOnTx(tx, report.subjectKind, subjectId);
        } else if (report.subjectKind === 'CHANNEL_POST') {
            // A person decided about this post and did NOT remove it, so the
            // AUTOMATIC hide ends here, in the same transaction (#3878). The
            // Terms say a post reported by several verified farms is hidden
            // "until a person reviews it"; nothing cleared `autoHiddenAt`
            // before this, so that sentence was false. The job does not hide
            // it again on the notices this review covered: it counts only
            // notices filed AFTER the newest human decision on the post
            // (`channel-auto-hide.ts`).
            await tx.channelPost.updateMany({
                where: { id: subjectId, autoHiddenAt: { not: null } },
                data: { autoHiddenAt: null },
            });
        }

        // ACCOUNT_TERMINATED withholds access too, so it suspends here as
        // well. The ERASURE half is P5.6 (#1597, now settled on the Art
        // 17(3)(b) basis) — so a terminated account is locked out today and
        // pseudonymised when that lands, rather than announced and left
        // reachable.
        // DELIBERATELY NOT `ACCOUNT_ACTION_KINDS` (#2996). That constant answers
        // "is this kind's statement recipient SUPPLIED rather than resolved";
        // this branch answers "does this kind lock an account out". The two
        // questions have the same answer today and are not the same question,
        // so collapsing them would make a future kind that suspends without a
        // supplied recipient — or carries one without suspending — silently
        // take the wrong branch. Same reasoning as SESSION_MAX_AGE_DAYS and
        // SESSION_IDLE_MAX_AGE_MINUTES being different numbers on purpose.
        if (input.actionKind === 'ACCOUNT_SUSPENDED'
            || input.actionKind === 'ACCOUNT_TERMINATED') {
            if (!input.suspendUserId) {
                // Unreachable through the route — `ActOnNoticeSchema`'s
                // refinement refuses it — and asserted here because this
                // usecase is also called directly by tests and could be
                // called by a future surface.
                //
                // A TYPED error, not `new Error`: `no direct Error throws in
                // usecases` caught that.
                //
                // The message WAS the bare code, chosen because a code lowers
                // the `no-server-authored-user-copy` count rather than merely
                // not raising it. That optimised for the ratchet and against
                // the reader: `agrent-ios` confirmed the phone shows `message`
                // verbatim for any code its own table does not carry, and this
                // code is not in it — so a farmer read «SUSPEND_TARGET_REQUIRED».
                // The Bulgarian now comes from `errors.SUSPEND_TARGET_REQUIRED`
                // and this English is the fallback if the catalogue cannot
                // load. The ratchet is unaffected either way: it exempts a
                // throw that carries a code, whatever its message says.
                throw codedBadRequest('SUSPEND_TARGET_REQUIRED', 'Name the account to suspend.');
            }
            const outcome = await suspendAccountOnTx(tx, {
                userId: input.suspendUserId,
                actor: input.actor,
                reason: input.rationale,
            });
            // P11.9 — `suspendAccountOnTx` answers `applied: false` WITHOUT
            // throwing when the named account does not exist, and this
            // transaction used to commit anyway: an ACCOUNT_SUSPENDED action,
            // a notice marked ACTIONED, a chain entry and a statement queued
            // to nobody, with nobody suspended — #1635's "recorded without
            // being performed", one level down. Refusing here rolls the whole
            // decision back. (TERMINATED already failed closed, on its
            // `tx.user.update`.)
            if (!outcome.applied) {
                throw codedBadRequest(
                    'SUSPEND_TARGET_NOT_FOUND',
                    'No account with that id exists, so nothing was recorded.',
                );
            }
            suspended = outcome.applied;

            // TERMINATED also FINALISES, owner ruling 2026-10-11. Suspension
            // alone made the Art 17 statement ("we closed your account") true
            // of access and not of the data; this makes it true of both, after
            // the 30-day grace P5.6b already operates.
            //
            // Safe against self-undo — but NOT for the reason this comment
            // used to give, and both of its claims have since been falsified.
            //
            // It said: *"a terminated account is suspended, and `getUserCtx` →
            // `getSessionOrThrow` refuses `ACCOUNT_SUSPENDED`, so the person
            // cannot reach `DELETE /api/account/deletion`"*. That was a
            // property of a DIFFERENT control, and #1667 changed it so a
            // person who had asked to leave and was later suspended could
            // still change their mind. The protection vanished with it,
            // silently, with every required check green.
            //
            // And: *"an appeal upheld afterwards has nothing left to restore"*.
            // #1676 made that false too — `liftSuspension` now stops a
            // moderator's erasure, so an appeal upheld inside the grace period
            // restores the account rather than delaying a deletion.
            //
            // What makes it safe NOW is written down rather than inherited:
            // `terminatedAt` below, which `cancelAccountDeletion` refuses on.
            // That holds even when the person had already asked to leave — the
            // case that defeated the initiator check, because
            // `requestAccountDeletionOnTx` early-returns on an existing
            // request and never writes the initiator, leaving the row `SELF`.
            // Found by agrent-ios.
            //
            // The 30-day window is still a real DSA redress deadline: after it
            // the data is gone whatever an appeal decides. Anyone shortening
            // that window is shortening an appeal window.
            if (input.actionKind === 'ACCOUNT_TERMINATED') {
                // MODERATION, which is what makes the erasure uncancellable by
                // its subject (#1671). #1654 called this helper with no
                // initiator, so a termination wrote exactly what a person
                // asking to leave writes — and the only thing then stopping a
                // self-undo was the cancel route refusing a suspended account,
                // a side effect of a different control.
                await requestAccountDeletionOnTx(tx, input.suspendUserId, 'MODERATION');

                // The TERMINATION itself, in the same transaction. Separate
                // from the erasure's initiator because a person may have asked
                // to leave FIRST, in which case the initiator stays `SELF`
                // (the helper above early-returns) and only this says the
                // account was terminated.
                await tx.user.update({
                    where: { id: input.suspendUserId },
                    data: { terminatedAt: new Date() },
                });
            }
        }
    });

    // The hash-chained platform trail (#1619), BEST-EFFORT via `afterCommit`
    // — owner ruling. The decision has already committed, so a chain-writer
    // failure must not undo it; #1287 is the precedent where that writer failed
    // on 275 of 275 attempts under one runtime, and a moderation queue that
    // cannot be worked because an audit subsystem is sick is its own compliance
    // failure with the DSA clock running.
    //
    // The cost, stated so nobody rediscovers it: there is a crash window
    // between COMMIT and the drain in which a decision exists with no chain
    // entry. The gap is REPORTED (`audit.write_failed`, plus the counter) and
    // not prevented, and a verifier cannot tell "no entry was written" from
    // "nothing happened here".
    //
    // AWAITED directly, not through `afterCommit`, and that is a correction:
    // `afterCommit` only defers when a scope is open, and a scope is opened by
    // `db-context.ts`'s helpers (`runWithAfterCommit`), not by a bare
    // `prisma.$transaction` — which is what this usecase uses. With no scope
    // it fires `void runEffect(...)`: un-awaited, fire-and-forget. So the
    // append raced the caller's next read, and my first version of the test
    // saw zero chain rows.
    //
    // Placed AFTER the transaction either way, which is the property that
    // matters: a rolled-back decision cannot leave a suspension announced in
    // the chain.
    try {
        await appendPlatformAuditEntry({
            scope: 'moderation',
            action: 'MODERATION_ACTION_RECORDED',
            actorUserId: actorUserIdFor(input.actor),
            detailsJson: {
                actionId,
                reportId: report.id,
                actionKind: input.actionKind,
                moderatorRef: moderatorRefFor(input.actor),
                subjectKind: report.subjectKind,
                subjectId,
                // The RATIONALE is not here. It is moderator free text and
                // `detailsJson` is not an encrypted column; it lives on
                // `ModerationAction.rationale`, which is.
                hasRationale: Boolean(input.rationale),
                ...(input.suspendUserId ? { suspendUserId: input.suspendUserId } : {}),
            },
        });
    } catch (err) {
        logger.error('moderation.audit_append_failed', {
            component: 'moderation',
            actionId,
            error: err instanceof Error ? err.message : String(err),
        });
    }

    logger.info('moderation.acted', {
        component: 'moderation',
        reportId: report.id,
        actionId,
        actionKind: input.actionKind,
        // WHICH KIND of actor, never the person's id: a userId in a log line
        // is a person named in telemetry, and `audit-redaction` treats an
        // attribution field as redactable for that reason. The audit CHAIN
        // carries the identity; the log carries only the door.
        actorKind: input.actor.kind,
    });

    // #1667 ruling 1 — the statement is queued automatically, not when
    // somebody remembers the console. AFTER the transaction on purpose:
    // composing it loads message catalogues from disk, and holding a database
    // transaction open across file I/O is what `afterCommit` exists to avoid.
    //
    // The recipient differs by what was acted on:
    //
    //   an ACCOUNT action   `suspendUserId` — a person, supplied and validated
    //                       by `ActOnNoticeSchema`'s refinement.
    //   a CONTENT action    the member who POSTED it (#1690, owner ruling),
    //                       resolved from the row rather than from the
    //                       request. A `PROFILE` resolves to EVERY active
    //                       owner of the farm (owner ruling 2026-12-21),
    //                       each owed their own statement; `THREAD` resolves
    //                       to nobody, for the reason `captureSnapshot` gives.
    //
    // `NONE` queues nothing: a rejected notice took no action against anybody,
    // so there is no decision to explain.
    if (input.actionKind !== 'NONE') {
        const recipientUserIds =
            (ACCOUNT_ACTION_KINDS as readonly string[]).includes(input.actionKind)
                ? (input.suspendUserId ? [input.suspendUserId] : [])
                : await resolveContentRecipients(report.subjectKind, subjectId);

        for (const recipientUserId of recipientUserIds) {
            await queueStatementForAction({
                actionId,
                recipientUserId,
                actionKind: input.actionKind,
                rationale: input.rationale,
                // The DECIDER. Queueing the statement is part of their act, so
                // the chain's two verbs name the same person rather than one
                // naming nobody.
                actor: input.actor,
            });
        }
    }

    return { actionId, status, ...(suspended === undefined ? {} : { suspended }) };
}

/**
 * Queueing a statement now lives in `./statement-queue`, re-exported here so
 * the console route and the two integration suites that import it from this
 * module are untouched.
 *
 * It moved because `account-suspension.ts` needs it for #1667's auto-queue and
 * this module already imports `suspendAccountOnTx` from there — reaching back
 * would close a cycle. Same move and same reason as `moderatorRefFor` (#1674).
 */
export { queueStatement, queueStatementForAction } from './statement-queue';

/**
 * Statements written and not yet delivered.
 *
 * The operational view this phase needs, and the reason `deliveredAt` is
 * nullable rather than a boolean: a statement that never went out is a
 * compliance failure the console has to SURFACE rather than hide, and P5's
 * exit criterion ("median notice handling under 24h") has to be measured from
 * `createdAt` to `deliveredAt` rather than asserted.
 *
 * `bodyRendered` is not returned. It is the delivered text, it is encrypted at
 * rest, and an undelivered-queue view needs to know THAT something is stuck,
 * not to re-read what it says.
 */
export async function listUndeliveredStatements(limit?: number): Promise<
    Array<{
        id: string;
        actionId: string;
        recipientUserId: string;
        locale: string;
        createdAt: Date;
        /**
         * Dispatch's failure record (#2574), so a statement dispatch has GIVEN
         * UP on reads differently from one still waiting its turn. A terminal
         * row (`deliveryFailedAt` set) stays in this view on purpose — it was
         * never delivered, and this is where that has to remain visible.
         */
        deliveryAttempts: number;
        lastAttemptAt: Date | null;
        deliveryFailedAt: Date | null;
        lastFailureReason: string | null;
    }>
> {
    return prisma.statementOfReasons.findMany({
        where: { deliveredAt: null },
        // Oldest first: the lag is the thing being measured.
        orderBy: { createdAt: 'asc' },
        take: limit ?? DEFAULT_QUEUE_PAGE,
        select: {
            id: true,
            actionId: true,
            recipientUserId: true,
            locale: true,
            createdAt: true,
            deliveryAttempts: true,
            lastAttemptAt: true,
            deliveryFailedAt: true,
            lastFailureReason: true,
        },
    });
}

/**
 * Decisions that produced NO statement of reasons — #2996.
 *
 * The MIRROR of `listUndeliveredStatements` above, and it has to be a separate
 * query rather than a filter on that one: that view ranges over statements, so
 * it structurally cannot see a decision that produced none. "Written and not
 * sent" and "never written" are different compliance failures with different
 * remedies — dispatch is stuck, versus nobody was ever going to be told.
 *
 * ## Why this is still worth having after #2955
 *
 * #2955 closed the two causes. A derived guard makes a removable kind with no
 * recipient arm unshippable, and `missingRow` logs at `warn` when a supported
 * kind's row has since been deleted. So the remaining gap is DURABILITY AND
 * QUERYABILITY, not detection: a log line is searchable until it rotates, and
 * an auditor asking "show me every moderation decision with no statement of
 * reasons" wants a query over rows. This is that query.
 *
 * ## RAW SQL, for P5.5b's reason
 *
 * There is no Prisma relation between `ModerationAction` and
 * `StatementOfReasons` — only `actionId String` with an index — so `none: {}`
 * is unavailable. The alternative to an anti-join is collecting every
 * statement's `actionId` into a `notIn`, which grows without bound; the
 * database does this under a LIMIT instead. Same decision `notice-score` made
 * for its unscored-notices queue.
 *
 * **`rationale` is deliberately not selected, and a raw query is exactly why.**
 * It is in `ENCRYPTED_FIELDS`, and the Prisma client extension is what
 * decrypts — so a raw read returns the `v1:`/`v2:` envelope. Adding it to this
 * SELECT would hand an auditor ciphertext that looks like a value, which is
 * the P8.5 inbox trap. Nothing here needs it: the question is WHICH decisions
 * went unexplained, and `actionId` is enough to go and read one properly.
 *
 * ## The filter is DERIVED
 *
 * #2996 asks for that explicitly, and its own draft SQL hardcoded three action
 * kinds — the drift it warns about. The clauses are built from
 * `ACCOUNT_ACTION_KINDS` and `STATEMENT_RECIPIENT_KINDS`, so a fourth subject
 * kind is covered by the query the moment it gains a recipient arm.
 * `expectsStatement` holds the same rule for one row, and
 * the test asserts the two agree over every enum pair — because a SQL clause
 * and a TypeScript predicate are two spellings, and this view exists because
 * two spellings diverged once already.
 *
 * Newest first, unlike its sibling: the undelivered queue is measuring LAG so
 * it reads oldest-first, while an unexplained decision is an incident and the
 * most recent one is the one somebody still has time to answer.
 */
export interface UnexplainedDecision {
    id: string;
    actionKind: string;
    subjectKind: string;
    subjectId: string;
    reportId: string | null;
    createdAt: Date;
}

export async function listDecisionsWithoutStatement(
    limit?: number,
): Promise<UnexplainedDecision[]> {
    const take = limit ?? DEFAULT_QUEUE_PAGE;

    // Bind parameters, never interpolation — and `::text` on the enum columns
    // so the comparison is against the bound strings rather than requiring a
    // cast of each literal into the enum type.
    const accountKinds = Prisma.join(
        ACCOUNT_ACTION_KINDS.map((k) => Prisma.sql`${k}`),
        ', ',
    );
    const recipientKinds = Prisma.join(
        STATEMENT_RECIPIENT_KINDS.map((k) => Prisma.sql`${k}`),
        ', ',
    );

    return prisma.$queryRaw<UnexplainedDecision[]>(Prisma.sql`
        SELECT a."id",
               a."actionKind"::text  AS "actionKind",
               a."subjectKind"::text AS "subjectKind",
               a."subjectId",
               a."reportId",
               a."createdAt"
          FROM "ModerationAction" a
          LEFT JOIN "StatementOfReasons" s ON s."actionId" = a."id"
         WHERE s."id" IS NULL
           AND a."actionKind"::text <> 'NONE'
           AND (
                a."actionKind"::text IN (${accountKinds})
                OR a."subjectKind"::text IN (${recipientKinds})
           )
         ORDER BY a."createdAt" DESC
         LIMIT ${take}
    `);
}

/**
 * How long a notice actually takes — to DECIDE, and to ANSWER (P5.4, #1595).
 *
 * ## "Measurable" was not the same as "measured"
 *
 * The statements route's docblock said P5's exit criterion "is measurable from
 * `createdAt` to `deliveredAt` rather than asserted". True, and not enough:
 * nothing computed it, so the number a regulator would ask for did not exist
 * and P5's exit ("median notice handling under 24h") could only have been
 * estimated. This is the computation.
 *
 * ## TWO clocks, because the repo defined the criterion two ways
 *
 * `docs/runbooks/dsa-moderation-contact.md` and `CLAUDE.md` said the lag runs
 * from `ContentReport.createdAt` to the `ModerationAction`. #1595's exit
 * criterion and the statements route said to `StatementOfReasons.deliveredAt`.
 * Both were written here, neither noticed the other.
 *
 * They are different duties and neither subsumes the other:
 *
 *   - **`decision`** — how fast somebody looked and decided.
 *   - **`answer`** — how fast the AFFECTED person was told why, which is the
 *     Art 17 duty: the statement of reasons goes to whoever the measure falls
 *     on. An action taken and never explained leaves them knowing nothing, so
 *     a fast `decision` with no `answer` is not a service being delivered.
 *
 * Neither is the REPORTER being told. That is Art 16(5), and it is
 * `ContentReport.outcomeNotifiedAt` (#3848), which no clock reads yet.
 *
 * Reporting both is cheaper than choosing, and choosing silently would have
 * made the published figure unfalsifiable — a reader could not tell which
 * question the number answered. `answer.n` can never exceed `decision.n`,
 * because an answer requires a decision; the gap between them IS the
 * unexplained set.
 *
 * ## `n` travels WITH every figure, and an empty set is null
 *
 * `percentile_cont` over no rows returns NULL and is left NULL. Coalescing to
 * 0 would publish "median 0 seconds" for a deployment that has answered
 * nothing — the most flattering possible reading of no data. On this VM today
 * the honest answer IS n=0 for both clocks, and that is what it says.
 *
 * `windowDays` bounds it: a lifetime median hides a regression, because a
 * service that answered quickly for a year can be failing this month and the
 * all-time figure will not move for a long while.
 *
 * The window is `[now - windowDays, now)` — closed below, OPEN above. The
 * upper bound is what makes `now` meaningful as a parameter rather than
 * decoration: a caller asking about last month must get last month, not last
 * month plus everything since.
 */
export interface HandlingClock {
    /** Notices in the window that reached this stage. 0 means the figures say nothing. */
    n: number;
    /** Null when `n` is 0. NEVER 0 — see the docblock. */
    medianSeconds: number | null;
    p90Seconds: number | null;
    /** How many of the `n` made it inside P5's 24h target. */
    withinTarget: number;
}

export interface ModerationHandlingStats {
    windowDays: number;
    /** Notices RECEIVED in the window, by status — the denominator's context. */
    noticesByStatus: Record<string, number>;
    /** `createdAt` → the first `ModerationAction`. How fast we decide. */
    decision: HandlingClock;
    /** `createdAt` → the first delivered statement. The Art 17 duty. */
    answer: HandlingClock;
    targetSeconds: number;
    /** A statement queued and never sent is a breach, not a backlog. */
    undelivered: {
        count: number;
        oldestQueuedAt: Date | null;
        oldestAgeSeconds: number | null;
    };
    /** A notice no human has been told about yet (#1599's alert queue). */
    unalerted: {
        count: number;
        oldestCreatedAt: Date | null;
    };
}

/** P5's target: a notice handled inside 24 hours. */
export const HANDLING_TARGET_SECONDS = 24 * 60 * 60;

interface ClockRow {
    decided_n: number;
    decided_median: number | null;
    decided_p90: number | null;
    decided_within: number;
    answered_n: number;
    answered_median: number | null;
    answered_p90: number | null;
    answered_within: number;
}

/**
 * Guarded on `n` rather than on the value.
 *
 * `percentile_cont` returns NULL for an empty set today; a future change that
 * made it return 0 would publish a flattering lie, and this reads the
 * denominator instead of trusting the figure.
 */
function clock(n: number, median: number | null, p90: number | null, within: number): HandlingClock {
    return {
        n,
        medianSeconds: n > 0 && median != null ? median : null,
        p90Seconds: n > 0 && p90 != null ? p90 : null,
        withinTarget: within,
    };
}

export async function moderationHandlingStats(
    windowDays = 30,
    now: Date = new Date(),
): Promise<ModerationHandlingStats> {
    const since = new Date(now.getTime() - windowDays * 24 * 60 * 60 * 1000);

    const [byStatus, rows, oldestUndelivered, oldestUnalerted, undeliveredCount, unalertedCount] =
        await Promise.all([
            prisma.contentReport.groupBy({
                by: ['status'],
                // Bounded at BOTH ends. `now` is a parameter so a caller can
                // ask about a past period, and without the upper bound such a
                // call answered for that period PLUS everything since — which
                // is not a window. Found by a mutation that SURVIVED: swapping
                // MIN for MAX on the delivery timestamp moved one notice's lag
                // and no window could be made narrow enough to show it.
                where: { createdAt: { gte: since, lt: now } },
                _count: { _all: true },
            }),
            // Raw SQL because the join is string columns, not foreign keys —
            // deliberately, per `prisma/schema/social.prisma`'s header: an FK
            // would have forced an `onDelete`, and `Cascade` would destroy the
            // moderation record of a resolved case. Prisma cannot traverse a
            // relation the schema does not declare.
            //
            // Casts in SQL rather than conversion in TS: `percentile_cont` over
            // numeric returns a Prisma `Decimal` and `COUNT` a `BigInt`,
            // neither of which is a JSON number.
            prisma.$queryRaw<ClockRow[]>`
                WITH per_notice AS (
                    SELECT r."id",
                           r."createdAt"          AS received_at,
                           MIN(a."createdAt")     AS decided_at,
                           MIN(s."deliveredAt")   AS answered_at
                      FROM "ContentReport" r
                      JOIN "ModerationAction" a
                        ON a."reportId" = r."id"
                      -- LEFT, and the IS NOT NULL belongs in the ON clause: a
                      -- decided-but-unanswered notice must survive into the
                      -- decision figures instead of vanishing from both.
                      LEFT JOIN "StatementOfReasons" s
                        ON s."actionId" = a."id"
                       AND s."deliveredAt" IS NOT NULL
                     WHERE r."createdAt" >= ${since}
                       AND r."createdAt" < ${now}
                     GROUP BY r."id", r."createdAt"
                )
                SELECT
                    COUNT(decided_at)::int AS decided_n,
                    percentile_cont(0.5) WITHIN GROUP (
                        ORDER BY EXTRACT(EPOCH FROM (decided_at - received_at))
                    )::double precision AS decided_median,
                    percentile_cont(0.9) WITHIN GROUP (
                        ORDER BY EXTRACT(EPOCH FROM (decided_at - received_at))
                    )::double precision AS decided_p90,
                    COUNT(*) FILTER (
                        WHERE decided_at - received_at <= interval '24 hours'
                    )::int AS decided_within,
                    COUNT(answered_at)::int AS answered_n,
                    percentile_cont(0.5) WITHIN GROUP (
                        ORDER BY EXTRACT(EPOCH FROM (answered_at - received_at))
                    )::double precision AS answered_median,
                    percentile_cont(0.9) WITHIN GROUP (
                        ORDER BY EXTRACT(EPOCH FROM (answered_at - received_at))
                    )::double precision AS answered_p90,
                    COUNT(*) FILTER (
                        WHERE answered_at - received_at <= interval '24 hours'
                    )::int AS answered_within
                  FROM per_notice
            `,
            prisma.statementOfReasons.findMany({
                where: { deliveredAt: null },
                orderBy: { createdAt: 'asc' },
                take: 1,
                select: { createdAt: true },
            }),
            prisma.contentReport.findMany({
                where: { alertedAt: null },
                orderBy: { createdAt: 'asc' },
                take: 1,
                select: { createdAt: true },
            }),
            prisma.statementOfReasons.count({ where: { deliveredAt: null } }),
            prisma.contentReport.count({ where: { alertedAt: null } }),
        ]);

    const r = rows[0];
    const queuedAt = oldestUndelivered[0]?.createdAt ?? null;

    return {
        windowDays,
        noticesByStatus: Object.fromEntries(byStatus.map((g) => [g.status, g._count._all])),
        decision: clock(
            r?.decided_n ?? 0,
            r?.decided_median ?? null,
            r?.decided_p90 ?? null,
            r?.decided_within ?? 0,
        ),
        answer: clock(
            r?.answered_n ?? 0,
            r?.answered_median ?? null,
            r?.answered_p90 ?? null,
            r?.answered_within ?? 0,
        ),
        targetSeconds: HANDLING_TARGET_SECONDS,
        undelivered: {
            count: undeliveredCount,
            oldestQueuedAt: queuedAt,
            oldestAgeSeconds: queuedAt
                ? Math.floor((now.getTime() - queuedAt.getTime()) / 1000)
                : null,
        },
        unalerted: {
            count: unalertedCount,
            oldestCreatedAt: oldestUnalerted[0]?.createdAt ?? null,
        },
    };
}

/**
 * Reverse a `CONTENT_REMOVED` — #2867.
 *
 * ## Keyed on the ACTION, not on the subject
 *
 * The caller names the removal's `actionId` and nothing else. The subject is
 * read off that row, which is the same refusal P5.4a already makes for
 * `actOnNotice`: *"a caller-supplied subject would let an action be recorded
 * against content it was not about"*. Here it would be worse — a restore
 * addressed by subject could un-hide a listing no appeal ever concerned,
 * because `removedByModerationAt` carries no record of WHICH decision set it.
 *
 * ## A SECOND action row, never a mutation of the first
 *
 * #1619 appends a chain entry per action, so rewriting the original's kind
 * would leave `PlatformAuditLog` asserting a decision the table no longer
 * holds — and `platform_audit_log_immutable` would refuse the correction.
 * Art 17 also owes a statement per decision: "we removed your listing" and
 * "we have restored it" are two communications, and the second is the one an
 * appeal produces.
 *
 * ## Three outcomes, and only one of them writes
 *
 *   the subject is GONE          refuse — `MODERATION_SUBJECT_GONE`
 *   it is already visible        return `restored: false`, write NOTHING
 *   it was hidden                clear the column, write the action, queue
 *                                the statement
 *
 * The middle one is the idempotence, and it deliberately does not write a
 * second `CONTENT_RESTORED`. A removal keyed on an action is ONE appeal; two
 * restores of it are the same appeal twice, unlike two notices about one
 * listing, which are two genuine decisions and both get their row (#2865).
 * Writing a row per call would put an unbounded number of identical "we have
 * restored it" statements in front of one person.
 *
 * ## What it does NOT touch
 *
 * `ContentReport.status` stays ACTIONED. The notice WAS acted on, and the
 * action was later reversed — which is what the second row records. Moving it
 * back to RECEIVED would put a decided notice into the triage queue and ask a
 * moderator to decide it again.
 */
export async function restoreRemovedContent(input: {
    actionId: string;
    rationale: string;
    actor: ModerationActor;
}): Promise<{ restoreActionId: string | null; restored: boolean }> {
    const action = await prisma.moderationAction.findUnique({
        where: { id: input.actionId },
        select: {
            id: true,
            actionKind: true,
            subjectKind: true,
            subjectId: true,
            reportId: true,
        },
    });
    // Absent reads as absent, like `actOnNotice`'s missing notice: a platform
    // admin is entitled to that difference, where a public route would be an
    // enumeration oracle.
    if (!action) {
        // A 404 on BOTH doors (#3758 review): the body was well-formed and the
        // id names nothing. It is THROWN, never reported as a null id — a NULL
        // `restoreActionId` means "already visible", which is a success.
        throw codedNotFound(
            'MODERATION_ACTION_NOT_FOUND',
            'That moderation action was not found.',
        );
    }
    // ONLY a removal is reversible by this verb. A suspension is lifted by
    // `liftSuspension` (#1676) and `NONE` removed nothing — so either would be
    // a restore with nothing to restore, announced to somebody by an Art 17
    // statement. `CONTENT_RESTORED` is excluded for a different reason: it is
    // already a reversal, and restoring one would be an appeal against an
    // appeal with no second removal in between.
    if (action.actionKind !== 'CONTENT_REMOVED') {
        throw codedBadRequest(
            'MODERATION_ACTION_NOT_REVERSIBLE',
            'Only a content removal can be restored.',
        );
    }

    const restoreActionId = `ma-${randomUUID()}`;
    let restored = false;

    // RESOLVED BEFORE THE TRANSACTION. `resolveContentRecipients` reads through
    // the GLOBAL client, so calling it inside an open transaction would want a
    // SECOND pool connection while the first is held — #1191's P0.8 deadlock
    // at `PG_POOL_MAX` 12. It needs only the subject, which the action row
    // above already gave us.
    const recipientUserIds = await resolveContentRecipients(
        action.subjectKind,
        action.subjectId,
    );

    await prisma.$transaction(async (tx) => {
        const state = await readRemovalState(tx, action.subjectKind, action.subjectId);
        if (state === 'gone') {
            throw codedBadRequest(
                'MODERATION_SUBJECT_GONE',
                'That content is no longer there to restore.',
            );
        }
        if (state === 'visible') return;

        await clearRemovalOnTx(tx, action.subjectKind, action.subjectId);
        await tx.moderationAction.create({
            data: {
                id: restoreActionId,
                // The SAME notice. A reversal belongs to the case it reverses,
                // so "what happened to this notice" is one query rather than a
                // join nobody will think to write.
                reportId: action.reportId,
                moderatorRef: moderatorRefFor(input.actor),
                actionKind: 'CONTENT_RESTORED',
                subjectKind: action.subjectKind,
                subjectId: action.subjectId,
                rationale: sanitizePlainText(input.rationale),
            },
        });
        restored = true;
    });

    if (!restored) return { restoreActionId: null, restored: false };

    // AFTER the commit, and best-effort, for #1619's reasons verbatim: this is
    // a bare `prisma.$transaction`, which opens no `db-context` scope, so
    // `afterCommit` would fire un-awaited. And a chain-writer failure must not
    // undo a restore — an appeal upheld and then rolled back because an audit
    // subsystem was sick is its own compliance failure.
    try {
        await appendPlatformAuditEntry({
            scope: 'moderation',
            action: 'MODERATION_CONTENT_RESTORED',
            actorUserId: actorUserIdFor(input.actor),
            detailsJson: {
                restoreActionId,
                reversedActionId: action.id,
                subjectKind: action.subjectKind,
                moderatorRef: moderatorRefFor(input.actor),
                // Never the rationale: `detailsJson` is not an encrypted
                // column, and the reason lives on `ModerationAction.rationale`,
                // which is. #1619 draws this line.
                hasRationale: input.rationale.trim().length > 0,
            },
        });
    } catch (err) {
        logger.error('moderation.restore_chain_append_failed', {
            component: 'moderation',
            restoreActionId,
            error: err instanceof Error ? err.message : String(err),
        });
    }

    // The Art 17 FOLLOW-UP. The person was told their content was removed, so
    // they are owed the correction — and it goes to the same recipient the
    // removal's statement went to, resolved the same way rather than
    // remembered from the first row.
    for (const recipientUserId of recipientUserIds) {
        await queueStatementForAction({
            actionId: restoreActionId,
            recipientUserId,
            actionKind: 'CONTENT_RESTORED',
            rationale: input.rationale,
            actor: input.actor,
        });
    }

    return { restoreActionId, restored: true };
}

/** Is the subject hidden, visible, or not there at all? */
async function readRemovalState(
    tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0],
    subjectKind: string,
    subjectId: string,
): Promise<'hidden' | 'visible' | 'gone'> {
    const row =
        subjectKind === 'LISTING'
            ? await tx.exchangeListing.findUnique({
                where: { id: subjectId },
                select: { removedByModerationAt: true },
            })
            : subjectKind === 'MESSAGE'
                ? await tx.exchangeMessage.findUnique({
                    where: { id: subjectId },
                    select: { removedByModerationAt: true },
                })
                : subjectKind === 'CHANNEL_POST'
                    ? await tx.channelPost.findUnique({
                        where: { id: subjectId },
                        select: { removedByModerationAt: true },
                    })
                    : subjectKind === 'PROFILE'
                        ? await tx.farmBrand.findUnique({
                            where: { id: subjectId },
                            select: { removedByModerationAt: true },
                        })
                        : null;
    // A kind with no arm reads as GONE rather than throwing, and that is the
    // honest answer: `REMOVABLE_SUBJECT_KINDS` is what decides which kinds can
    // be removed at all, so a removal of some other kind cannot exist for this
    // verb to reverse.
    //
    // Which is also why an arm here must land in the SAME change as the one in
    // `clearRemovalOnTx`: with the clear arm and not this one, every restore of
    // a channel post would refuse with `MODERATION_SUBJECT_GONE` while the post
    // sat there hidden — fail-closed, and wrong.
    if (!row) return 'gone';
    return row.removedByModerationAt === null ? 'visible' : 'hidden';
}

/** Clear the hiding column. The mirror of `removeSubjectOnTx`. */
async function clearRemovalOnTx(
    tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0],
    subjectKind: string,
    subjectId: string,
): Promise<void> {
    // `removedByModerationAt: { not: null }` in the WHERE, so a concurrent
    // restore cannot double-clear — and the state read above already decided
    // this row was hidden, which makes the two together a compare-and-set
    // rather than a blind write.
    if (subjectKind === 'LISTING') {
        await tx.exchangeListing.updateMany({
            where: { id: subjectId, removedByModerationAt: { not: null } },
            data: { removedByModerationAt: null },
        });
        return;
    }
    if (subjectKind === 'MESSAGE') {
        await tx.exchangeMessage.updateMany({
            where: { id: subjectId, removedByModerationAt: { not: null } },
            data: { removedByModerationAt: null },
        });
        return;
    }
    if (subjectKind === 'CHANNEL_POST') {
        // The `{ not: null }` guard is what makes `restored: false` meaningful
        // — #2867's rule that restoring something already visible writes
        // nothing and says so, rather than reporting a reversal that reversed
        // nothing.
        //
        // It also ends an AUTOMATIC hide (#3878): a moderator restoring the
        // post has reviewed it, and the automatic hide lasts only until a
        // person does. It never touches `deletedAt`, the AUTHOR's retraction —
        // a moderator undoing that would republish something its writer took
        // down.
        const restoredHere = await tx.channelPost.updateMany({
            where: { id: subjectId, removedByModerationAt: { not: null } },
            data: { removedByModerationAt: null },
        });
        if (restoredHere.count > 0) {
            await tx.channelPost.updateMany({
                where: { id: subjectId, autoHiddenAt: { not: null } },
                data: { autoHiddenAt: null },
            });
        }
        return;
    }
    if (subjectKind === 'PROFILE') {
        // Lift the hold, then bring the page back ONLY if the owner's own
        // switch still says published — `reprojectFarmBrandOnTx` decides, so a
        // restore never publishes a page its owner withdrew in the meantime.
        // Same transaction, so "restored" in the Art 17 follow-up is true at
        // COMMIT.
        const brand = await tx.farmBrand.findUnique({
            where: { id: subjectId },
            select: { id: true, tenantId: true },
        });
        if (!brand) return;
        const { count } = await tx.farmBrand.updateMany({
            where: { id: brand.id, removedByModerationAt: { not: null } },
            data: { removedByModerationAt: null },
        });
        if (count > 0) await reprojectFarmBrandOnTx(tx, brand.tenantId);
        return;
    }
    // Unreachable — `readRemovalState` answered `gone` for anything else.
    throw codedBadRequest(
        'MODERATION_ACTION_NOT_PERFORMABLE',
        'This platform cannot carry out that outcome.',
    );
}
