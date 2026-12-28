/**
 * Ending the Sign in with Apple link of somebody who deletes their account
 * (#3881, owner decision 2026-12-28).
 *
 * WHEN: at the REQUEST, once it is committed, not at the erasure 30 days later.
 * Apple's code works for five minutes, so Apple has to be asked then anyway, and
 * waiting would mean keeping a credential for a month. A person who comes back
 * loses nothing: the `Account` row stays until the erasure and they sign in with
 * Apple again.
 *
 * THE DELETION NEVER WAITS FOR APPLE. It is recorded first, nothing here throws,
 * and an Apple that does not answer is asked again by the daily erasure sweep,
 * {@link MAX_ATTEMPTS} times in all. Only then is a token stored, encrypted, and
 * the row goes with the last try.
 *
 * THE CODE HAS TO BELONG TO THIS ACCOUNT. A code from another Apple ID would end
 * somebody else's link, and "ended" would be untrue for this one.
 */
import { randomBytes } from 'node:crypto';

import type { SignInLinkAttempt } from '@prisma/client';

import { DELETION_GRACE_DAYS } from '@/lib/privacy/deletion-grace';
import type { AppleLinkOutcome } from '@/lib/auth/apple-link-outcome';
import { appleAppCodesConfigured, appleWebConfigured } from '@/lib/auth/apple-client-secret';
import { exchangeAppCode, revokeAppleToken } from '@/lib/auth/apple-revoke';
import { resolveProviderAnswer, sha256, stateForTicket } from '@/lib/auth/connect/provider-answer';
import type { PrismaTx } from '@/lib/db-context';
import { env } from '@/env';
import { logger } from '@/lib/observability/logger';
import { prisma } from '@/lib/prisma';
import { decryptField, encryptField } from '@/lib/security/encryption';

/** `SignInLinkAttempt.channel` of the confirmation the website asks for. */
export const DELETION_CHANNEL = 'WEB_DELETION';
/** The first try, with the person waiting, and four daily ones. */
export const MAX_ATTEMPTS = 5;
const CONFIRM_TTL_MS = 10 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface AppleLinkState {
    connected: boolean;
    /** Send `appleAuthorizationCode` and the link is ended with the deletion. */
    canEndInApp: boolean;
    /** The website sends the person to Apple for one last confirmation. */
    canEndOnWeb: boolean;
}

const appleSubjects = async (userId: string): Promise<string[]> =>
    (await prisma.account.findMany({
        where: { userId, provider: 'apple' }, select: { providerAccountId: true }, take: 10,
    })).map((a) => a.providerAccountId);

export async function appleLinkState(userId: string): Promise<AppleLinkState> {
    const connected = (await appleSubjects(userId)).length > 0;
    return {
        connected,
        canEndInApp: connected && appleAppCodesConfigured(),
        canEndOnWeb: connected && appleWebConfigured(),
    };
}

/** Revoke now; when Apple does not confirm, keep the token for the next tries. */
async function end(userId: string, clientId: string, refreshToken: string): Promise<AppleLinkOutcome> {
    if (await revokeAppleToken(clientId, refreshToken)) {
        await prisma.appleLinkRevocation.deleteMany({ where: { userId } });
        return 'ended';
    }
    const kept = {
        clientId, refreshTokenEncrypted: encryptField(refreshToken), attempts: 1, lastAttemptAt: new Date(),
    };
    await prisma.appleLinkRevocation.upsert({ where: { userId }, create: { userId, ...kept }, update: kept });
    return 'retrying';
}

function failed(step: string, err: unknown): void {
    // The NAME only: a database message can repeat the values it was given.
    logger.error('apple-link.failed', {
        component: 'apple-link', step, error: err instanceof Error ? err.name : 'unknown',
    });
}

/**
 * Called after the deletion is recorded. Never throws: whatever happens here,
 * the caller answers that the deletion stands.
 */
export async function endAppleLinkAfterDeletion(
    who: { userId: string; userSessionId?: string | null },
    asked: { appleAuthorizationCode?: string; appleConfirmOnWeb?: boolean },
): Promise<{ appleLink: AppleLinkOutcome; appleConfirmUrl: string | null }> {
    try {
        const subjects = await appleSubjects(who.userId);
        if (subjects.length === 0) return { appleLink: 'not_connected', appleConfirmUrl: null };

        if (asked.appleAuthorizationCode) {
            const answer = await exchangeAppCode(asked.appleAuthorizationCode);
            if (answer && subjects.includes(answer.subject)) {
                return { appleLink: await end(who.userId, answer.clientId, answer.refreshToken), appleConfirmUrl: null };
            }
            if (answer) logger.warn('apple-link.other_identity', { component: 'apple-link', client: 'app' });
        } else if (asked.appleConfirmOnWeb && appleWebConfigured()) {
            return { appleLink: 'by_hand', appleConfirmUrl: await startWebConfirm(who) };
        }
    } catch (err) {
        failed('request', err);
    }
    return { appleLink: 'by_hand', appleConfirmUrl: null };
}

/**
 * A single-use address of ours that sends the browser to Apple. Of ours, because
 * the page is about to sign out and NextAuth sends nobody to another site.
 */
