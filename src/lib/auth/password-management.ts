/**
 * Password lifecycle — change (authenticated) + reset (token-driven).
 *
 * Two flows, one module because they share the same invariants:
 *
 *   change  ─▶ changePassword(userId, current, next)
 *               verify the current password, then swap the hash and
 *               revoke every session.
 *
 *   reset   ─▶ issuePasswordReset(email)         (forgot-password)
 *               mint a single-use token, email the link.
 *           ─▶ consumePasswordReset(token, next) (reset-password)
 *               claim the token, swap the hash, revoke every session.
 *
 * ## Token model (reset)
 * Mirrors `email-verification.ts`: 32 bytes of entropy → raw token in
 * the email link only; the DB stores `SHA-256(raw)` so a leaked dump
 * cannot be replayed. Single-use is enforced by a conditional
 * `updateMany` claim (`usedAt IS NULL AND expiresAt > now`) — concurrent
 * submits of the same link race to exactly one winner. TTL is 1 hour:
 * account-takeover-adjacent, so much shorter than the 24h verify-email
 * link.
 *
 * ## Session invalidation (both flows)
 * Changing OR resetting a password revokes EVERY session for the user:
 *   - `User.sessionVersion` is incremented (the throttled JWT-callback
 *     backstop), and
 *   - every live `UserSession` row is stamped `revokedAt` (the
 *     per-request Epic C.3 check, which is immediate, not throttled).
 * For `changePassword` this includes the caller's own session — the
 * route signals `reauthRequired` so the UI redirects to sign-in. This
 * is deliberate: a password change should not leave a stale session
 * alive anywhere, and an attacker resetting a compromised account must
 * not keep the victim's (or their own) session past the reset.
 *
 * ## A reset also proves the address
 * The link reaches only the mailbox, so on an account nobody had verified it
 * is the first proof of who owns it: `emailVerified` is set and the terms and
 * age declarations are asked again. The address-confirmation link relies on
 * this — see `email-verification.ts`.
 *
 * ## Enumeration safety
 * `issuePasswordReset` returns `void` whether or not the email maps to
 * a credentials user — the caller always responds with the same 200.
 * Accounts that sign in only through OAuth have no `passwordHash`; a
 * reset is silently a no-op for them (there is no password to reset) —
 * with ONE exception, below.
 *
 * ## Accounts stranded by the SSO turn-off
 *
 * Tenant SAML / OIDC SSO and SCIM were turned off (owner ruling
 * 2026-11-18). A person created by either has no password and no OAuth
 * account, so with those surfaces dormant they had no way in at all. While
 * `auth.tenant-sso` is off, such an account — no `passwordHash` AND no
 * linked `Account` row (Google, Apple, Entra) — is sent a reset link like
 * any other, which is how it sets a first password. Proving control of the
 * mailbox is the same bar a forgotten password clears.
 *
 * An account WITH a linked OAuth account stays a no-op: it already has a way
 * in, and the farm's Entra group gate is re-evaluated only at an Entra
 * sign-in, so with a password its last verdict would go stale. If tenant SSO is
 * ever turned back on, the exception closes with it, because a password
 * would then let an SSO-provisioned person go around their farm's IdP.
 *
 * ## What is NEVER logged
 * Plaintext passwords and raw reset tokens never touch the logger — see
 * `security-events.ts`, which hashes the email for correlation.
 */

import crypto from 'node:crypto';

import prisma from '@/lib/prisma';
import { getAppBaseUrl } from './app-base-url';
import { sendEmail } from '@/lib/mailer';
import { logger } from '@/lib/observability/logger';
import { hashForLookup, hashForLookupCandidates } from '@/lib/security/encryption';

import { hashPassword, verifyPassword } from './passwords';
import { isTenantSsoEnabled } from './tenant-sso-availability';
import { translateFor } from '@/lib/i18n/server-messages';
import { isLocale } from '@/lib/i18n/locales';
import { escapeHtml } from '@/lib/security/escape-html';
import { RECIPIENT_FALLBACK_LOCALE } from '@/lib/email/recipient-locale';
import {
    recordEmailVerified,
    recordPasswordResetRequested,
    recordPasswordResetCompleted,
    recordPasswordChanged,
} from './security-events';

