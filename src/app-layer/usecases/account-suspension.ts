/**
 * Suspend or reinstate an account, from the PLATFORM (P5.9, #1600).
 *
 * ## Why this cannot reuse `revokeUserSessions`
 *
 * DECISION 2 on #1600, and it is structural rather than a preference.
 * `session-security.ts`'s revocation is tenant-scoped by construction: it reads
 * `ctx.permissions.canAdmin` and then requires a `TenantMembership` for
 * `(ctx.tenantId, targetUserId)`, throwing `notFound` without one. A platform
 * moderator has no `ctx.tenantId`, and the person being suspended may belong to
 * several farms or to none at all — a tenantless account is precisely the case
 * an abuse suspension is most likely to hit.
 *
 * So this is a second entry point, deliberately, and the thing that makes that
 * safe is that it is reachable only from a `verifyPlatformApiKey` surface.
 *
 * ## Three writes, one transaction, and the order matters
 *
 * 1. `User.suspendedAt` — the state the per-request check reads.
 * 2. `User.sessionVersion` incremented — which makes the EXISTING throttled
 *    check revoke the session too, within its 5-minute window. Belt and
 *    braces: if the fast path were ever bypassed, the slow path still ends the
 *    session.
 * 3. `UserSession.revokedAt` stamped on every live row — so the operational
 *    session list shows them gone rather than merely stale, and the
 *    `/admin/members` view agrees with reality.
 *
 * All three in ONE transaction because the partial states are each worse than
 * either end: a `suspendedAt` with a live session relies entirely on the fast
 * path, and a bumped `sessionVersion` with no `suspendedAt` signs the person out
 * once and lets them straight back in.
 *
 * ## The cache invalidation is OUTSIDE the transaction, and after it
 *
 * Dropping the cached verdict before the commit would let a request in the
 * window re-populate it with the pre-suspension value and pin it for the TTL —
 * the one ordering that makes the cache actively harmful. After the commit the
 * worst case is a request that already read `'0'` finishing its work, which is
 * the single-request window the phase accepts.
 *
 * It does not use `afterCommit`: that helper drains at the OUTERMOST
 * transaction, and this usecase is the outermost one. A direct call after
 * `$transaction` returns is the same moment with less indirection.
 */
import { randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';

import prisma from '@/lib/prisma';
import { logger } from '@/lib/observability/logger';
import { afterCommit } from '@/lib/db/after-commit';
import { invalidateSuspensionCache } from '@/lib/auth/suspension';
import { invalidateDeletionPendingCache } from '@/lib/auth/deletion-pending';
import {
    appendPlatformAuditEntry,
    type PlatformAuditScope,
} from '@/lib/audit/platform-audit-writer';
import { moderatorRefFor, actorUserIdFor, type ModerationActor } from '@/lib/auth/platform-admin';
import { queueStatementForAction } from './statement-queue';
import { lockUserRow } from '@/lib/db/user-row-lock';
import { withdrawPagesWithoutAccountableOwnerOnTx } from './public-farm-profile';
import { restoreListingsAfterCancel } from './account-erasure';
import { sanitizePlainText } from '@/lib/security/sanitize';

/** The chain these entries belong to. Added by this phase's migration. */
const SUSPENSION_SCOPE: PlatformAuditScope = 'moderation';

/**
 * A transaction-capable client. The core below takes one so a caller that is
 * ALREADY inside a transaction — `actOnNotice`, which is deliberately one —
 * does not make it reach for a second pool connection. That is the #1191 P0.8
 * deadlock shape: a transaction holding one slot and wanting another cannot
 * make progress once every slot is held that way, and the caller sees Prisma's
 * 5s interactive timeout naming no pool.
 */
type TxClient = Prisma.TransactionClient;

export interface SuspendAccountInput {
    readonly userId: string;
    /**
     * WHO authorised it — a key generation from `verifyPlatformApiKey`, or the
     * `ctx.userId` of a session-gated console caller (#2735).
     *
     * A union rather than a nullable id, so a trail can never be read as "a
     * person did this and we lost which one". The key arm keeps the old limit:
     * it names a key, not a person, because one `PLATFORM_ADMIN_API_KEY` is
     * shared. See `ModerationActor`.
     */
    readonly actor: ModerationActor;
    /**
     * Free text from the moderator. REQUIRED since #1667.
     *
     * It used to be optional and was DISCARDED: only `hasReason: Boolean(...)`
     * reached `PlatformAuditLog`, under a comment correctly saying the
     * rationale "belongs on `ModerationAction.rationale`" — a comment
     * describing a row this path never created. So a moderator typed a reason
     * and nothing kept it.
     *
     * It is now the `rationale` of a proactive `ModerationAction`, which is
     * encrypted at rest and is what an Art 17 statement is composed from. A
     * decision that withholds a farm from a person is not recordable without
     * one.
     */
    readonly reason: string;
}

export interface SuspendAccountResult {
    /** `false` when no such user exists. The caller decides whether that is a 404. */
    readonly applied: boolean;
    /** Live sessions stamped revoked. Zero is normal — they may not be signed in. */
    readonly sessionsRevoked: number;
    /** Already suspended, so nothing changed. Idempotent, not an error. */
    readonly alreadySuspended: boolean;
}

/**
 * The writes, on a caller-supplied transaction.
 *
 * Post-commit work — the cache invalidation and the chain append — is QUEUED
 * through `afterCommit` rather than run here, which gets both properties the
 * design needs: it happens after the OUTERMOST transaction commits (so a
 * rolled-back moderation decision cannot leave a suspension announced in the
 * audit chain), and dropping the cached verdict after the commit means a
 * concurrent request cannot re-populate it with the pre-suspension value and
 * pin it for the whole TTL.
 */
export async function suspendAccountOnTx(
    tx: TxClient,
    input: SuspendAccountInput,
): Promise<SuspendAccountResult> {
    // The lock `liftSuspension` takes, before reading the state it guards. A
    // lift committing in between would otherwise leave the already-suspended
    // branch hiding the listings of somebody just reinstated.
    await lockUserRow(tx, input.userId);
    const existing = await tx.user.findUnique({
        where: { id: input.userId },
        select: { id: true, suspendedAt: true },
    });
    if (!existing) {
        return { applied: false, sessionsRevoked: 0, alreadySuspended: false };
    }
    if (existing.suspendedAt) {
        // Idempotent. Re-suspending must not re-stamp `suspendedAt`: that
        // timestamp is what an appeal and a regulator both date from, and
        // moving it would quietly extend the record.
        //
        // The farm-page withdrawal and the listing hide still run: both are
        // idempotent, and they cover an account suspended before they existed.
        await hideListingsForSuspension(tx, input.userId);
        await withdrawPagesWithoutAccountableOwnerOnTx(tx, input.userId, 'owner_suspended');
        return { applied: true, sessionsRevoked: 0, alreadySuspended: true };
    }

    await tx.user.update({
        where: { id: input.userId },
        data: {
            suspendedAt: new Date(),
            // The slow path, kept as a backstop — see the docblock.
            sessionVersion: { increment: 1 },
        },
    });

    const revoked = await tx.userSession.updateMany({
        where: { userId: input.userId, revokedAt: null },
        data: { revokedAt: new Date() },
    });

    // Same transaction: a suspension that rolls back must not leave a farm
    // page withdrawn or a listing hidden, and one that commits must not leave
    // either up.
    await hideListingsForSuspension(tx, input.userId);
    await withdrawPagesWithoutAccountableOwnerOnTx(tx, input.userId, 'owner_suspended');

    const result: SuspendAccountResult = {
        applied: true,
        sessionsRevoked: revoked.count,
        alreadySuspended: false,
    };
    queuePostCommit(input, result);
    return result;
}

/**
 * Take the person's ACTIVE listings off the market, restorably (#3851, owner
 * ruling 2026-12-23, OD73): all of them, whatever farm they were posted for.
 *
 * Marks only ACTIVE rows, and never touches `status`, so the lift gives back
 * exactly these and cannot resurrect one the seller had withdrawn.
 */
async function hideListingsForSuspension(tx: TxClient, userId: string): Promise<void> {
    await tx.exchangeListing.updateMany({
        where: { sellerUserId: userId, status: 'ACTIVE', hiddenForSuspensionAt: null },
        data: { hiddenForSuspensionAt: new Date() },
    });
}

/**
 * Undo it: this column and no other. A listing a moderator removed keeps its
 * own marker, one withdrawn or expired meanwhile keeps its status, and one
 * hidden by the person's own deletion request stays hidden with that request.
 */
async function restoreListingsAfterLift(tx: TxClient, userId: string): Promise<void> {
    await tx.exchangeListing.updateMany({
        where: { sellerUserId: userId, hiddenForSuspensionAt: { not: null } },
        data: { hiddenForSuspensionAt: null },
    });
}

/** Queue the two post-commit effects. Extracted so both verbs share it. */
function queuePostCommit(input: SuspendAccountInput, result: SuspendAccountResult): void {
    afterCommit('suspension.invalidate-cache', () =>
        invalidateSuspensionCache(input.userId));

    afterCommit('suspension.audit-append', async () => {
        // Best-effort, matching the #1619 ruling for the moderation scope: a
        // chain-writer failure must not undo a suspension that has already
        // taken effect. The gap is reported rather than prevented.
        try {
            await appendPlatformAuditEntry({
                scope: SUSPENSION_SCOPE,
                action: 'ACCOUNT_SUSPENDED',
                actorType: 'PLATFORM_ADMIN',
                // No `actorUserId`: the credential is an API key, so there is
                // no user in scope FOR A KEY-AUTHORISED call. Accepting one from
                // the caller would put an unverified name in an attribution
                // field; `actorUserIdFor` reads it from the VERIFIED session
                // actor instead, and stays null for the key door (#2735).
                actorUserId: actorUserIdFor(input.actor),
                // `PlatformAuditLog` has no target columns — the subject goes
                // in `detailsJson`, as the feature-flag and key-rotation
                // writers do.
                detailsJson: {
                    targetUserId: input.userId,
                    moderatorRef: moderatorRefFor(input.actor),
                    sessionsRevoked: result.sessionsRevoked,
                    // The reason is NOT recorded here, only whether there was
                    // one. It is moderator free text and `detailsJson` is not
                    // an encrypted column; the rationale belongs on
                    // `ModerationAction.rationale`, which is.
                    hasReason: Boolean(input.reason),
                },
            });
        } catch (err) {
            logger.error('account-suspension.audit_append_failed', {
                component: 'account-suspension',
                targetId: input.userId,
                error: err instanceof Error ? err.message : String(err),
            });
        }
    });

    logger.info('account-suspension.suspended', {
        component: 'account-suspension',
        targetId: input.userId,
        sessionsRevoked: result.sessionsRevoked,
    });
}

/**
 * Suspend an account, opening a transaction.
 *
 * For a caller that is NOT already inside one — the standalone platform route.
 * A caller inside a transaction uses `suspendAccountOnTx` instead.
 */
export async function suspendAccount(
    input: SuspendAccountInput,
): Promise<SuspendAccountResult> {
    // Minted OUTSIDE the transaction so the statement can be queued after it
    // commits. `actOnNotice` does the same, for the same reason.
    const actionId = `ma-${randomUUID()}`;

    const { result, actionRecorded } = await prisma.$transaction(async (tx) => {
        const result = await suspendAccountOnTx(tx, input);

        // The DECISION, in the same transaction as the suspension (#1667).
        //
        // This path created no `ModerationAction` at all. `actOnNotice` always
        // has one — a notice to act on — but a PROACTIVE suspension had
        // nothing recording why it happened: the reason reached
        // `PlatformAuditLog` as a boolean and the text was dropped. The schema
        // anticipated this exactly: `reportId` is nullable *"because a
        // PROACTIVE action has no notice behind it"*.
        //
        // AFTER `suspendAccountOnTx`, and only when it applied: an action row
        // for a user who does not exist would be a decision about nobody, and
        // the idempotent repeat path returns `applied: true` with
        // `alreadySuspended`, which must not mint a second action for one
        // decision.
        //
        // `subjectKind: 'ACCOUNT'` — the subject is a PERSON, not content.
        // `PROFILE` would have made "somebody reported this profile" and "we
        // suspended this account" the same query.
        if (result.applied && !result.alreadySuspended) {
            await tx.moderationAction.create({
                data: {
                    id: actionId,
                    reportId: null,
                    moderatorRef: moderatorRefFor(input.actor),
                    actionKind: 'ACCOUNT_SUSPENDED',
                    subjectKind: 'ACCOUNT',
                    subjectId: input.userId,
                    rationale: sanitizePlainText(input.reason),
                },
            });
            return { result, actionRecorded: true };
        }

        return { result, actionRecorded: false };
    });

    // #1667 ruling 1 — the suspension EXPLAINS itself. This is the measurement
    // that opened the issue: "a suspension sends nothing". The decision was
    // taken, the account was locked, and the Art 17 obligation to explain it
    // depended on a moderator opening a second screen.
    //
    // Gated on `actionRecorded`, not on `result.applied`: the idempotent repeat
    // path returns `applied: true` with `alreadySuspended` and mints no action,
    // so queueing there would send a second legal notice for one decision.
    //
    // AFTER the transaction — composing the body reads message catalogues from
    // disk, and holding a transaction open across file I/O is what the #1191
    // P0.8 shape is about. Never throws; see `queueStatementForAction`.
    if (actionRecorded) {
        // Guarded HERE as well, even though `queueStatementForAction` already
        // swallows. "Never throws" is a promise a refactor can break silently,
        // and the cost of trusting it is leaving harmful content up because a
        // message catalogue would not load. The two layers are not redundant:
        // the helper's catch is what records WHY it failed, and this one is
        // what keeps that failure from reaching the caller.
        try {
            await queueStatementForAction({
                actionId,
                recipientUserId: input.userId,
                actionKind: 'ACCOUNT_SUSPENDED',
                rationale: input.reason,
                actor: input.actor,
            });
        } catch (err) {
            logger.error('account-suspension.statement_queue_threw', {
                component: 'account-suspension',
                targetId: input.userId,
                actionId,
                error: err instanceof Error ? err.message : String(err),
            });
        }
    }

    return result;
}

export interface LiftSuspensionResult {
    readonly applied: boolean;
    readonly wasSuspended: boolean;
    /**
     * A moderator-initiated erasure was stopped too (#1667).
     *
     * Reported rather than silent: the console shows what the reinstatement
     * actually did, and "we lifted the suspension" and "we lifted it and
     * cancelled the deletion" are different facts for an operator reading an
     * appeal outcome.
     */
    readonly erasureStopped: boolean;
}

/**
 * Reinstate an account.
 *
 * `sessionVersion` is NOT decremented and the revoked `UserSession` rows are
 * NOT un-revoked: both are one-way. Reinstatement restores the ability to sign
 * in, not the sessions that existed before — un-revoking a session row would
 * resurrect a credential that may since have been shared or captured.
 *
 * ## It also STOPS a moderator-initiated erasure, and that is a fix
 *
 * `ACCOUNT_TERMINATED` sets `deletionRequestedAt` as well as `suspendedAt`.
 * This function cleared only the second, which until #1671 was survivable: the
 * reinstated person was no longer suspended, so the cancel route admitted them
 * and they could clear the erasure themselves.
 *
 * #1671 moved that refusal onto the INITIATOR — `MODERATION` is refused
 * whatever the suspension state — which closed a self-undo and **removed the
 * only path by which an upheld appeal could be completed**. A reinstated person
 * would have signed in, been unable to cancel, and been erased at the end of
 * the grace period anyway. Found by agrent-ios reviewing #1670 rather than by
 * any test here, and it is the same shape as the defect #1671 fixed: a
 * capability that existed only as a side effect of a different control.
 *
 * So the authority that made the decision undoes it. "The subject may not undo
 * a termination" stays true; "nobody can" was never the ruling, and
 * `liftSuspension` is the reversal verb.
 *
 * A SELF-requested erasure is LEFT ALONE. Lifting a suspension says the
 * suspension was wrong, not that the person changed their mind about leaving —
 * cancelling it for them would overrule a decision that was theirs.
 *
 * The person is emailed that they have their account back, through the outbox
 * the suspension's own statement uses.
 */
export async function liftSuspension(input: {
    readonly userId: string;
    readonly actor: ModerationActor;
}): Promise<LiftSuspensionResult> {
    const actionId = `ma-${randomUUID()}`;
    const result = await prisma.$transaction(async (tx) => {
        // The erasure's row lock, first — a lift that stops a moderation
        // erasure must not race the sweep (see `eraseAccount`).
        await lockUserRow(tx, input.userId);
        const existing = await tx.user.findUnique({
            where: { id: input.userId },
            select: {
                id: true,
                suspendedAt: true,
                deletionRequestedAt: true,
                deletionRequestedBy: true,
            },
        });
        if (!existing) return { applied: false, wasSuspended: false, erasureStopped: false };
        if (!existing.suspendedAt) {
            return { applied: true, wasSuspended: false, erasureStopped: false };
        }

        // Only a MODERATION erasure, and only one that is still pending. A
        // SELF-requested deletion is the person's own decision and survives
        // the reinstatement.
        const erasureStopped =
            existing.deletionRequestedAt !== null &&
            existing.deletionRequestedBy === 'MODERATION';

        await tx.user.update({
            where: { id: input.userId },
            data: {
                suspendedAt: null,
                // Reinstatement UN-TERMINATES (#1667). Without this a
                // reinstated person stays refused by `cancelAccountDeletion`,
                // which reads `terminatedAt` — so an erasure they had asked for
                // themselves would survive the appeal and they could not stop
                // it. Always cleared, not conditionally: a lift of a
                // non-terminated account writes NULL over NULL.
                terminatedAt: null,
                // ONE update — but NOT because two would half-apply. Both
                // statements would be inside this `$transaction` and therefore
                // still atomic; measured by splitting this into two updates,
                // which leaves the real-database cases green and reddens only
                // the unit test that counts the calls.
                //
                // What one statement buys is that a later edit has nowhere to
                // put a SECOND one — and a second statement is the shape that
                // ends up outside the transaction when somebody hoists it for
                // readability. That escape is real and catchable: hoisting
                // `cancelAccountDeletion`'s clear onto `prisma` reddens four
                // integration cases.
                //
                // It also keeps both fields moving together in one place, which
                // is the defect this fixes: an account un-suspended with its
                // erasure still scheduled.
                ...(erasureStopped
                    ? { deletionRequestedAt: null, deletionRequestedBy: null }
                    : {}),
            },
        });
        await restoreListingsAfterLift(tx, input.userId);
        // A closure hid the listings a second time, under the erasure's own
        // column, and the only other restore is behind a cancel that has
        // nothing left to cancel once this lift stops the erasure (#3863).
        if (erasureStopped) await restoreListingsAfterCancel(tx, input.userId);
        await tx.moderationAction.create({
            data: {
                id: actionId,
                moderatorRef: moderatorRefFor(input.actor),
                actionKind: 'ACCOUNT_SUSPENSION_LIFTED',
                subjectKind: 'ACCOUNT',
                subjectId: input.userId,
                rationale: '',
            },
        });
        return { applied: true, wasSuspended: true, erasureStopped };
    });

    if (result.applied && result.wasSuspended) {
        // Invalidated FIRST in effect — an appeal upheld is exactly the moment
        // a person should have their account back, and a stale `'1'` would
        // hold them out for the remaining TTL.
        await invalidateSuspensionCache(input.userId);

        // The erasure verdict is cached separately, so stopping the erasure
        // without dropping it would leave `/me` reporting a `deletion` that no
        // longer exists — and the phone would offer a cancel for it, which is
        // the promise-then-refuse shape this whole thread has been about.
        // Directly awaited, not through `afterCommit`, for the reason
        // `requestAccountDeletion` gives: `afterCommit` only defers when a
        // scope is open, and a bare `prisma.$transaction` opens none.
        if (result.erasureStopped) {
            await invalidateDeletionPendingCache(input.userId);
        }

        try {
            await appendPlatformAuditEntry({
                scope: SUSPENSION_SCOPE,
                action: 'ACCOUNT_SUSPENSION_LIFTED',
                actorType: 'PLATFORM_ADMIN',
                actorUserId: actorUserIdFor(input.actor),
                detailsJson: {
                    targetUserId: input.userId,
                    moderatorRef: moderatorRefFor(input.actor),
                    // Part of the decision's record: an appeal upheld inside
                    // the grace period stopped an erasure, and the chain is
                    // where that is answerable afterwards.
                    erasureStopped: result.erasureStopped,
                },
            });
        } catch (err) {
            logger.error('account-suspension.audit_append_failed', {
                component: 'account-suspension',
                targetId: input.userId,
                error: err instanceof Error ? err.message : String(err),
            });
        }

        // Never throws: a mail that cannot be queued does not undo the lift.
        await queueStatementForAction({
            actionId,
            recipientUserId: input.userId,
            actionKind: 'ACCOUNT_SUSPENSION_LIFTED',
            rationale: '',
            actor: input.actor,
        });
    }

    logger.info('account-suspension.lifted', {
        component: 'account-suspension',
        targetId: input.userId,
        applied: result.applied,
        wasSuspended: result.wasSuspended,
    });

    return result;
}
