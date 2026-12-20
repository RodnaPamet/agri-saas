import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { getTranslations } from 'next-intl/server';

import { readInviterPublicName, resolveLiveReferral } from '@/app-layer/usecases/referrals';
import { Card } from '@/components/ui/card';
import { Heading } from '@/components/ui/typography';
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
    const canRegister = await isFeatureEnabled('social.farm-registration', null);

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
                <p id="referral-staff-will-call">{t('staffWillCall')}</p>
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
                {canRegister ? (
                    <Link
                        href="/start"
                        id="referral-register"
                        className="block text-center text-sm underline underline-offset-2"
                    >
                        {t('haveKey')}
                    </Link>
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
