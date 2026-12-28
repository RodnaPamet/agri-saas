'use client';

import Link from 'next/link';
import { useTranslations } from 'next-intl';
import * as React from 'react';

import {
    isUnsent,
    subscribeWaiting,
    waitingMessages,
    waitingMessagesOnServer,
} from '@/lib/messaging/waiting-messages';
import { useTenantHref } from '@/lib/tenant-context-provider';

/**
 * The conversations with something of mine that has not gone (#4079).
 *
 * Above the list and not on its rows: a conversation whose FIRST message waits
 * is not in the list yet, and with no signal the list may not load at all.
 */
export function WaitingConversations() {
    const t = useTranslations('chat');
    const tenantHref = useTenantHref();
    const all = React.useSyncExternalStore(subscribeWaiting, waitingMessages, waitingMessagesOnServer);

    const conversations = new Map<string, { to: string; failed: boolean }>();
    for (const m of all.filter(isUnsent)) {
        const before = conversations.get(m.conversationId);
        conversations.set(m.conversationId, {
            to: m.to,
            failed: before?.failed === true || m.state === 'failed',
        });
    }

    return [...conversations].map(([id, { to, failed }]) => (
        <Link
            key={id}
            href={tenantHref(`/exchange/threads/dm/${encodeURIComponent(id)}`)}
            className="flex flex-wrap items-center gap-default rounded-lg border border-border-subtle bg-bg-muted p-4"
        >
            <span className="font-medium text-content-emphasis">{to}</span>
            <span className={failed ? 'text-sm text-content-error' : 'text-sm text-content-muted'}>
                {t(failed ? 'waitingUnsentList' : 'waitingForSignal')}
            </span>
        </Link>
    ));
}
