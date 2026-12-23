import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { getTranslations } from 'next-intl/server';

import { auth } from '@/auth';
import { isTermsChange, TERMS_VERSION } from '@/lib/legal/terms';
import prisma from '@/lib/prisma';
import { redirectIfSuspended } from '@/lib/auth/suspension-page';
import { sanitizeRedirectPath } from '@/lib/auth/guard';
import { RelayAccountNotice } from '@/components/auth/RelayAccountNotice';
import { Heading } from '@/components/ui/typography';
import { Card } from '@/components/ui/card';
import { OpenAccepted } from '@/app/invite/accepted/OpenAccepted';
import { HeldAccountExits } from '@/app/account/security/HeldAccountExits';
import { AcceptTermsForm } from './AcceptTermsForm';

/**
 * The consent interstitial (P3.1 / #1376).
 *
 * A signed-in session with no recorded terms acceptance is held here by the
 * Edge before it reaches any tenant or person surface. It exists because the
 * two ways into this product do not agree: `register/start` captures consent
 * inline, and a first-time Google sign-in creates its `User` row inside
 * NextAuth's `PrismaAdapter`, recording none.
 *
 * ── it is a hold, not a wall ──
 *
 * The page offers two things: accept, or sign out. It deliberately does not
 * offer "continue without accepting", because that is the state the gate
 * exists to end — and it does not trap anybody either: `/api/auth/` stays
 * reachable so sign-out works, and `/terms` and `/privacy` stay readable,
 * since asking somebody to accept a document they cannot open is not consent.
 *
 * ── why a page and not a modal ──
 *
 * A modal lives inside the app shell, which means rendering the thing being
 * gated behind it. A URL-addressable page is also what makes the Edge
 * redirect possible at all, and it is the same shape as the MFA challenge
 * (`/t/:slug/auth/mfa`) this gate is modelled on — except tenant-LESS, because
 * accepting terms is an identity-level act and a user may hold several farms.
 *
 * ── `next` ──
 *
 * Carried through so accepting returns somebody to what they were trying to
 * reach, and passed through `sanitizeRedirectPath` because it arrives from a
 * query string. The middleware sets it; a crafted one must not become an open
 * redirect.
 */
export async function generateMetadata(): Promise<Metadata> {
    const t = await getTranslations('acceptTerms');
    return { title: t('title') };
}

interface PageProps {
    searchParams: Promise<{ next?: string }>;
}

export default async function AcceptTermsPage({ searchParams }: PageProps) {
    const session = await auth();

    // Not signed in: there is nobody to record an acceptance for. The gate
    // only ever sends an authenticated session here, so this is the
    // hand-typed-URL case.
    if (!session?.user?.id) {
        redirect('/login');
    }
    // A suspended account is told so, not asked to agree to terms it could not use.
    await redirectIfSuspended(session.user.id);

    const { next } = await searchParams;
    const safeNext = sanitizeRedirectPath(next);
    const destination = safeNext === '/' ? '/tenants' : safeNext;
    const t = await getTranslations('acceptTerms');
    const held = session.user.termsPending === true;

    // A person who accepted a RETIRED version is told the terms CHANGED
    // (#3846), rather than asked as if for the first time. Read only while
    // held; a failed read asks the plain way, since the acceptance recorded
    // is the same either way.
    const stored = held
        ? await prisma.user
            .findUnique({
                where: { id: session.user.id },
                select: { acceptedTermsAt: true, acceptedTermsVersion: true },
            })
            .catch(() => null)
        : null;
    const changed = isTermsChange(stored);

    return (
        <main className="mx-auto w-full max-w-xl px-4 py-12 space-y-default">
            <Heading level={1}>
                {!held ? t('openTitle') : changed ? t('changedTitle') : t('title')}
            </Heading>
            {held ? (
                <>
                    <p className="text-content-muted">{changed ? t('changedWhy') : t('why')}</p>
                    <RelayAccountNotice userId={session.user.id} />
                    <Card className="p-6 space-y-default">
                        <AcceptTermsForm termsVersion={TERMS_VERSION} next={destination} />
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
