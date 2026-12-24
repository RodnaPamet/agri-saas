/**
 * /invite/[token] — Invite preview page.
 *
 * Server component. Calls previewInviteByToken, then renders:
 *   - If valid + signed in as matching email: direct "Accept" button.
 *   - If valid + not matching / not signed in: "Sign in to accept" link.
 *   - If expired/revoked/not-found: friendly error message.
 *
 * PR 4 will wire middleware redirects that land users here after sign-in
 * when their JWT carry an invite token. This page is the canonical place
 * for invite UX — do not inline invite acceptance anywhere else.
 */
import { getTranslations } from 'next-intl/server';

import { auth } from '@/auth';
import { previewInviteByToken } from '@/app-layer/usecases/tenant-invites';
import { getDateFormat } from '@/lib/i18n/get-date-format';
import { Heading } from '@/components/ui/typography';
import { InlineNotice } from '@/components/ui/inline-notice';

/**
 * A refusal CODE becomes copy in the reader's language — #3348.
 *
 * `accept-redirect` put `err.message` into `?error=` and this page printed it
 * raw, so an English sentence written for a log reached a farmer whose
 * profile says Bulgarian in four cases out of five. It was already printing
 * `ACCOUNT_SUSPENDED` as that literal token, under a comment in the route
 * promising the page "can key its own Bulgarian copy on it" — which nothing
 * did.
 *
 * An unknown code falls back to the generic sentence rather than being
 * displayed: the route bounds what it sends to a closed set, and a code this
 * page has not heard of is a deployment skew, not something to show somebody.
 */
const ERROR_COPY: Record<string, string> = {
    INVITE_NOT_FOUND: 'errorNotFound',
    INVITE_REVOKED: 'errorRevoked',
    INVITE_EXPIRED: 'errorExpired',
    INVITE_ALREADY_ACCEPTED: 'errorAlreadyAccepted',
    INVITE_EMAIL_MISMATCH: 'errorEmailMismatch',
    ACCOUNT_SUSPENDED: 'errorAccountSuspended',
};

interface InvitePageProps {
    params: Promise<{ token: string }>;
    searchParams: Promise<{ error?: string }>;
}

