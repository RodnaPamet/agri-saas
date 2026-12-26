import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { getTranslations } from 'next-intl/server';
import { auth } from '@/auth';
import { redirectIfSuspended } from '@/lib/auth/suspension-page';
import { sanitizeRedirectPath } from '@/lib/auth/guard';
import { Heading } from '@/components/ui/typography';
import { Card } from '@/components/ui/card';
import { OpenAccepted } from '@/app/invite/accepted/OpenAccepted';
import { HeldAccountExits } from '@/app/account/security/HeldAccountExits';
import { ConfirmAgeForm } from './ConfirmAgeForm';

/**
 * «Потвърдете възрастта си» (OD33, owner ruling 2026-12-21): where an account
 * that predates the 18+ declaration is held, once, while the
 * `auth.age-confirmation` flag is on for it.
 *
 * The access-key page's shape: the Edge sends a held session here with
 * `next`; a session not held has no business here and goes on; not signed in
 * goes to login. `next` is sanitised here, where it is read.
 *
 * A new account never lands here — it declared at sign-up, or at
 * `/accept-terms` after a provider sign-in.
 */
export async function generateMetadata(): Promise<Metadata> {
    const t = await getTranslations('confirmAge');
    return { title: t('title') };
}

interface PageProps {
    searchParams: Promise<{ next?: string }>;
}

export default async function ConfirmAgePage({ searchParams }: PageProps) {
    const session = await auth();
    if (!session?.user?.id) {
        redirect('/login');
    }
    // A suspended account is told so, not asked a question it could not use.
    await redirectIfSuspended(session.user.id);

    const { next } = await searchParams;
    const safeNext = sanitizeRedirectPath(next);
    const destination = safeNext === '/' ? '/tenants' : safeNext;
    const t = await getTranslations('confirmAge');
    const held = session.user.agePending === true;

    return (
        <main className="mx-auto w-full max-w-xl px-4 py-12 space-y-default">
            <Heading level={1}>{held ? t('title') : t('openTitle')}</Heading>
            {held ? (
                <>
                    <p className="text-content-muted">{t('why')}</p>
                    <Card className="p-6 space-y-default">
                        <ConfirmAgeForm next={destination} />
                    </Card>
                    <HeldAccountExits userId={session.user.id} />
                </>
            ) : (
                // Settled since the cookie was written, for example on the
                // phone. The Edge reads the cookie, so a plain redirect would
                // come straight back here: refresh it first (#3847).
                <OpenAccepted
                    destination={destination}
                    labels={{ opening: t('opening'), failed: t('openFailed'), retry: t('openRetry') }}
                />
            )}
        </main>
    );
}
