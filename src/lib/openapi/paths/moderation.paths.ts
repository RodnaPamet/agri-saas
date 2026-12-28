/**
 * The moderation console — `/api/admin/moderation/*` (P5.4a, #1595).
 *
 * Platform-admin-key gated, like every other `admin/*` surface. Documented
 * because `openapi-paths-complete` requires it and because the two things a
 * reader most needs to know are not visible from the shapes: who the moderator
 * is recorded as, and why the statements endpoint is a queue.
 */
import { z } from '@/lib/openapi/zod';
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';

import {
    ActOnNoticeSchema,
    BanFromChannelSchema,
    LiftChannelBanSchema,
    QueueStatementSchema,
    RestoreContentSchema,
} from '@/lib/schemas';
import { op, codedErrorResponses } from './helpers';

const KEY_GATE =
    '\n\n**Platform-admin key**, not a tenant permission. Every role in the enum is '
    + 'tenant-scoped, so `admin.manage` would let an ADMIN of any one farm read every '
    + 'other farm’s notices — which is also why the underlying tables deny `app_user` '
    + 'outright rather than relying on this route to filter.';

const QueuedNoticeSchema = z
    .object({
        id: z.string(),
        createdAt: z.string().datetime({ offset: true }),
        subjectKind: z.enum(['LISTING', 'MESSAGE', 'PROFILE', 'THREAD']),
        subjectId: z.string(),
        reasonCode: z.string(),
        status: z.string(),
        anonymous: z.boolean().openapi({
            description:
                'Whether the notifier gave an id. **Never which one** — `reporterUserId` is not returned. A moderator decides on the CONTENT, and knowing who reported it invites deciding on the reporter. This flag is returned because it changes whether there is anyone to answer to.',
        }),
        detail: z.string().nullable().openapi({
            description: 'The notifier’s own words, sanitised on the write path. `null` when they wrote nothing, or wrote only markup.',
        }),
        snapshot: z
            .object({
                capturedAt: z.string().datetime({ offset: true }),
                captureError: z.string().nullable(),
            })
            .nullable()
            .openapi({
                description:
                    'Whether evidence was captured and, if not, why. `SUBJECT_NOT_FOUND` means the content was gone before the capture ran — the normal case for a notice about something real — and `SUBJECT_KIND_NOT_CAPTURABLE` means that surface has no capture path yet. The two are distinct so a deleted listing is not confused with a gap in our own code. `SUBJECT_NOT_VISIBLE` means a LISTING exists but was hidden when the notice arrived — withdrawn, expired, suppressed for its seller\u2019s account deletion, or removed by a moderator — so its content was deliberately NOT copied: the notifier could not have seen it.',
            }),
        farm: z
            .object({
                displayName: z.string().nullable(),
                handle: z.string().nullable(),
                handleChanged: z.boolean(),
            })
            .nullable()
            .openapi({
                description:
                    'For a PROFILE notice, the farm a decision would ACT ON — the one its handle named when the notice was filed — as it stands now: its current public name and address. `handleChanged` is true when that address is no longer the `subjectId` the notifier reported, i.e. the farm renamed and the old address may now belong to a different farm, so a moderator must not judge the page at `/f/{subjectId}`. NULL for every other kind, and for a page that was not live when the notice was filed (a removal of such a notice refuses `MODERATION_SUBJECT_GONE`).',
            }),
        latestAction: z
            .object({ id: z.string(), actionKind: z.string() })
            .nullable()
            .openapi({
                description:
                    'The newest decision recorded on this notice, or NULL while it is undecided. '
                    + 'Its `id` is the action id the restore and statement forms ask for.',
            }),
        channelBan: z
            .object({
                channelNameBg: z.string(),
                channelNameEn: z.string(),
                banned: z.boolean(),
                banActionId: z.string().nullable(),
            })
            .nullable()
            .openapi({
                description:
                    'For a CHANNEL_POST notice, whether the post\u2019s author is banned from its channel now, by any decision (#3785). `banActionId` is the newest ban decision, which is what lifting it names. NULL for every other kind, and when there is nobody to ban: an automatic card, or an author whose account was erased.',
            }),
    })
    .openapi('QueuedNotice', { description: 'A notice as the triage queue shows it.' });