// ── Policy ─────────────────────────────────────────────────────────────

/** Reset-token lifetime. 1 hour — short, because a reset link is an
 *  account-takeover primitive. (Verify-email links get 24h; they are
 *  lower stakes.) */
export const PASSWORD_RESET_TOKEN_TTL_MS = 60 * 60 * 1000;

/** 32 bytes of entropy → 64 hex chars. 256 bits is unguessable. */
const TOKEN_BYTES = 32;

// ── Token helpers ──────────────────────────────────────────────────────

function generateRawToken(): string {
    return crypto.randomBytes(TOKEN_BYTES).toString('hex');
}

function hashToken(raw: string): string {
    return crypto.createHash('sha256').update(raw).digest('hex');
}

function normaliseEmail(email: string): string {
    return (email ?? '').trim().toLowerCase();
}

/** Does this account have a password to change? */
export async function accountHasPassword(userId: string): Promise<boolean> {
    const user = await prisma.user.findUnique({
        where: { id: userId },
        select: { passwordHash: true },
    });
    return Boolean(user?.passwordHash);
}

// ── Issue (forgot-password) ────────────────────────────────────────────

export interface IssuePasswordResetOptions {
    /** Caller-supplied requestId for log correlation. */
    requestId?: string;
}

/**
 * May a password-less account be sent a reset link to set its FIRST
 * password? Only while tenant SSO is off, and only when the account has no
 * linked OAuth `Account` row — i.e. it was created by SAML / OIDC SSO or by
 * SCIM and the turn-off left it with no way in. See the module docblock.
 */
async function mayIssueFirstPassword(userId: string): Promise<boolean> {
    if (await isTenantSsoEnabled()) return false;
    const linked = await prisma.account.count({ where: { userId } });
    return linked === 0;
}

/**
 * Mint the one live reset token for a user and return it raw.
 *
 * Exported for the address-confirmation link, which proves the mailbox and
 * then has the person choose their password here rather than activating one
 * that was typed before the proof.
 */
export async function mintPasswordResetToken(userId: string): Promise<string> {
    const raw = generateRawToken();
    await prisma.$transaction([
        // Drop the user's prior reset tokens (a new request invalidates
        // the old link) plus any globally-expired rows — opportunistic
        // cleanup, issuance is rare enough to make a cron unnecessary.
        prisma.passwordResetToken.deleteMany({
            where: { OR: [{ userId }, { expiresAt: { lt: new Date() } }] },
        }),
        prisma.passwordResetToken.create({
            data: {
                userId,
                tokenHash: hashToken(raw),
                expiresAt: new Date(Date.now() + PASSWORD_RESET_TOKEN_TTL_MS),
            },
        }),
    ]);
    return raw;
}

/**
 * Issue a fresh password-reset token for the given address and send the
 * reset email. Always resolves — callers MUST return the same 200 shape
 * regardless of outcome so the response can't be used to enumerate
 * registered emails.
 *
 * No-ops (silently) when:
 *   - no user owns the email, OR
 *   - the user has no `passwordHash` (OAuth-only account — nothing to
 *     reset), unless {@link mayIssueFirstPassword} says the account has no
 *     sign-in method left at all.
 *
 * Any prior outstanding tokens for the user are deleted so only the
 * newest link is live; an expired-token sweep is folded into the same
 * transaction to keep the table tidy without a separate cron.
 */
