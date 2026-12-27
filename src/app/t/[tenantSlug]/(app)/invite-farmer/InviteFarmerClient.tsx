'use client';

import { useEffect, useMemo, useState } from 'react';
import { useTranslations } from 'next-intl';

import { PageBreadcrumbs } from '@/components/layout/PageBreadcrumbs';
import { ShareKitPanel } from '@/components/share/ShareKitPanel';
import { Card } from '@/components/ui/card';
import { Explained } from '@/components/ui/explained';
import { FormField } from '@/components/ui/form-field';
import { InlineNotice } from '@/components/ui/inline-notice';
import { Textarea } from '@/components/ui/textarea';
import { Heading } from '@/components/ui/typography';
import { SHARE_EVENT_NAMES } from '@/app-layer/telemetry/usage-events';
import { apiGet, apiPost } from '@/lib/api-client';
import { shareKitForMessage } from '@/lib/public-profile/share-links';

import { MechanisatorInvitePanel } from './MechanisatorInvitePanel';
import { recordUsageEvent } from '@/lib/telemetry/usage-client';

/** The shape `GET`/`POST /api/social/referrals` return. */
export interface OwnReferral {
    code: string | null;
    url: string | null;
    opened: number;
    registered: number;
    /** Newest first. `name` is the farm's PUBLISHED brand name, else null. */
    farms: { name: string | null; registeredAt: string }[];
}

/** The longest message the sender may write; Viber's own forward limit is far above it. */
export const REFERRAL_MESSAGE_MAX = 500;

type State =
    | { kind: 'loading' }
    | { kind: 'ready'; referral: OwnReferral & { url: string } }
    | { kind: 'failed' };

/**
 * The inviter's side of a referral — P10.5.
 *
 * A Bulgarian default message the sender can rewrite, then the share kit
 * (#2772): Viber first, WhatsApp, the phone's own sheet, copy, and a QR. The
 * url is appended by `shareKitForMessage`, LAST, so Viber previews it, and the
 * QR encodes the url alone.
 *
 * The code is minted on first view (`POST`, idempotent): opening this page IS
 * asking for a link, and a page that made the farmer press «Създай» before it
 * could show one would be a step with no decision in it.
 *
 * Shows two COUNTS and nothing else about the people who followed the link —
 * see `usecases/referrals.ts`.
 */
export function InviteFarmerClient({
    tenantSlug,
    canInviteMechanisator = false,
}: {
    tenantSlug: string;
    canInviteMechanisator?: boolean;
}) {
    const t = useTranslations('referrals.invite');
    const tShare = useTranslations('shareKit');
    const [state, setState] = useState<State>({ kind: 'loading' });
    const [message, setMessage] = useState(() => t('defaultMessage'));

    useEffect(() => {
        let cancelled = false;
        void (async () => {
            try {
                let referral = await apiGet<OwnReferral>('/api/social/referrals');
                if (!referral.code) referral = await apiPost<OwnReferral>('/api/social/referrals', {});
                if (cancelled) return;
                if (referral.code && referral.url) {
                    setState({ kind: 'ready', referral: { ...referral, url: referral.url } });
                } else {
                    setState({ kind: 'failed' });
                }
            } catch {
                if (!cancelled) setState({ kind: 'failed' });
            }
        })();
        return () => {
            cancelled = true;
        };
    }, []);

    const url = state.kind === 'ready' ? state.referral.url : null;
    const counts =
        state.kind === 'ready'
            ? t('counts', { opened: state.referral.opened, registered: state.referral.registered })
            : undefined;
    // An emptied message falls back to the default rather than sharing a bare
    // url with no word of explanation.
    const kit = useMemo(
        () => (url ? shareKitForMessage(message.trim() || t('defaultMessage'), url) : null),
        [message, url, t],
    );

    return (
        <main className="mx-auto w-full max-w-2xl space-y-section p-4">
            <header className="space-y-default">
                <PageBreadcrumbs
                    items={[
                        { label: t('breadcrumbDashboard'), href: `/t/${tenantSlug}/dashboard` },
                        { label: t('title') },
                    ]}
                />
                <Explained title={<Heading level={1}>{t('title')}</Heading>} name={t('title')}>
                    {t('lead')}
                </Explained>
                <p className="text-content-muted" id="invite-farmer-own-farm">
                    {t('ownFarm')}
                </p>
            </header>

            {state.kind === 'failed' && (
                <InlineNotice variant="warning">{t('failed')}</InlineNotice>
            )}

            {state.kind === 'ready' && kit && (
                <Card className="space-y-default p-6">
                    <FormField label={t('messageLabel')} explains={t('messageHint')}>
                        <Textarea
                            id="invite-farmer-message"
                            value={message}
                            maxLength={REFERRAL_MESSAGE_MAX}
                            rows={4}
                            onChange={(e) => setMessage(e.target.value)}
                        />
                    </FormField>
                    <ShareKitPanel
                        kit={kit}
                        idPrefix="invite-farmer"
                        shareTitle={t('title')}
                        labels={{
                            heading: t('shareHeading'),
                            nativeShare: tShare('native'),
                            viber: tShare('viber'),
                            whatsapp: tShare('whatsapp'),
                            copyLink: tShare('copyLink'),
                            copyText: tShare('copyText'),
                            copied: tShare('copied'),
                            qrTitle: t('qrTitle'),
                        }}
                        onShared={(channel) => {
                            // No A6 card for an invitation.
                            if (channel === 'card') return;
                            recordUsageEvent(tenantSlug, SHARE_EVENT_NAMES.referral[channel]);
                        }}
                    />
                    <Explained
                        title={
                            <p className="text-content-muted" id="invite-farmer-counts">
                                {counts}
                            </p>
                        }
                        name={counts}
                    >
                        {t('countsPrivacy')}
                    </Explained>
                    {state.referral.farms.length > 0 ? (
                        <ul className="space-y-default" id="invite-farmer-farms">
                            {state.referral.farms.map((farm, i) => (
                                <li key={`${farm.registeredAt}-${i}`} className={farm.name ? '' : 'text-content-muted'}>
                                    {farm.name ?? t('unpublishedFarm')}
                                </li>
                            ))}
                        </ul>
                    ) : null}
                </Card>
            )}

            {canInviteMechanisator && <MechanisatorInvitePanel />}
        </main>
    );
}
