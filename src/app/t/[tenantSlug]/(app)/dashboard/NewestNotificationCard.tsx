'use client';

/**
 * «Известия» on «Табло» (owner, 2026-12-30): the newest notification alone,
 * read or not. The title opens the list.
 */
import { useTranslations } from 'next-intl';

import { NotificationRow } from '@/components/notifications/NotificationRow';
import { Card } from '@/components/ui/card';
import { ChevronRight } from '@/components/ui/icons/nucleo/chevron-right';
import { Skeleton } from '@/components/ui/skeleton';
import { Heading, TextLink } from '@/components/ui/typography';
import { useNotificationList } from '@/lib/hooks/use-notification-list';
import { useTenantHref } from '@/lib/tenant-context-provider';

export default function NewestNotificationCard() {
    const t = useTranslations('notifications');
    const tBell = useTranslations('notificationsBell');
    const href = useTenantHref();
    const { items, failed, markRead } = useNotificationList();
    const newest = items?.[0];
    return (
        <Card>
            <section aria-labelledby="home-notifications-heading" className="space-y-default">
                <Heading level={3} id="home-notifications-heading">
                    <TextLink href={href('/notifications')}>
                        {t('title')}
                        <ChevronRight className="size-3.5" aria-hidden="true" />
                    </TextLink>
                </Heading>
                {newest ? (
                    <NotificationRow item={newest} onRead={markRead} clamp />
                ) : items ? (
                    <p className="text-xs text-content-subtle">{t('noNotifications')}</p>
                ) : failed ? (
                    <p className="text-xs text-content-subtle">{tBell('loadError')}</p>
                ) : (
                    <Skeleton className="h-10 w-full" />
                )}
            </section>
        </Card>
    );
}
