import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { getTranslations } from 'next-intl/server';

import { readInviterPublicName, resolveLiveReferral } from '@/app-layer/usecases/referrals';
import { Card } from '@/components/ui/card';
import { Heading } from '@/components/ui/typography';
import { OPEN_REGISTRATION_FLAG } from '@/lib/auth/access-pending';
import { buttonVariants } from '@/components/ui/button-variants';
import { isFeatureEnabled } from '@/lib/feature-flags';
import { ReferralLeadForm } from './ReferralLeadForm';
import { ReferralOpenBeacon } from './ReferralOpenBeacon';

/**
 * `/r/{code}` — where a farmer's invitation lands. P10.5 (#1201).
 *
 * ## Who sent it (owner ruling 2026-12-20)
 *
 * The inviter's PUBLISHED `PersonProfile.displayName` is shown — «Иван Ви
 * кани в Агрент» — and nothing else about them. A person with no published
 * name is not named at all: never `User.name`, which is encrypted personal
 * data published nowhere. Choosing a public name is choosing to be named here.
 *
 * ## It lets nobody in (owner ruling 2026-12-20, §1b)
 *
 * A farm-owner invitation does not bypass the access-key gate. This page says
 * that somebody from Agrent will be in touch to give them a key, and asks for
 * a name and a phone number with an explicit consent line
 * (`ReferralLeadForm`). The lead goes to the platform console, never to the
 * inviter. A person who already holds a key can still go straight to `/start`.
 *
 * ## Once registration is open nationally (owner ruling 2026-12-21)
 *
 * While `auth.open-registration` is ON nobody needs a key (`isAccessPending`
 * stamps the grant), so this page leads with «Регистрирайте стопанство» →
 * `/start` and keeps the call-back form as a SECONDARY option for somebody who
 * would rather be phoned. The flag is read on EVERY request (the page is
 * `force-dynamic` and the flag table's cache is 30 s), so a launch rollback
 * restores the key-and-call-back page without a deploy. Open registration still
 * needs `social.farm-registration`, because that is what `/start` asks — a
 * primary button into a 404 would be worse than the closed page.
 *
 * Joining somebody's farm as a МЕХАНИЗАТОР is a different invitation — the
 * personal, single-use, email-bound `TenantInvite` at `/invite/{token}` —
 * and nothing on this page can grant a membership.
 *
 * ## A dead link is a 404
 *
 * The page renders only for a LIVE code (it exists and `social.referrals` is
 * on for its owner); anything else is `notFound()`.
 */
export const dynamic = 'force-dynamic';

export async function generateMetadata(): Promise<Metadata> {
    const t = await getTranslations('referrals.landing');
    // `noindex`: an invitation is for the person it was sent to, not a page
    // for a search engine to collect a million copies of.
    return { title: t('title'), robots: { index: false, follow: false } };
}

interface PageProps {
    params: Promise<{ code: string }>;
}

export default async function ReferralLandingPage({ params }: PageProps) {
    const { code } = await params;
    const referral = await resolveLiveReferral(code);
    if (!referral) notFound();

    const t = await getTranslations('referrals.landing');
    const inviterName = await readInviterPublicName(referral.userId);
    // The same global question `/start` asks, so the link never leads to a 404.
    // Both are statements about the deployment, hence the NULL user.
    const [canRegister, registrationOpen] = await Promise.all([
        isFeatureEnabled('social.farm-registration', null),
        isFeatureEnabled(OPEN_REGISTRATION_FLAG, null),
    ]);
    const open = canRegister && registrationOpen;
    const startHref = `/r/${encodeURIComponent(referral.code)}/start`;

    return (
        <main className="min-h-screen bg-bg-page flex items-center justify-center p-4">
            <ReferralOpenBeacon code={referral.code} />
            <Card elevation="floating" className="max-w-md w-full space-y-default">
                <Heading level={1}>{t('title')}</Heading>
                {inviterName ? (
                    <p className="font-medium" id="referral-invited-by">
                        {t('invitedBy', { name: inviterName })}
                    </p>
                ) : null}
                <p className="text-content-muted">{t('body')}</p>
                <p className="text-content-muted">{t('ownFarm')}</p>
                {open ? (
                    <>
                        <p id="referral-open">{t('openBody')}</p>
                        {/* A plain <a> to `/r/{code}/start`, which sets the
                            attribution cookie and redirects to /start — so the
                            inviter keeps the credit even when the beacon script
                            has not run yet. Not <Link>: a route handler is not
                            a page, and prefetching it would set the cookie for
                            a tap nobody made. */}
                        <a
                            href={startHref}
                            id="referral-register"
                            className={buttonVariants({ variant: 'primary', className: 'w-full' })}
                        >
                            {t('register')}
                        </a>
                        <p className="text-content-muted" id="referral-call-back">
                            {t('callBackInstead')}
                        </p>
                    </>
                ) : (
                    <p id="referral-staff-will-call">{t('staffWillCall')}</p>
                )}
                <ReferralLeadForm
                    code={referral.code}
                    labels={{
                        name: t('nameLabel'),
                        phone: t('phoneLabel'),
                        email: t('emailLabel'),
                        consent: t('consent'),
                        privacyLink: t('privacyLink'),
                        submit: t('submit'),
                        submitting: t('submitting'),
                        thanks: t('thanks'),
                        failed: t('failed'),
                    }}
                />
                {canRegister && !open ? (
                    <a
                        href={startHref}
                        id="referral-register"
                        className="block text-center text-sm underline underline-offset-2"
                    >
                        {t('haveKey')}
                    </a>
                ) : null}
                <Link
                    href="/login"
                    id="referral-sign-in"
                    className="block text-center text-sm underline underline-offset-2"
                >
                    {t('signIn')}
                </Link>
            </Card>
        </main>
    );
}
