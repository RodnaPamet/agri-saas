'use client';

import { useEffect } from 'react';
import { useTranslations } from 'next-intl';

import { EmptyState } from '@/components/ui/empty-state';
import { discardSharedPhoto } from '@/lib/pwa/share-stash';

/**
 * What a share lands on while `pwa.app-integration` is off for this person
 * (P11.5, owner ruling 2026-12-21).
 *
 * The manifest is static, so Android lists Agrent in its share sheet for
 * everybody; somebody outside the rollout who shares a photo must get a polite
 * sentence and a way back, not a bare 404. The photo the service worker
 * stashed is DISCARDED here, because nothing on this page can use it.
 */
export function ShareUnavailable({ backHref }: { backHref: string }) {
    const t = useTranslations('pwa.share');

    useEffect(() => {
        void discardSharedPhoto();
    }, []);

    return (
        <main id="share-unavailable" className="min-h-[60svh] flex items-center justify-center p-4">
            <EmptyState
                title={t('unavailableTitle')}
                description={t('unavailableBody')}
                primaryAction={{ label: t('back'), href: backHref }}
            />
        </main>
    );
}
