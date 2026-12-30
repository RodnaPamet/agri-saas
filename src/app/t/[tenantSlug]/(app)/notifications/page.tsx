'use client';
import { useTranslations } from 'next-intl';
import { useTenantHref } from '@/lib/tenant-context-provider';
import { NotificationRow } from '@/components/notifications/NotificationRow';
import { PageHeader } from '@/components/layout/PageHeader';
import { cardVariants } from '@/components/ui/card';
import { useNotificationList } from '@/lib/hooks/use-notification-list';
import { cn } from '@/lib/cn';

export default function NotificationsPage() {
    const tenantHref = useTenantHref();
    const t = useTranslations('notifications');
    const tBell = useTranslations('notificationsBell');
    const { items, failed, markRead } = useNotificationList();
    const notice = failed ? tBell('loadError') : !items ? t('loading') : items.length === 0 ? t('noNotifications') : null;

    return (
        <div className="space-y-section animate-fadeIn">
            <PageHeader
                breadcrumbs={[
                    { label: t('crumbDashboard'), href: tenantHref('/dashboard') },
                    { label: t('title') },
                ]}
                title={t('title')}
            />
            <div className="space-y-tight">
                {items?.map((n) => (
                    <NotificationRow
                        key={n.id}
                        item={n}
                        onRead={markRead}
                        className={cn(cardVariants({ density: 'compact' }), !n.read && 'border-l-2 border-[var(--brand-default)]')}
                    />
                ))}
                {notice && <div className={cn(cardVariants({ density: 'spacious' }), 'text-center text-content-subtle')}>{notice}</div>}
            </div>
        </div>
    );
}
