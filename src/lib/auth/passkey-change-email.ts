/**
 * Tell a person that a passkey was added to or removed from their account.
 *
 * A passkey signs somebody in to every farm with the second factor counted as
 * presented, and it outlives the session that added it. The owner of the
 * mailbox is the one person who can tell an expected change from an unexpected
 * one, so they are told each time, in their own language.
 *
 * Never throws: the change has already happened, and failing the request over
 * its announcement would tell the person it had not.
 */
import { prisma } from '@/lib/prisma';
import { getAppBaseUrl } from '@/lib/auth/app-base-url';
import { passwordAccountsClosed } from '@/lib/auth/password-accounts';
import { resolveRecipientLocale } from '@/lib/email/recipient-locale';
import { translateFor } from '@/lib/i18n/server-messages';
import { sendEmail } from '@/lib/mailer';
import { logger } from '@/lib/observability/logger';
import { escapeHtml } from '@/lib/security/escape-html';

export async function sendPasskeyChangeEmail(userId: string, change: 'added' | 'removed'): Promise<void> {
    try {
        const user = await prisma.user.findUnique({
            where: { id: userId },
            select: { email: true, uiLanguage: true },
        });
        if (!user?.email) return;

        const locale = resolveRecipientLocale(user.uiLanguage);
        const t = (key: string) => translateFor(locale, `auth.email.${key}`);
        const [subject, body, ignore, cta] = await Promise.all([
            t(change === 'added' ? 'passkeyAddedSubject' : 'passkeyRemovedSubject'),
            t(change === 'added' ? 'passkeyAddedBody' : 'passkeyRemovedBody'),
            t(passwordAccountsClosed() ? 'passkeyChangeIgnoreNoPassword' : 'passkeyChangeIgnore'),
            t('passkeyChangeCta'),
        ]);
        const url = `${getAppBaseUrl()}/account/security`;

        await sendEmail({
            // About a USER, whose id this product does not store against an
            // outbound message, as for a password reset.
            purpose: 'passkey-change',
            to: user.email,
            subject,
            text: [body, '', ignore, '', url].join('\n'),
            html: [
                `<p>${escapeHtml(body)}</p>`,
                `<p>${escapeHtml(ignore)}</p>`,
                `<p><a href="${escapeHtml(url)}">${escapeHtml(cta)}</a></p>`,
            ].join(''),
        });
    } catch (err) {
        logger.warn('passkey.change_email_failed', {
            component: 'passkeys',
            userId,
            error: err instanceof Error ? err.message : String(err),
        });
    }
}
