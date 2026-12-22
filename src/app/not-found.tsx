import Link from 'next/link';
import { getTranslations } from 'next-intl/server';
import { buttonVariants } from '@/components/ui/button-variants';
import { Heading } from '@/components/ui/typography';
import { auth } from '@/auth';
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
 */
export default async function NotFound() {
    const t = await getTranslations('notFound');
    const session = await auth();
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
                    <Link
                        href="/dashboard"
                        className={buttonVariants({ variant: 'primary' })}
                    >
                        {t('returnToDashboard')}
                    </Link>
                    {session?.user ? (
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
