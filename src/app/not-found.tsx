import { getTranslations } from 'next-intl/server';
import { buttonVariants } from '@/components/ui/button-variants';
import { Heading } from '@/components/ui/typography';
import { cookies } from 'next/headers';
import { hasSessionCookie } from '@/lib/auth/session-cookie-present';
import { SignOutButton } from '@/components/auth/SignOutButton';

/**
 * Global Not Found Boundary (404).
 * Polish PR-4 / PR-9 — uses semantic tokens + Button-variant Link
 * instead of hand-rolled gray utility classes / `transition-all`.
 *
 * Signed in, it also offers sign-out (#3798). A page that answers 404 can be
 * where the Edge keeps sending somebody — a code page for a farm renamed or
 * left since their cookie was written — and «Return to Dashboard» leads back
 * to it. `SignOutButton`, as `/no-tenant` and `/suspended` use, so the
 * device's cached farm data is purged with the session.
 *
 * Next renders this element on every full page load, so whether to show the
 * button is read from the cookie NAMES, never from a session pass.
 */
export default async function NotFound() {
    const t = await getTranslations('notFound');
    const signedIn = hasSessionCookie((await cookies()).getAll().map((c) => c.name));
    return (
        <div className="flex flex-col items-center justify-center min-h-screen bg-bg-page p-6">
            <div className="max-w-md w-full text-center space-y-section">
                <div className="text-content-emphasis font-semibold text-6xl tracking-tighter tabular-nums">
                    404
                </div>

                <div>
                    <Heading level={1} className="mb-3">
                        {t('title')}
                    </Heading>
                    <p className="text-sm text-content-muted">
                        {t('body')}
                    </p>
                </div>

                <div className="pt-6">
                    {/* Plain, not next/link: under `/login` and `/f` this page
                        holds only that surface's strings, and a client-side
                        navigation would keep them. */}
                    <a
                        href="/dashboard"
                        className={buttonVariants({ variant: 'primary' })}
                    >
                        {t('returnToDashboard')}
                    </a>
                    {signedIn ? (
                        <div className="mt-3">
                            <SignOutButton className={buttonVariants({ variant: 'secondary' })}>
                                {t('signOut')}
                            </SignOutButton>
                        </div>
                    ) : null}
                </div>
            </div>
        </div>
    );
}