export async function issuePasswordReset(
    email: string,
    opts: IssuePasswordResetOptions = {},
): Promise<void> {
    const identifier = normaliseEmail(email);
    if (!identifier) return;

    const user = await prisma.user.findFirst({
        where: { emailHash: { in: hashForLookupCandidates(identifier) } },
        select: { id: true, email: true, passwordHash: true, uiLanguage: true },
    });

    // Enumeration-safe no-op: unknown email, or an OAuth-only account
    // that never had a password. The caller still returns 200.
    if (!user) return;
    if (!user.passwordHash && !(await mayIssueFirstPassword(user.id))) return;

    const raw = await mintPasswordResetToken(user.id);

    await recordPasswordResetRequested({
        userId: user.id,
        email: user.email,
        requestId: opts.requestId,
    });

    // Must be ABSOLUTE. A mail client has no base document, so a relative
    // href renders as dead text and the user has no way to reset. See
    // getAppBaseUrl — APP_URL is optional in env, so this previously fell
    // back to '' and produced exactly that.
    const base = getAppBaseUrl();
    const resetUrl = `${base}/reset-password?token=${encodeURIComponent(raw)}`;

    // Written in the RECIPIENT's language. `translateFor` takes an explicit
    // locale because `getTranslations()` resolves from the request cookie —
    // the wrong source for anything addressed to a specific person. See #694.
    const locale = isLocale(user.uiLanguage) ? user.uiLanguage : RECIPIENT_FALLBACK_LOCALE;
    const t = (key: string) => translateFor(locale, `auth.email.${key}`);

    try {
        await sendEmail({
            // A reset is about a USER, and this product does not store a user id
            // against an outbound message — the purpose is enough to answer "did
            // resets stop working?".
            purpose: 'password-reset',
            to: user.email,
            subject: await t('resetSubject'),
            text: [
                await t('resetIntro'),
                '',
                await t('resetBody'),
                '',
                resetUrl,
                '',
                await t('resetIgnore'),
            ].join('\n'),
            html: [
                `<p>${escapeHtml(await t('resetIntro'))}</p>`,
                `<p>${escapeHtml(await t('resetBody'))}</p>`,
                `<p><a href="${escapeHtml(resetUrl)}">${escapeHtml(await t('resetCta'))}</a></p>`,
                `<p>${escapeHtml(await t('resetIgnore'))}</p>`,
            ].join(''),
        });
    } catch (err) {
        // Token is already stored; mailer failure must not propagate
        // (the caller returns the same 200 regardless — enumeration
        // safety). Operator sees the failure in the mailer's own logs.
        logger.warn('password-reset email send failed', {
            component: 'auth',
            userId: user.id,
            error: err instanceof Error ? err.message : String(err),
        });
    }
}

// ── Consume (reset-password) ───────────────────────────────────────────

export type ConsumePasswordResetResult =
    | { ok: true; userId: string }
    | { ok: false; reason: 'invalid' | 'expired' };

/**
 * Consume a raw reset token and set `newPassword` as the user's
 * password. `newPassword` MUST already have passed
 * `validatePasswordPolicy` + `checkPasswordAgainstHIBP` at the route
 * boundary — this function only owns the token + persistence half.
 *
 *   - ok=true   → password swapped, every session revoked.
 *   - invalid   → token never existed, already used, or lost the
 *                 single-use claim race.
 *   - expired   → token row existed but past its TTL (row is burned so
 *                 a retry can't succeed if the clock drifts).
 */
