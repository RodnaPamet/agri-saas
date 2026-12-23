/**
 * Email-verification token flow.
 *
 * Schema reuse: the Prisma `VerificationToken` model (NextAuth-shaped,
 * already on the schema) stores `identifier` (email), `token` (stored
 * as SHA-256 hash of the raw value — NEVER the raw value), and
 * `expires`. Raw tokens only ever exist in memory on the issue side and
 * on the verify side; the DB stores only the hash so a leaked DB dump
 * can't grant instant access.
 *
 * Lifecycle:
 *
 *   register / resend ─▶ issueEmailVerification
 *                          │    delete any prior tokens for this email
 *                          │    cryptographic random(32) → raw token
 *                          │    SHA-256(raw) → stored hash
 *                          │    insert { email, hash, expires: now + TTL }
 *                          └──▶ sendEmail with URL containing raw token
 *
 *   email click ──▶ GET /api/auth/verify-email?token=<raw>
 *                          │  readEmailVerification: looks, writes nothing
 *                          ├─▶ account WITH a password → /reset-password
 *                          └─▶ account without one → a confirm button on /login
 *
 *   password submitted ──▶ POST /api/auth/reset-password
 *                          └─▶ exchangeVerificationForPasswordReset: deletes the
 *                              row and mints a reset token; using that is what
 *                              confirms the address
 *   button pressed ──▶ POST /api/auth/verify-email
 *                          └─▶ consumeEmailVerification: deletes the row and
 *                              sets emailVerified
 *
 * The link itself changes nothing because the first thing to open it is often
 * a mail scanner, and a link spent by the scanner is "invalid" for the person.
 *
 * The password branch exists because the password on an unverified account was
 * typed before anybody proved the address, so confirming the address must not
 * be what makes it work. The person chooses their password after the proof.
 *
 * No raw token touches the logger — only the hash. Audit events fire
 * via `security-events.ts` so verification activity lands in the same
 * hash-chained trail as login successes.
 */

import crypto from 'node:crypto';

import prisma from '@/lib/prisma';
import { getAppBaseUrl } from './app-base-url';
import { mintPasswordResetToken } from './password-management';
import { sendEmail } from '@/lib/mailer';
import { logger } from '@/lib/observability/logger';
import { recordVerificationEmailDelivery } from '@/lib/observability/metrics';
import { hashForLookup, hashForLookupCandidates } from '@/lib/security/encryption';
import { translateFor } from '@/lib/i18n/server-messages';
import { isLocale } from '@/lib/i18n/locales';
import { escapeHtml } from '@/lib/security/escape-html';
import { RECIPIENT_FALLBACK_LOCALE } from '@/lib/email/recipient-locale';

import {
    recordEmailVerificationIssued,
    recordEmailVerified,
} from './security-events';

// ── Policy ─────────────────────────────────────────────────────────────

/** Token lifetime in milliseconds. 24h is NIST 800-63B's guidance for
 *  one-time verification links — long enough for users to get round to
 *  clicking, short enough that an intercepted link isn't useful a week
 *  later. */
export const VERIFICATION_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

/** 32 bytes of entropy → 64 hex chars. OWASP recommends ≥128 bits for
 *  session-equivalent tokens; 256 bits is a safe ceiling. */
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

// ── Issue ──────────────────────────────────────────────────────────────

export interface IssueVerificationOptions {
    /** The user id that owns this email. Used for audit attribution. */
    userId: string;
    /** Caller-supplied requestId for log correlation. */
    requestId?: string;
    /**
     * Originating flow. Threaded onto the OTel metric so operators
     * can pivot the failure-rate dashboard between first-signup and
     * resend traffic. Defaults to `register` — set `resend` from the
     * `/api/auth/verify-email/resend` route.
     */
    flow?: 'register' | 'resend';
}

/**
 * Issue a fresh email-verification token for the given address and
 * send the verification email.
 *
 * Any prior outstanding tokens for the same email are deleted — a user
 * requesting a resend invalidates their previous link (and an attacker
 * who slipped in on a stolen-email link doesn't stay in).
 *
 * Failure to enqueue the email does NOT delete the token; callers that
 * expose this function to untrusted input should return the same 200 OK
 * shape regardless of whether the email actually went out, to keep the
 * response behaviour enumeration-safe.
 */