export default async function InvitePage({ params, searchParams }: InvitePageProps) {
    const { token } = await params;
    const { error: errorParam } = await searchParams;
    const session = await auth();
    const sessionEmail = session?.user?.email ?? null;
    const t = await getTranslations('invite');
    const { formatDateLong } = await getDateFormat();

    const preview = await previewInviteByToken(token, sessionEmail);

    if (!preview) {
        return (
            <main className="min-h-screen bg-bg-default flex items-center justify-center p-4">
                <div className="max-w-md w-full bg-bg-default rounded-lg border border-border-subtle p-8 text-center">
                    <div className="text-4xl mb-4">&#x26A0;&#xFE0F;</div>
                    <Heading level={1} className="mb-2">
                        {t('notAvailableTitle')}
                    </Heading>
                    <p className="text-content-muted">
                        {t('notAvailableBody')}
                    </p>
                </div>
            </main>
        );
    }

    const roleLabel = preview.role.charAt(0) + preview.role.slice(1).toLowerCase();
    const expiryLabel = formatDateLong(preview.expiresAt);

    // If the user is signed in as the invitee, show the direct accept button.
    // It links to the accept-redirect route, which redeems the invite and
    // 303-redirects to the new tenant dashboard — NEVER post to the bare
    // /api/invites/:token redeem endpoint from the UI: that returns JSON, so a
    // native navigation would dump raw JSON in the browser (the invite-JSON bug).
    const isReady = session && preview.matchesSession;
    const acceptUrl = `/api/invites/${token}/accept-redirect`;

    // start-signin sets the inflect_invite_token cookie then redirects to /login.
    // After OAuth the signIn callback reads the cookie and calls redeemInvite.
    const loginUrl = `/api/invites/${token}/start-signin`;

    return (
        <main className="min-h-screen bg-bg-default flex items-center justify-center p-4">
            <div className="max-w-md w-full bg-bg-default rounded-lg border border-border-subtle p-8">
                <Heading level={1} className="mb-2 text-center">
                    {t('invitedTitle')}
                </Heading>
                <p className="text-content-muted text-center mb-6">
                    {t.rich('invitedBody', {
                        tenantName: preview.tenantName,
                        roleLabel,
                        b: (chunks) => (
                            <span className="font-semibold text-content-default">
                                {chunks}
                            </span>
                        ),
                    })}
                </p>
                <p className="text-xs text-content-muted text-center mb-6">
                    {t('expires', { date: expiryLabel })}
                </p>

                {errorParam && (
                    <InlineNotice
                        variant="error"
                        icon={null}
                        className="mb-4 text-center"
                    >
                        {t(ERROR_COPY[errorParam] ?? 'errorGeneric')}
                    </InlineNotice>
                )}

                {/*
                  * A FORM when ready, a link when not — #3347.
                  *
                  * This was one `<a href>` for both cases, and the ready case
                  * pointed at `accept-redirect`, so accepting an invite was a
                  * GET: a browser prefetching or prerendering that href burned
                  * the token with nobody clicking, and the person then landed
                  * on this page's error state for an invite they had just
                  * accepted. The route refuses to redeem on GET now, so the
                  * accept control has to POST or it would simply bounce back
                  * here.
                  *
                  * The sign-in case stays a link: `start-signin` only sets a
                  * cookie and redirects, which is what a safe method is for.
                  */}
                {isReady ? (
                    <form action={acceptUrl} method="POST">
                        <button
                            type="submit"
                            className="block w-full text-center rounded-md bg-primary px-4 py-2 text-sm font-semibold text-white hover:opacity-90 transition-opacity"
                        >
                            {t('acceptInvitation')}
                        </button>
                    </form>
                ) : (
                    <a
                        href={loginUrl}
                        className="block w-full text-center rounded-md bg-primary px-4 py-2 text-sm font-semibold text-white hover:opacity-90 transition-opacity"
                    >
                        {t('signInToAccept')}
                    </a>
                )}

                {session && !preview.matchesSession && (
                    <p className="mt-4 text-xs text-content-muted text-center">
                        {t.rich('mismatchBody', {
                            email: session.user?.email ?? '',
                            b: (chunks) => (
                                <span className="font-medium">{chunks}</span>
                            ),
                        })}
                    </p>
                )}

                {/*
                  * WHICH mailbox, and the Apple trap — #3464.
                  *
                  * `mismatchBody` above already names the reader's OWN address
                  * when they are signed in as somebody else, and that was the
                  * whole of the guidance. Two gaps remained, and both are the
                  * expensive ones: it said nothing about which address WOULD
                  * work, and it rendered only for a signed-IN reader — the
                  * person arriving from an email with no session, who is one
                  * click away from burning the invite with the wrong account,
                  * saw nothing at all.
                  *
                  * The DOMAIN, never the address (owner ruling 2026-12-11).
                  * This page is public and a token gets forwarded, so printing
                  * the invited address would tell a stranger who was invited;
                  * the domain is enough to recognise which of your own
                  * mailboxes was meant. Same line the refusal's audit row
                  * draws.
                  *
                  * Shown whenever the accept control is NOT ready, which
                  * covers both the signed-out reader and the signed-in-as-
                  * somebody-else one. `redeemInvite` claims the invite before
                  * it checks the address, so a wrong-account click is terminal
                  * — this notice is the only thing standing before that.
                  */}
                {!isReady && preview.invitedDomain && (
                    <div className="mt-4 text-xs text-content-muted text-center space-y-tight">
                        <p>{t('useThisDomain', { domain: preview.invitedDomain })}</p>
                        <p>{t('hideMyEmailWarning')}</p>
                    </div>
                )}
            </div>
        </main>
    );
}
