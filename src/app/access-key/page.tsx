import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { getTranslations } from 'next-intl/server';
import { auth } from '@/auth';
import { redirectIfSuspended } from '@/lib/auth/suspension-page';
import { sanitizeRedirectPath } from '@/lib/auth/guard';
import { RelayAccountNotice } from '@/components/auth/RelayAccountNotice';
import { Heading } from '@/components/ui/typography';
import { Card } from '@/components/ui/card';
import { HeldAccountExits } from '@/app/account/security/HeldAccountExits';
import { OpenAccepted } from '@/app/invite/accepted/OpenAccepted';
import { AccessKeyForm } from './AccessKeyForm';

/**
 * «Ключ за достъп» (#3463, owner 2026-12-08): where a new account nobody has
 * let in is held until it spends a key.
 *
 * The terms page's shape: the Edge sends a held session here with `next`; not
 * signed in goes to login. `next` is sanitised here, where it is read.
 *
 * A session no longer held goes on, but never by a plain redirect. The hold is
 * a claim in the cookie and a server component cannot rewrite the cookie, so
 * the Edge would read the old claim and send the person straight back here:
 * everybody waiting for a key, on the day registration opens. The browser
 * refreshes the session first, then opens `next`.
 */
export async function generateMetadata(): Promise<Metadata> {
    const t = await getTranslations('accessKey');
    return { title: t('title') };
}

interface PageProps {
    searchParams: Promise<{ next?: string }>;
}

export default async function AccessKeyPage({ searchParams }: PageProps) {
    const session = await auth();
    if (!session?.user?.id) {
        redirect('/login');
    }
    // A suspended account is told so, not asked for a key it could not use.
    await redirectIfSuspended(session.user.id);

    const { next } = await searchParams;
    const safeNext = sanitizeRedirectPath(next);
    const destination = safeNext === '/' ? '/tenants' : safeNext;
    const t = await getTranslations('accessKey');
    const held = session.user.accessPending === true;

    return (
        <main className="mx-auto w-full max-w-xl px-4 py-12 space-y-default">
            <Heading level={1}>{held ? t('title') : t('openTitle')}</Heading>
            {held ? (
                <>
                    <p className="text-content-muted">{t('why')}</p>
                    <RelayAccountNotice userId={session.user.id} />
                    <Card className="p-6 space-y-default">
                        <AccessKeyForm next={destination} />
                    </Card>
                    <HeldAccountExits userId={session.user.id} />
                </>
            ) : (
                <OpenAccepted
                    destination={destination}
                    labels={{ opening: t('opening'), failed: t('openFailed'), retry: t('openRetry') }}
                />
            )}
        </main>
    );
}