export async function issueEmailVerification(
    email: string,
    opts: IssueVerificationOptions,
): Promise<void> {
    const identifier = normaliseEmail(email);
    if (!identifier) throw new Error('issueEmailVerification: empty email');

    const raw = generateRawToken();
    const tokenHash = hashToken(raw);
    const expires = new Date(Date.now() + VERIFICATION_TOKEN_TTL_MS);

    // Replace-by-identifier: drop any prior tokens for this email first
    // so only the latest link is valid. Uses a transaction so a resend
    // mid-verify can't leave two live tokens for the same user.
    //
    // Opportunistic global cleanup: issuance is rare enough (~once per
    // user ever, plus resends) that folding a deleteMany-where-expired
    // into the same transaction keeps the table tidy without a separate
    // cron. If issuance volume ever grows, flip this to a scheduled job
    // via `pruneExpiredVerificationTokens` below.
    await prisma.$transaction([
        prisma.verificationToken.deleteMany({
            where: { OR: [{ identifier }, { expires: { lt: new Date() } }] },
        }),
        prisma.verificationToken.create({
            data: {
                identifier,
                token: tokenHash,
                expires,
            },
        }),
    ]);

    await recordEmailVerificationIssued({
        userId: opts.userId,
        email: identifier,
        requestId: opts.requestId,
    });

    // Build the verification URL. Must be ABSOLUTE: a mail client has no
    // base document to resolve against, so a relative href renders as dead
    // text and the link is unusable. APP_URL is optional in env, so this
    // previously fell back to '' and shipped exactly that.
    const base = getAppBaseUrl();
    const verifyUrl = `${base}/api/auth/verify-email?token=${encodeURIComponent(raw)}`;

    const flow = opts.flow ?? 'register';

    // The recipient's own language. Unlike the password-reset path, this
    // function is handed only a userId, so the preference needs a lookup —
    // one indexed read on a path that is already doing several writes, and
    // the alternative is sending a first-contact email in the wrong language
    // to a user whose account default is Bulgarian.
    //
    // Fail-soft: a lookup failure must not stop the email. A verification
    // mail that arrives in the fallback language is recoverable; one that
    // never arrives locks the user out of signup once
    // AUTH_REQUIRE_EMAIL_VERIFICATION=1.
    let locale = RECIPIENT_FALLBACK_LOCALE;
    try {
        const row = await prisma.user.findUnique({
            where: { id: opts.userId },
            select: { uiLanguage: true },
        });
        if (isLocale(row?.uiLanguage)) locale = row.uiLanguage;
    } catch (err) {
        logger.warn('verification email locale lookup failed', {
            component: 'auth',
            error: err instanceof Error ? err.message : String(err),
        });
    }
    const t = (key: string) => translateFor(locale, `auth.email.${key}`);

    try {
        await sendEmail({
            // Same as password-reset: about a user, not a row this table should
            // reference.
            purpose: 'email-verification',
            to: identifier,
            subject: await t('verifySubject'),
            text: [
                await t('verifyIntro'),
                '',
                await t('verifyBody'),
                '',
                verifyUrl,
                '',
                await t('verifyIgnore'),
            ].join('\n'),
            html: [
                `<p>${escapeHtml(await t('verifyIntro'))}</p>`,
                `<p>${escapeHtml(await t('verifyBody'))}</p>`,
                `<p><a href="${escapeHtml(verifyUrl)}">${escapeHtml(await t('verifyCta'))}</a></p>`,
                `<p>${escapeHtml(await t('verifyIgnore'))}</p>`,
            ].join(''),
        });
        recordVerificationEmailDelivery({ outcome: 'sent', flow });
    } catch (err) {
        // Don't propagate — the token is already stored. Operator sees
        // the failure in the mailer's own logs PLUS the OTel counter
        // (the first user-visible signal would be locked-out signups
        // once AUTH_REQUIRE_EMAIL_VERIFICATION=1; the metric trips
        // before then). The API caller gets the same 200 regardless
        // of mailer outcome (enumeration safety).
        recordVerificationEmailDelivery({ outcome: 'failed', flow });
        logger.warn('verification email send failed', {
            component: 'auth',
            event: 'verification_email_send_failed',
            flow,
            userId: opts.userId,
            error: err instanceof Error ? err.message : String(err),
        });
    }
}

// ── Read and consume ───────────────────────────────────────────────────

export type VerificationLink =
    | {
          ok: true;
          userId: string;
          email: string;
          /**
           * What the person has left to do: choose a password (the account has
           * one from before this proof), confirm with a button (it has none),
           * or nothing (the address is confirmed already).
           */
          next: 'choose_password' | 'confirm' | 'done';
      }
    | { ok: false; reason: 'invalid' | 'expired' };

