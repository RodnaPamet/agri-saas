import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { getTranslations } from 'next-intl/server';

import { resolveLiveReferral } from '@/app-layer/usecases/referrals';
import { buttonVariants } from '@/components/ui/button-variants';
import { Card } from '@/components/ui/card';
import { Heading } from '@/components/ui/typography';
import { isFeatureEnabled } from '@/lib/feature-flags';
import { ReferralOpenBeacon } from './ReferralOpenBeacon';

/**
 * `/r/{code}` — where a farmer's Viber invitation lands. P10.5 (#1201).
 *
 * ## It says nothing about who sent it
 *
 * The code is opaque and this page does not resolve it to a person: no name,
 * no farm, no photo. A link posted in a public Viber group is read by people
 * the inviter never chose, and a page that turned a code into a name would
 * make every code a lookup. The sender's own message — which they wrote, and
 * which carries their name if they want it to — is where the "who" lives.
 *
 * ## A dead link is a 404, an unknown one is not distinguishable from it
 *
 * The page renders only for a LIVE code (it exists and `social.referrals` is
 * on for its owner); anything else is `notFound()`. That makes a code's
 * existence observable here, which costs nothing at 2^49 codes behind the
 * Edge read limit and buys an honest answer for a link whose owner's flag was
 * turned off.
 *
 * ## It joins nobody to anything (OD28)
 *
 * The CTA is the ordinary `/start` wizard. The invitee registers a farm of
 * their own and is held at `/access-key` like anybody else; the referral is a
 * cookie the beacon sets and `POST /api/me/farms` reads afterwards to bump the
 * inviter's «Регистрирали» count.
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
    // The same global question `/start` asks, so the button never leads to a
    // 404; with registration dark the page still explains and offers sign-in.
    const canRegister = await isFeatureEnabled('social.farm-registration', null);

    return (
        <main className="min-h-screen bg-bg-page flex items-center justify-center p-4">
            <ReferralOpenBeacon code={referral.code} />
            <Card elevation="floating" className="max-w-md w-full space-y-default">
                <Heading level={1}>{t('title')}</Heading>
                <p className="text-content-muted">{t('body')}</p>
                <p className="text-content-muted">{t('ownFarm')}</p>
                <p className="text-sm text-content-muted" id="referral-access-key-note">
                    {t('accessKeyNote')}
                </p>
                {canRegister ? (
                    <Link
                        href="/start"
                        id="referral-register"
                        className={`${buttonVariants({ variant: 'primary' })} min-h-[44px] w-full`}
                    >
                        {t('register')}
                    </Link>
                ) : (
                    <p className="text-sm text-content-muted">{t('registrationClosed')}</p>
                )}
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
