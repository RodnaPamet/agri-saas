'use client';

import Link from 'next/link';
import { useTranslations } from 'next-intl';

import { Bell } from '@/components/ui/icons/nucleo/bell';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/cn';
import type { NotificationItem } from '@/lib/hooks/use-notification-list';
import { useDateFormat } from '@/lib/i18n/use-date-format';

/**
 * One notification, for «Известия» and for the newest one on «Табло». Its
 * words open what it is about and mark it read; one that leads nowhere has
 * only the button.
 */
export function NotificationRow({
    item,
    onRead,
    className,
    clamp = false,
}: {
    item: NotificationItem;
    onRead: (id: string) => void;
    className?: string;
    /** Three lines of the text at most. */
    clamp?: boolean;
}) {
    const t = useTranslations('notifications');
    const { formatDateTime } = useDateFormat();
    const words = (
        <>
            <span className="block text-sm font-medium text-content-emphasis">{item.title}</span>
            <span className={cn('block text-sm text-content-default', clamp && 'line-clamp-3')}>{item.message}</span>
            <span className="mt-1 block text-xs text-content-subtle">{formatDateTime(item.createdAt)}</span>
        </>
    );
    return (
        <div className={cn('flex items-start gap-compact', item.read && 'opacity-60', className)}>
            <Bell className="mt-0.5 size-4 shrink-0 text-content-muted" aria-hidden="true" />
            {item.linkUrl ? (
                <Link
                    href={item.linkUrl}
                    onClick={() => { if (!item.read) onRead(item.id); }}
                    className="min-w-0 flex-1 rounded hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring)]"
                >
                    {words}
                </Link>
            ) : (
                <div className="min-w-0 flex-1">{words}</div>
            )}
            {!item.read && (
                <Button variant="ghost" size="sm" className="text-xs" onClick={() => onRead(item.id)}>
                    {t('markRead')}
                </Button>
            )}
        </div>
    );
}