export async function consumePasswordReset(
    rawToken: string,
    newPassword: string,
): Promise<ConsumePasswordResetResult> {
    const raw = (rawToken ?? '').trim();
    if (!raw) return { ok: false, reason: 'invalid' };

    const tokenHash = hashToken(raw);
    const record = await prisma.passwordResetToken.findUnique({
        where: { tokenHash },
        include: { user: { select: { id: true, email: true, emailVerified: true } } },
    });

    // Missing, or already consumed — indistinguishable to the caller on
    // purpose (a used token and a never-issued token both read "invalid").
    if (!record || record.usedAt) return { ok: false, reason: 'invalid' };

    if (record.expiresAt.getTime() < Date.now()) {
        // Burn the expired row so a clock-skew retry can't slip through.
        await prisma.passwordResetToken
            .update({ where: { id: record.id }, data: { usedAt: new Date() } })
            .catch(() => undefined);
        return { ok: false, reason: 'expired' };
    }

    // Atomic single-use claim. If a concurrent submit already flipped
    // `usedAt`, count is 0 and this caller loses the race.
    const claim = await prisma.passwordResetToken.updateMany({
        where: { id: record.id, usedAt: null, expiresAt: { gt: new Date() } },
        data: { usedAt: new Date() },
    });
    if (claim.count !== 1) return { ok: false, reason: 'invalid' };

    // Hash outside the transaction so bcrypt's ~200ms doesn't hold a
    // DB transaction open.
    const passwordHash = await hashPassword(newPassword);
    const now = new Date();

    const provedAddress = await prisma.$transaction(async (tx) => {
        // The link went to the mailbox, so using it proves the address, and
        // the password being set was chosen after that proof. On an account
        // nobody had proved, the terms and age declarations go with the old
        // password, because whoever made them may not be this person; they
        // are asked again, and a passkey added before the proof goes too. On a
        // verified account a reset leaves passkeys alone.
        const proved = await tx.user.updateMany({
            where: { id: record.userId, emailVerified: null },
            data: {
                emailVerified: now,
                acceptedTermsAt: null,
                acceptedTermsVersion: null,
                ageConfirmedAt: null,
            },
        });
        if (proved.count === 1) {
            await tx.passkeyCredential.deleteMany({ where: { userId: record.userId } });
        }

        await tx.user.update({
            where: { id: record.userId },
            data: { passwordHash, sessionVersion: { increment: 1 } },
        });
        await tx.userSession.updateMany({
            where: { userId: record.userId, revokedAt: null },
            data: { revokedAt: now, revokedReason: 'user:password-reset' },
        });
        // Defensive: invalidate any other live tokens for this user
        // (there should be none — issuance deletes priors — but a
        // raced double-request must not leave a second usable link).
        await tx.passwordResetToken.updateMany({
            where: { userId: record.userId, usedAt: null },
            data: { usedAt: now },
        });
        return proved.count === 1;
    });

    if (provedAddress) {
        await recordEmailVerified({ userId: record.userId, email: record.user.email });
    }

    await recordPasswordResetCompleted({
        userId: record.userId,
        email: record.user.email,
    });

    return { ok: true, userId: record.userId };
}

// ── Change (authenticated) ─────────────────────────────────────────────

export type ChangePasswordResult =
    | { ok: true }
    | { ok: false; reason: 'no_password' | 'wrong_password' };

/**
 * Change the password for an already-authenticated user.
 * `newPassword` MUST already have passed `validatePasswordPolicy` +
 * `checkPasswordAgainstHIBP` at the route boundary.
 *
 *   - no_password    → the account has no `passwordHash` (OAuth-only);
 *                      there is nothing to change.
 *   - wrong_password → `currentPassword` does not verify.
 *   - ok=true        → password swapped, EVERY session revoked
 *                      (including the caller's — the route returns
 *                      `reauthRequired`).
 */
export async function changePassword(
    userId: string,
    currentPassword: string,
    newPassword: string,
    opts: { requestId?: string } = {},
): Promise<ChangePasswordResult> {
    const user = await prisma.user.findUnique({
        where: { id: userId },
        select: { id: true, email: true, passwordHash: true },
    });
    if (!user || !user.passwordHash) return { ok: false, reason: 'no_password' };

    const valid = await verifyPassword(currentPassword, user.passwordHash);
    if (!valid) return { ok: false, reason: 'wrong_password' };

    const passwordHash = await hashPassword(newPassword);
    const now = new Date();

    await prisma.$transaction([
        prisma.user.update({
            where: { id: userId },
            data: { passwordHash, sessionVersion: { increment: 1 } },
        }),
        prisma.userSession.updateMany({
            where: { userId, revokedAt: null },
            data: { revokedAt: now, revokedReason: 'user:password-change' },
        }),
    ]);

    await recordPasswordChanged({
        userId: user.id,
        email: user.email,
        requestId: opts.requestId,
    });

    return { ok: true };
}