export function registerModerationPaths(registry: OpenAPIRegistry): void {
    op(registry, {
        method: 'get',
        path: '/api/admin/moderation/notices',
        operationId: 'listModerationNotices',
        summary: 'Moderation — the triage queue',
        description:
            'Notices awaiting or past triage, **oldest first within a status**. That ordering is the operational one: P5’s exit criterion is a median handling time, and a newest-first queue optimises the wrong end of it. ACTIONED and REJECTED are **newest first**: nothing waits there, and they are read to restore, or to add a channel ban to a notice just decided.'
            + '\n\nFilter with `?status=RECEIVED|TRIAGED|ACTIONED|REJECTED`.'
            + KEY_GATE,
        tags: ['Moderation'],
        success: {
            status: 200,
            description: 'The queue.',
            schema: z.object({ notices: z.array(QueuedNoticeSchema) }),
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/admin/moderation/notices',
        operationId: 'actOnModerationNotice',
        summary: 'Moderation — record a decision on a notice',
        description:
            'Writes a `ModerationAction` and moves the notice’s status, in ONE transaction. A notice marked ACTIONED with no action row, or an action whose notice still reads RECEIVED, are both states a queue cannot tell from a crash — so neither is reachable.'
            + '\n\n`actionKind: "NONE"` is a real outcome, not a no-op: "looked and did nothing" must be distinguishable from "never looked", and it moves the notice to REJECTED — the judgement.'
            + '\n\n**The moderator is taken from the verified key and is never read from the body.** It records which key GENERATION authorised the action (current or previous), which narrows a compromise window to one side of a rotation. It is deliberately **not a person**: there is one platform key for every operator, so a regulator asking "who decided this" gets "somebody holding the key". Per-moderator attribution needs per-moderator credentials — tracked in #2735. (P5.8 was expected to own this and closed without it: `verifyPlatformApiKey` still returns a key generation and no person.)'
            + '\n\nThe subject is denormalised from the notice, so an action cannot be recorded against content it was not about. `rationale` is REQUIRED — unlike a notice’s `detail`, because a decision without a reason is what Art 17 exists to prevent, and it is the text the statement is built from.'
            + '\n\n**`CONTENT_REMOVED` REMOVES THE CONTENT**, in the same transaction as the decision (#2865). It did not until then: the action row was written, the notice read ACTIONED, and `statement-dispatch` delivered an Art 17 statement saying «Премахнахме съдържанието.» while the listing or message stayed live and visible. The rule P5.9 set for the account kinds applies here verbatim — the outcome cannot be recorded without being performed.'
            + '\n\nSo four outcomes can be REFUSED, and a refusal writes nothing at all:'
            + '\n- `MODERATION_ACTION_NOT_PERFORMABLE` — `CONTENT_REMOVED` on a `THREAD` or `DIRECT_MESSAGE`, whose removable surface nobody has decided (or, for a direct message, the owner ruled suspension the remedy). It is a property of the action/subject PAIR, which is why no enum can express it. `NONE` is always available and is what "looked and could do nothing" means.'
            + '\n- `MODERATION_SUBJECT_GONE` — the notice names content that is not there. A notice may name an id nothing has (`captureSnapshot` records `SUBJECT_NOT_FOUND` for exactly that, and the reporter cannot tell it from success), and recording a removal against it would deliver a statement about content we never had.'
            + '\n- `SUSPEND_TARGET_NOT_FOUND` — `ACCOUNT_SUSPENDED` naming a `suspendUserId` no account has. Recording it would mark the notice ACTIONED and queue a statement to nobody while suspending nobody (P11.9).'
            + '\n- `CHANNEL_BAN_TARGET_NOT_FOUND`: `CHANNEL_BANNED` on a post with nobody to ban, i.e. an automatic card or an author whose account was erased (#3785).'
            + '\n\n**A `PROFILE` is a public farm page, named by its HANDLE** (owner ruling 2026-12-21). Removing it takes `/f/{handle}` down at commit — the public projection, its images and its directory entry together — and holds it down: the owner cannot publish over it (`FARM_BRAND_REMOVED_BY_MODERATION`) until a restore lifts the hold, which brings the page back only if the owner had left it published. Every ACTIVE OWNER of the farm receives their own Art 17 statement, in their own language.'
            + '\n\nRemoving twice is IDEMPOTENT: two notices about one listing is the ordinary case and the second moderator must be able to close theirs. A removal is a nullable timestamp rather than a delete, because an Art 17 statement carries redress — the restore ROUTE is #2867.'
            + '\n\n404 when the notice does not exist. Unlike the public notice route, a platform admin is entitled to that difference — there it would be an enumeration oracle.'
            + '\n\n**A notice is decided ONCE.** One already ACTIONED or REJECTED is refused with 409 `NOTICE_ALREADY_DECIDED` and nothing is written — a double submit, or two moderators on one notice, used to record a second action and queue a second statement of reasons about one decision. The check is repeated inside the transaction, so two concurrent decisions record exactly one. Reversing a removal is the restore route, which is its own decision.'
            + KEY_GATE,
        tags: ['Moderation'],
        body: ActOnNoticeSchema,
        extraResponses: codedErrorResponses({
            409: '`NOTICE_ALREADY_DECIDED` — the notice is already ACTIONED or REJECTED. Nothing was written.',
        }),
        success: {
            status: 201,
            description: 'The action was recorded and the notice moved.',
            schema: z.object({
                actionId: z.string(),
                status: z.enum(['RECEIVED', 'TRIAGED', 'ACTIONED', 'REJECTED']),
            }),
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/admin/moderation/restore',
        operationId: 'restoreRemovedContent',
        summary: 'Moderation — reverse a content removal',
        description:
            'Clears `removedByModerationAt` on the subject of a `CONTENT_REMOVED`, records a SECOND `ModerationAction` (`CONTENT_RESTORED`) and queues the Art 17 follow-up statement — all in one transaction (#2867).'
            + '\n\n**Addressed by the ACTION id of the removal, not by its subject.** `removedByModerationAt` carries no record of WHICH decision set it, so a restore addressed by subject could un-hide a listing no appeal ever concerned. The subject is read off the action row, which is the same refusal the notices route makes by denormalising it from the notice rather than accepting it from the body.'
            + '\n\nA SECOND row rather than a mutation of the first: #1619 appends a chain entry per action, so rewriting the original\'s kind would leave `PlatformAuditLog` asserting a decision the table no longer holds — and `platform_audit_log_immutable` would refuse the correction. Art 17 also owes a statement per decision, and an appeal history is what an appeal process is for.'
            + '\n\n`restored: false` with a null `restoreActionId` means the content was ALREADY visible — an appeal upheld twice. The call succeeds and writes nothing: one removal keyed on one action is one appeal, unlike two notices about one listing, which are two decisions and both get their row.'
            + '\n\nThe notice itself stays **ACTIONED**. It WAS acted on and the action was later reversed, which the second row records; moving it back to RECEIVED would put a decided notice into the triage queue.'
            + '\n\nRefusals, and each writes nothing at all:'
            + '\n- `MODERATION_ACTION_NOT_FOUND` — no such action.'
            + '\n- `MODERATION_ACTION_NOT_REVERSIBLE` — the action is not a `CONTENT_REMOVED`. A suspension is lifted by its own verb (#1676) and `NONE` removed nothing, so either would be a reversal of nothing, announced to somebody by a statement of reasons. A `CONTENT_RESTORED` is refused for a different reason: it is already a reversal.'
            + '\n- `MODERATION_SUBJECT_GONE` — the content no longer exists, so "we have restored it" would be about a listing nobody can see.'
            + KEY_GATE,
        tags: ['Moderation'],
        body: RestoreContentSchema,
        extraResponses: codedErrorResponses({
            400: 'MODERATION_ACTION_NOT_REVERSIBLE or MODERATION_SUBJECT_GONE.',
            404: 'MODERATION_ACTION_NOT_FOUND — no such action.',
        }),
        success: {
            status: 200,
            description: 'The restore was applied, or the content was already visible.',
            schema: z.object({
                restoreActionId: z.string().nullable(),
                restored: z.boolean(),
            }),
        },
    });

    op(registry, {
        method: 'get',
        path: '/api/admin/moderation/statements',
        operationId: 'listUndeliveredStatements',
        summary: 'Moderation — statements not yet delivered',
        description:
            'Art 17 statements written and not yet sent, oldest first.'
            + '\n\n**This is the drain queue, and surfacing it is part of the duty.** A statement that never went out is a compliance failure, and what makes it dangerous is that nothing else would show it: the action is recorded, the notice reads ACTIONED, and the recipient simply never heard. The lag from `createdAt` to `deliveredAt` is also how P5’s median-handling criterion is measured rather than asserted.'
            + '\n\n`bodyRendered` is NOT returned. It is the delivered text, encrypted at rest, and this view needs to know THAT something is stuck rather than to re-read what it says.'
            + '\n\n**Dispatch\u2019s failure record (#2574).** `deliveryAttempts`, `lastAttemptAt`, `lastFailureReason` and `deliveryFailedAt` say whether a row is waiting its turn or has stopped being tried. A row with `deliveryFailedAt` set is TERMINAL — its recipient or action is gone, the account has no mailbox, or the send failed five times — and stays here on purpose, because it was never delivered. `lastFailureReason` is a code (`no_recipient`, `no_recipient_mailbox`, `action_missing`, `action_unreadable`, `send_failed`), never a provider message.'
            + KEY_GATE,
        tags: ['Moderation'],
        success: {
            status: 200,
            description: 'Undelivered statements.',
            schema: z.object({
                statements: z.array(
                    z.object({
                        id: z.string(),
                        actionId: z.string(),
                        recipientUserId: z.string(),
                        locale: z.string(),
                        createdAt: z.string().datetime({ offset: true }),
                        deliveryAttempts: z.number().int().optional(),
                        lastAttemptAt: z.string().datetime({ offset: true }).nullable().optional(),
                        deliveryFailedAt: z.string().datetime({ offset: true }).nullable().optional(),
                        lastFailureReason: z.string().nullable().optional(),
                    }),
                ),
            }),
        },
    });

    op(registry, {
        method: 'get',
        path: '/api/admin/moderation/unexplained-decisions',
        operationId: 'listDecisionsWithoutStatement',
        summary: 'Moderation — decisions that produced no statement of reasons',
        description:
            'The MIRROR of the undelivered queue above, newest first.'
            + '\n\n**Necessarily a separate query.** That view ranges over '
            + '`StatementOfReasons`, so it structurally cannot see a decision that '
            + 'produced none — and "written and not sent" and "never written" are '
            + 'different compliance failures with different remedies.'
            + '\n\n**Why it still exists after #2955.** That change closed both causes: '
            + 'a derived guard makes a removable kind with no recipient arm unshippable, '
            + 'and a `warn` fires when a supported kind\u2019s row has since been deleted. '
            + 'What remains is durability and queryability — a log line is searchable '
            + 'until it rotates, and an auditor asking "show me every moderation decision '
            + 'with no statement of reasons" wants a query over rows.'
            + '\n\n**The filter is DERIVED** from `ACCOUNT_ACTION_KINDS` and '
            + '`STATEMENT_RECIPIENT_KINDS`. `NONE` is excluded (a rejected notice took no '
            + 'action, so it has nothing to explain) and so are the recipientless subject '
            + 'kinds, whose statement was never possible.'
            + '\n\n`rationale` is NOT returned: it is encrypted at rest and this view '
            + 'reads rows raw, so selecting it would return the envelope rather than a '
            + 'value. `id` is enough to go and read the action properly.'
            + '\n\nThere is a session-gated twin at '
            + '`/api/t/{tenantSlug}/admin/moderation/unexplained-decisions` for the '
            + 'console; this one is for scripts. Neither is a fallback for the other.'
            + KEY_GATE,
        tags: ['Moderation'],
        success: {
            status: 200,
            description: 'Decisions with no statement of reasons, newest first.',
            schema: z.object({
                decisions: z.array(
                    z.object({
                        id: z.string(),
                        actionKind: z.string(),
                        subjectKind: z.string(),
                        subjectId: z.string(),
                        reportId: z.string().nullable(),
                        createdAt: z.string().datetime({ offset: true }),
                    }),
                ),
            }),
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/admin/moderation/statements',
        operationId: 'queueStatementOfReasons',
        summary: 'Moderation — queue a statement of reasons',
        description:
            'Writes the Art 17 statement with `deliveredAt` NULL. **The row IS the outbox**: `NotificationOutbox` is tenant-scoped with a non-nullable `tenantId`, and a statement is addressed to a PERSON who may have no farm or several — resolving one would be inventing a tenant for a person-scoped obligation.'
            + '\n\nStored **rendered** rather than as a template reference, following the `NotificationOutbox` precedent: what was sent is a fact, and re-rendering later from a since-changed template would answer a different question. **The body supplied here is therefore a DRAFT** — dispatch replaces it with the text it actually sent, in the recipient’s language, so the stored row stays that fact rather than a guess at it.'
            + '\n\n`recipientUserId` IS supplied, unlike the moderator. The subject of an action is content — a removed listing names a farm — so who is entitled to the statement is a judgement the moderator makes, and guessing who receives a legal notice is worse than being told.'
            + '\n\n**`locale` on this body is a HINT that dispatch overwrites.** Art 17 says "in the recipient’s language", and a console default is not that — so `statement-dispatch` resolves the recipient’s own `uiLanguage` at SEND time, composes the final text then, and writes both the resolved locale and the delivered body back. It defaults to `bg` here only so the queued row is never NULL.'
            + KEY_GATE,
        tags: ['Moderation'],
        body: QueueStatementSchema,
        extraResponses: codedErrorResponses({
            400: '`STATEMENT_ACTION_NOT_FOUND` — no moderation action has `actionId`; `STATEMENT_RECIPIENT_NOT_FOUND` — no account has `recipientUserId`. Refused before anything is written: a statement naming either could never be sent, and would sit in the undelivered view as if it were merely waiting.',
        }),
        success: {
            status: 201,
            description: 'The statement is queued for delivery.',
            schema: z.object({ statementId: z.string() }),
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/admin/moderation/suspensions',
        operationId: 'suspendAccount',
        summary: 'Moderation — suspend an account',
        description:
            'Withholds an account\u2019s access immediately. The suspension is read on EVERY authenticated request, so it takes effect on the next one rather than at the next token refresh.'
            + '\n\n**This exists alongside the notice route rather than instead of it.** Recording `ACCOUNT_SUSPENDED` on a notice already suspends the named account, in the same transaction \u2014 recording that outcome without performing it was a real defect (#1635), where the console reported success, the Art 17 statement told the recipient they could not post, and nothing withheld anything. What a notice cannot do is LIFT a suspension (an upheld appeal has no notice to act on) or suspend an account found abusive by a pattern across many subjects rather than by one report.'
            + '\n\n`userId` is supplied, never derived. A notice names CONTENT \u2014 a reported listing belongs to a farm whose members are several \u2014 so which account to withhold from is a judgement a moderator makes, the same reasoning that puts `recipientUserId` on a statement.'
            + '\n\nIdempotent: suspending an already-suspended account returns `alreadySuspended: true` and does NOT re-stamp the original timestamp, which is what an appeal and a regulator both date from. 404 when no such account exists \u2014 a platform admin is entitled to that difference.'
            + '\n\nAudited to the `moderation` scope of `PlatformAuditLog`. `reason` is accepted and deliberately NOT stored there: only whether there was one, because `detailsJson` is not an encrypted column and the rationale belongs on `ModerationAction.rationale`, which is.'
            + KEY_GATE,
        tags: ['Moderation'],
        body: z
            .object({
                userId: z.string(),
                reason: z.string().openapi({
                    description:
                        'Why. REQUIRED since #1667 — it becomes the `rationale` of ' +
                        'the `ModerationAction` this route records, which is encrypted ' +
                        'at rest and is what an Art 17 statement of reasons is composed ' +
                        'from. A decision that withholds a farm from a person is not ' +
                        'recordable without one.\n\n' +
                        'It was optional and the text was DISCARDED: only ' +
                        '`hasReason: true|false` reached the platform audit chain, under ' +
                        'a comment correctly saying the rationale belongs on ' +
                        '`ModerationAction.rationale` — a row this path never created.',
                }),
            })
            .openapi('SuspendAccount', {
                description:
                    'The account to withhold access from, and WHY. Both required.',
            }),
        success: {
            status: 200,
            description: 'The account is suspended.',
            schema: z.object({
                suspended: z.boolean(),
                alreadySuspended: z.boolean(),
                sessionsRevoked: z.number().int().openapi({
                    description:
                        'Live `UserSession` rows stamped revoked. Zero is normal \u2014 they may simply not be signed in.',
                }),
            }),
        },
    });

    op(registry, {
        method: 'delete',
        path: '/api/admin/moderation/suspensions',
        operationId: 'liftAccountSuspension',
        summary: 'Moderation — lift a suspension',
        description:
            'Restores access on the next request. This is the DSA redress path: a suspension with no way back is a permanent ban wearing a temporary name.'
            + '\n\nTakes a BODY rather than a path or query parameter, for the reason P5.2b\u2019s unblock route does: iOS logs the full URL including the query string, unsuppressably, so a third party\u2019s user id in a device log is the disclosure this phase exists to prevent.'
            + '\n\n`sessionVersion` is NOT decremented and revoked sessions are NOT restored. Both are one-way: reinstatement returns the ability to sign in, not the credentials that existed before \u2014 un-revoking one would resurrect a session that may since have been shared or captured.'
            + '\n\nThe person is emailed, in their language, that they can use their account again. Lifting a suspension that was not there emails nobody.'
            + KEY_GATE,
        tags: ['Moderation'],
        body: z
            .object({ userId: z.string() })
            .openapi('LiftAccountSuspension', {
                description: 'The account to reinstate.',
            }),
        success: {
            status: 200,
            description: 'The suspension is lifted.',
            schema: z.object({
                suspended: z.boolean(),
                wasSuspended: z.boolean().openapi({
                    description:
                        'False when the account was not suspended \u2014 the call is idempotent rather than an error.',
                }),
            }),
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/admin/moderation/channel-bans',
        operationId: 'banFromChannel',
        summary: 'Ban a reported post\u2019s author from its channel',
        description:
            '**`POST` adds a ban to a notice that was already acted on**: the usual pair is removing the post, then banning its author. On an undecided notice send `CHANNEL_BANNED` as the decision instead.'
            + '\n\nThe channel and the person come from the post, so neither is a field. '
            + 'Records a `CHANNEL_BANNED` action on the same case and queues the Art 17 statement, which names the channel. The notice keeps its status.'
            + '\n\nIdempotent: somebody already banned answers 200 with `alreadyBanned: true` and a NULL `actionId`, and nothing is written.'
            + KEY_GATE,
        tags: ['Moderation'],
        body: BanFromChannelSchema,
        extraResponses: codedErrorResponses({
            400: 'MODERATION_ACTION_NOT_PERFORMABLE (not a channel post) or CHANNEL_BAN_TARGET_NOT_FOUND (nobody to ban).',
            404: 'MODERATION_NOTICE_NOT_FOUND.',
            409: '`CHANNEL_BAN_NEEDS_ACTIONED_NOTICE`: the notice is undecided or was rejected.',
        }),
        success: {
            status: 200,
            description: 'Banned, or already was.',
            schema: z.object({ actionId: z.string().nullable(), alreadyBanned: z.boolean() }),
        },
    });

    op(registry, {
        method: 'delete',
        path: '/api/admin/moderation/channel-bans',
        operationId: 'liftChannelBan',
        summary: 'Lift a channel ban',
        description:
            'Records a second action (`CHANNEL_BAN_LIFTED`) on the same case and queues a statement telling the person. Addressed by the ban\u2019s action id: `channelBan.banActionId` on a queued notice.'
            + '\n\n`lifted: false` is a SUCCESS: there was no ban to lift, and nothing was written.'
            + KEY_GATE,
        tags: ['Moderation'],
        body: LiftChannelBanSchema,
        extraResponses: codedErrorResponses({
            400: 'CHANNEL_BAN_NOT_A_BAN or CHANNEL_BAN_TARGET_NOT_FOUND.',
            404: 'MODERATION_ACTION_NOT_FOUND.',
        }),
        success: {
            status: 200,
            description: 'Lifted, or there was nothing to lift.',
            schema: z.object({ liftActionId: z.string().nullable(), lifted: z.boolean() }),
        },
    });
}
