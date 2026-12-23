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
import { AccessKeyForm } from './AccessKeyForm';

/**
 * «Ключ за достъп» (#3463, owner 2026-12-08): where a new account nobody has
 * let in is held until it spends a key.
 *
 * The terms page's shape: the Edge sends a held session here with `next`; a
 * session not held has no business here and goes on; not signed in goes to
 * login. `next` is sanitised here, where it is read.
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
    if (session.user.accessPending !== true) {
        redirect(safeNext === '/' ? '/tenants' : safeNext);
    }

    const t = await getTranslations('accessKey');
    return (
        <main className="mx-auto w-full max-w-xl px-4 py-12 space-y-default">
            <Heading level={1}>{t('title')}</Heading>
            <p className="text-content-muted">{t('why')}</p>
            <RelayAccountNotice userId={session.user.id} />
            <Card className="p-6 space-y-default">
                <AccessKeyForm next={safeNext === '/' ? '/tenants' : safeNext} />
            </Card>
            <HeldAccountExits userId={session.user.id} />
        </main>
    );
}