/**
 * What a verification link would do. Writes nothing, so a mail scanner that
 * opens the link leaves it working.
 *
 * `invalid` (never issued, or used) and `expired` are both shown to the person:
 * "your link expired" is useful, and 256-bit tokens cannot be guessed at.
 */
export async function readEmailVerification(rawToken: string): Promise<VerificationLink> {
    const raw = (rawToken ?? '').trim();
    if (!raw) return { ok: false, reason: 'invalid' };

    const record = await prisma.verificationToken.findUnique({
        where: { token: hashToken(raw) },
    });
    if (!record) return { ok: false, reason: 'invalid' };
    if (record.expires.getTime() < Date.now()) return { ok: false, reason: 'expired' };

    const user = await prisma.user.findFirst({
        where: { emailHash: { in: hashForLookupCandidates(record.identifier) } },
        select: { id: true, email: true, emailVerified: true, passwordHash: true },
    });
    // The account was deleted between issue and verify.
    if (!user) return { ok: false, reason: 'invalid' };

    return {
        ok: true,
        userId: user.id,
        email: user.email,
        next: user.emailVerified ? 'done' : user.passwordHash ? 'choose_password' : 'confirm',
    };
}

/** Delete the row, reporting whether THIS call did it: the single-use claim. */
async function claimVerification(rawToken: string): Promise<boolean> {
    const claimed = await prisma.verificationToken.deleteMany({
        where: { token: hashToken(rawToken.trim()), expires: { gt: new Date() } },
    });
    return claimed.count === 1;
}

export type ConsumeResult =
    | { ok: true; userId: string; email: string }
    | { ok: false; reason: 'invalid' | 'expired' };

/**
 * Spend a verification token on an account that has NO password, which is what
 * sets `emailVerified`. An account with an earlier password is refused here and
 * keeps its link: it goes through {@link exchangeVerificationForPasswordReset}.
 */
export async function consumeEmailVerification(rawToken: string): Promise<ConsumeResult> {
    const link = await readEmailVerification(rawToken);
    if (!link.ok) return link;
    if (link.next === 'choose_password') return { ok: false, reason: 'invalid' };
    if (!(await claimVerification(rawToken))) return { ok: false, reason: 'invalid' };

    if (link.next === 'confirm') {
        await prisma.user.updateMany({
            // Asked again in the write: a password set since the read belongs
            // to the other path.
            where: { id: link.userId, emailVerified: null, passwordHash: null },
            data: { emailVerified: new Date() },
        });
        await recordEmailVerified({ userId: link.userId, email: link.email });
    }
    return { ok: true, userId: link.userId, email: link.email };
}

/**
 * Turn a verification token into the reset token that sets the first password
 * chosen after the proof. Null when `rawToken` is not one, so the caller goes
 * on to treat it as an ordinary reset token.
 *
 * Only for an unverified account that HAS a password. One without signs in some
 * other way, and an emailed confirmation must not give it a second.
 */
export async function exchangeVerificationForPasswordReset(
    rawToken: string,
): Promise<{ resetToken: string } | { expired: true } | null> {
    const link = await readEmailVerification(rawToken);
    if (!link.ok) return link.reason === 'expired' ? { expired: true } : null;
    if (link.next !== 'choose_password') return null;
    if (!(await claimVerification(rawToken))) return null;
    return { resetToken: await mintPasswordResetToken(link.userId) };
}

// ── Maintenance ────────────────────────────────────────────────────────

/**
 * Delete every verification token whose `expires` has passed. Safe to
 * call any time — idempotent, tenant-agnostic, O(expired-rows) at the DB.
 *
 * Wire-up options (pick one, don't do both):
 *   - A BullMQ job scheduled via `src/app-layer/jobs/` (daily cadence is
 *     plenty; tokens have a 24h TTL).
 *   - A one-shot `scripts/prune-verification-tokens.ts` invoked by a
 *     cron on the VM.
 *
 * As written today, `issueEmailVerification` also folds a prune into
 * its own write transaction so stale rows get cleaned up naturally
 * while issuance is occurring. The helper below is for *operators* who
 * want to force a sweep or schedule one without going through issue.
 */
export async function pruneExpiredVerificationTokens(): Promise<number> {
    const result = await prisma.verificationToken.deleteMany({
        where: { expires: { lt: new Date() } },
    });
    return result.count;
}
