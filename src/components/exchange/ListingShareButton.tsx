'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { InlineNotice } from '@/components/ui/inline-notice';
import { ShareKitPanel } from '@/components/share/ShareKitPanel';
import { SHARE_EVENT_NAMES } from '@/app-layer/telemetry/usage-events';
import { ApiClientError, apiGet } from '@/lib/api-client';
import { shareKitForMessage, type ShareKit } from '@/lib/public-profile/share-links';
import { recordUsageEvent } from '@/lib/telemetry/usage-client';
import { useTenantApiUrl, useTenantContext } from '@/lib/tenant-context-provider';

interface ShareTarget {
    listingId: string;
    farm: { handle: string; displayName: string } | null;
    url: string | null;
}

type State =
    | { kind: 'closed' }
    | { kind: 'loading' }
    | { kind: 'ready'; kit: ShareKit }
    | { kind: 'refused'; reason: 'pastDue' | 'unavailable' | 'failed' };

/**
 * «Сподели» on an exchange listing — #2772.
 *
 * The target is ASKED for when the panel opens, never derived from the row
 * the screen holds. That row can be minutes old, and two rules must be true at
 * the moment of sharing: the caller's farm is not PAST_DUE-restricted from the
 * exchange, and the listing is in none of its hidden states. Both live in
 * `getListingShareTarget`; this component only renders what it was told.
 *
 * `message` is composed by the caller in the reader's language — the route
 * returns no prose — and the url (the seller's public page, or none) is
 * appended by `shareKitForMessage`, the same composition the profile uses.
 */
export function ListingShareButton({
    listingId,
    message,
}: {
    listingId: string;
    message: string;
}) {
    const t = useTranslations('shareKit');
    const buildUrl = useTenantApiUrl();
    const { tenantSlug } = useTenantContext();
    const [state, setState] = useState<State>({ kind: 'closed' });

    const open = async () => {
        setState({ kind: 'loading' });
        try {
            const target = await apiGet<ShareTarget>(
                buildUrl(`/exchange/listings/${encodeURIComponent(listingId)}/share`),
            );
            setState({ kind: 'ready', kit: shareKitForMessage(message, target.url) });
        } catch (err) {
            if (err instanceof ApiClientError && err.code === 'PAST_DUE_RESTRICTED') {
                setState({ kind: 'refused', reason: 'pastDue' });
            } else if (err instanceof ApiClientError && err.status === 404) {
                setState({ kind: 'refused', reason: 'unavailable' });
            } else {
                setState({ kind: 'refused', reason: 'failed' });
            }
        }
    };

    if (state.kind === 'closed' || state.kind === 'loading') {
        return (
            <Button
                id={`listing-share-${listingId}`}
                variant="secondary"
                size="sm"
                className="w-full"
                loading={state.kind === 'loading'}
                onClick={() => void open()}
            >
                {t('shareListing')}
            </Button>
        );
    }

    if (state.kind === 'refused') {
        const copy =
            state.reason === 'pastDue'
                ? t('listingPastDue')
                : state.reason === 'unavailable'
                  ? t('listingUnavailable')
                  : t('failed');
        return <InlineNotice variant="warning">{copy}</InlineNotice>;
    }

    return (
        <ShareKitPanel
            kit={state.kit}
            idPrefix={`listing-share-${listingId}`}
            labels={{
                heading: t('heading'),
                nativeShare: t('native'),
                viber: t('viber'),
                whatsapp: t('whatsapp'),
                copyLink: t('copyLink'),
                copyText: t('copyText'),
                copied: t('copied'),
                qrTitle: t('qrTitle'),
            }}
            onShared={(channel) => {
                // A listing kit has no A6 card — see SHARE_EVENT_NAMES.
                if (channel === 'card') return;
                recordUsageEvent(tenantSlug, SHARE_EVENT_NAMES.listing[channel]);
            }}
        />
    );
}
