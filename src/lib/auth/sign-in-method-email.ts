/**
 * Tell a person that a way to sign in was added to or removed from their
 * account (#3741). The passkey mail's rule and its reason: the owner of the
 * mailbox is the one who can tell an expected change from an unexpected one.
 *
 * Never throws: the change has already happened.
 */
import { prisma } from '@/lib/prisma';
import { getAppBaseUrl } from '@/lib/auth/app-base-url';
import { resolveRecipientLocale } from '@/lib/email/recipient-locale';
import { createDateFormatters } from '@/lib/format-date';
import { translateFor } from '@/lib/i18n/server-messages';
import { sendEmail } from '@/lib/mailer';
import { logger } from '@/lib/observability/logger';
import { escapeHtml } from '@/lib/security/escape-html';

const PROVIDER_NAMES: Record<string, string> = {
    google: 'Google',
    apple: 'Apple',
    'microsoft-entra-id': 'Microsoft',
};

type Mail = 'signInConnected' | 'signInDisconnected' | 'signInMovedAway';

async function send(userId: string, mail: Mail, provider: string, path: string, erasesAt?: string | null) {
    try {
        const user = await prisma.user.findUnique({
            where: { id: userId },
            select: { email: true, uiLanguage: true },
        });
        if (!user?.email) return;
        const locale = resolveRecipientLocale(user.uiLanguage);
        const values = {
            provider: PROVIDER_NAMES[provider] ?? provider,
            date: erasesAt ? createDateFormatters(locale).formatDateLong(erasesAt) : '',
        };
        const t = (key: string) => translateFor(locale, `auth.email.${key}`, values);
        const [subject, body, ignore, cta] = await Promise.all([
            t(`${mail}Subject`),
            t(`${mail}Body`),
            t(mail === 'signInMovedAway' ? 'signInMovedAwayIgnore' : 'signInChangeIgnore'),
            t('signInChangeCta'),
        ]);
        const url = `${getAppBaseUrl()}${path}`;
        await sendEmail({
            // About a USER, as for a passkey change or a password reset.
            purpose: 'sign-in-method-change',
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
        logger.warn('sign-in-methods.change_email_failed', {
            component: 'sign-in-methods',
            userId,
            error: err instanceof Error ? err.message : String(err),
        });
    }
}

export async function sendSignInMethodEmail(
    userId: string,
    change: 'connected' | 'disconnected',
    provider: string,
): Promise<void> {
    await send(userId, change === 'connected' ? 'signInConnected' : 'signInDisconnected', provider, '/account/security');
}

/** To the EMPTY account whose sign-in moved: what happened, and when it goes. */
export async function sendAccountClosedEmail(
    userId: string,
    provider: string,
    erasesAt: string | null,
): Promise<void> {
    await send(userId, 'signInMovedAway', provider, '/login', erasesAt);
}