async function startWebConfirm(who: { userId: string; userSessionId?: string | null }): Promise<string> {
    const ticket = randomBytes(32).toString('base64url');
    await prisma.signInLinkAttempt.create({
        data: {
            userId: who.userId,
            // Kept for the shape of the row. The request has just ended it.
            userSessionId: who.userSessionId ?? '',
            provider: 'apple',
            channel: DELETION_CHANNEL,
            ticketHash: sha256(ticket),
            stateHash: sha256(stateForTicket(ticket)),
            expiresAt: new Date(Date.now() + CONFIRM_TTL_MS),
        },
    });
    return `/api/auth/connect/launch?ticket=${ticket}`;
}

/**
 * The browser is back from Apple. The caller has matched its cookie. Null when
 * no deletion is pending any more: a person who cancelled keeps their link.
 */
export async function finishWebAppleConfirm(
    attempt: SignInLinkAttempt,
    code: string | null,
    state: string,
): Promise<{ appleLink: AppleLinkOutcome; erasesAt: string } | null> {
    const user = await prisma.user.findUnique({
        where: { id: attempt.userId }, select: { deletionRequestedAt: true, pseudonymisedAt: true },
    });
    // The attempt is spent whatever the answer was.
    const spent = await prisma.signInLinkAttempt.deleteMany({
        where: { id: attempt.id, expiresAt: { gt: new Date() } },
    });
    if (!user?.deletionRequestedAt || user.pseudonymisedAt) return null;
    const erasesAt = new Date(user.deletionRequestedAt.getTime() + DELETION_GRACE_DAYS * DAY_MS).toISOString();
    const byHand = { appleLink: 'by_hand', erasesAt } as const;
    if (spent.count !== 1 || !code) return byHand;
    try {
        const answer = await resolveProviderAnswer('apple', code, state);
        if (!answer?.refreshToken || !env.APPLE_SERVICES_ID) return byHand;
        if (!(await appleSubjects(attempt.userId)).includes(answer.subject)) {
            logger.warn('apple-link.other_identity', { component: 'apple-link', client: 'web' });
            return byHand;
        }
        return { appleLink: await end(attempt.userId, env.APPLE_SERVICES_ID, answer.refreshToken), erasesAt };
    } catch (err) {
        failed('web', err);
        return byHand;
    }
}

/**
 * The link stays: the deletion was cancelled, or the Apple identity moved to the
 * person's other account. A later try must not end it.
 */
export async function keepAppleLinkOnTx(tx: Pick<PrismaTx, 'appleLinkRevocation'>, userId: string): Promise<void> {
    await tx.appleLinkRevocation.deleteMany({ where: { userId } });
}

/**
 * One more try for every link Apple has not confirmed. Run by the daily erasure
 * sweep, before the erasures. Never throws.
 */
export async function retryAppleLinks(limit = 25): Promise<{ ended: number; waiting: number; gaveUp: number }> {
    const counts = { ended: 0, waiting: 0, gaveUp: 0 };
    let rows: Array<{ id: string; clientId: string; refreshTokenEncrypted: string; attempts: number }> = [];
    try {
        // Only while the deletion is still asked for. A cancel removes the row
        // itself, but one can land while Apple is being asked, and a restored
        // backup can bring a row back; either would end the link of somebody who
        // stayed.
        await prisma.appleLinkRevocation.deleteMany({ where: { user: { deletionRequestedAt: null } } });
        rows = await prisma.appleLinkRevocation.findMany({
            orderBy: [{ lastAttemptAt: 'asc' }, { id: 'asc' }],
            take: limit,
            select: { id: true, clientId: true, refreshTokenEncrypted: true, attempts: true },
        });
    } catch (err) {
        failed('retry', err);
    }
    for (const row of rows) {
        try {
            // Counted BEFORE Apple is asked, so a crash cannot make it endless.
            // No row means the deletion was cancelled a moment ago.
            const taken = await prisma.appleLinkRevocation.updateMany({
                where: { id: row.id, attempts: row.attempts, user: { deletionRequestedAt: { not: null } } },
                data: { attempts: { increment: 1 }, lastAttemptAt: new Date() },
            });
            if (taken.count !== 1) continue;
            const ended = await revokeAppleToken(row.clientId, decryptField(row.refreshTokenEncrypted));
            if (!ended && row.attempts + 1 < MAX_ATTEMPTS) {
                counts.waiting += 1;
                continue;
            }
            await prisma.appleLinkRevocation.deleteMany({ where: { id: row.id } });
            counts[ended ? 'ended' : 'gaveUp'] += 1;
        } catch (err) {
            failed('retry', err);
            // Not asked at all, or not recorded. The count above still bounds it.
            if (row.attempts + 1 >= MAX_ATTEMPTS) {
                await prisma.appleLinkRevocation.deleteMany({ where: { id: row.id } }).catch(() => undefined);
                counts.gaveUp += 1;
            } else counts.waiting += 1;
        }
    }
    if (rows.length > 0) {
        logger[counts.gaveUp > 0 ? 'error' : 'info']('apple-link.retry', { component: 'apple-link', ...counts });
    }
    return counts;
}
