'use client';

/**
 * The person's notifications in this farm, newest first, for «Известия» and
 * for the newest one on «Табло». One SWR entry, so the two cannot disagree.
 */
import { useCallback, useEffect } from 'react';

import { useRealtime } from '@/lib/realtime/use-realtime';
import { useTenantSWR } from '@/lib/hooks/use-tenant-swr';
import { useTenantApiUrl } from '@/lib/tenant-context-provider';
import { announceNotificationRead, onNotificationRead } from '@/lib/notifications-sync';
import { CACHE_KEYS } from '@/lib/swr-keys';

export interface NotificationItem {
    id: string;
    title: string;
    message: string;
    linkUrl: string | null;
    createdAt: string;
    read: boolean;
}

export function useNotificationList() {
    const apiUrl = useTenantApiUrl();
    const { data, error, mutate } = useTenantSWR<NotificationItem[]>(CACHE_KEYS.notifications.list());

    const refetch = useCallback(() => void mutate(), [mutate]);
    useRealtime('notification', refetch);
    useEffect(() => onNotificationRead('list', refetch), [refetch]);

    const markRead = useCallback(
        async (id: string) => {
            const read = (list: NotificationItem[] = []) => list.map((n) => (n.id === id ? { ...n, read: true } : n));
            try {
                await mutate(
                    async (list) => {
                        // `keepalive`: a tap also follows the row's link.
                        const res = await fetch(apiUrl(`/notifications/${id}`), {
                            method: 'PUT',
                            headers: { 'Content-Type': 'application/json' },
                            body: '{}',
                            keepalive: true,
                        });
                        if (!res.ok) throw new Error('Mark-read failed');
                        return read(list);
                    },
                    { optimisticData: read, rollbackOnError: true, revalidate: false },
                );
                announceNotificationRead('list');
            } catch {
                // Rolled back: the row is unread again, which is the truth.
            }
        },
        [apiUrl, mutate],
    );

    return { items: data, failed: Boolean(error) && !data, markRead };
}
