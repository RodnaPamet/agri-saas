'use client';

import type { NotificationDelivery } from '@prisma/client';
import { useRef, useState } from 'react';
import { useTranslations } from 'next-intl';

import { useToast } from '@/components/ui/hooks';
import { ToggleGroup } from '@/components/ui/toggle-group';
import { Explained } from '@/components/ui/explained';
import { Heading } from '@/components/ui/typography';
import { apiPut } from '@/lib/api-client';

const CHOICES = [
    ['IMMEDIATE', 'immediate', 'immediateHelp'],
    ['DAILY_DIGEST', 'daily', 'dailyHelp'],
    ['DISABLED', 'off', 'offHelp'],
] as const;

/**
 * Immediately, once a day, or off, for each farm of the person (#3860).
 *
 * The texts promise what `resolveDelivery` and `channel-digest` do, so a
 * change there changes them too. Optimistic like the digest switch beside it,
 * and it goes back to the last STORED choice when a write fails.
 */
export function NotificationPreferencesCard({
    initial,
}: {
    initial: { farmId: string; farmName: string; delivery: NotificationDelivery }[];
}) {
    const t = useTranslations('account.notificationPreferences');
    const toast = useToast();
    const [shown, setShown] = useState(() => new Map(initial.map((f) => [f.farmId, f.delivery])));
    const stored = useRef(new Map(shown));
    const latest = useRef(new Map(shown));
    // One write at a time: arrow keys change the choice on every press, and
    // two writes in flight could be stored in the wrong order.
    const queue = useRef<Promise<void>>(Promise.resolve());

    function choose(farmId: string, delivery: NotificationDelivery): void {
        if (latest.current.get(farmId) === delivery) return;
        const show = (value: NotificationDelivery) => {
            latest.current.set(farmId, value);
            setShown(new Map(latest.current));
        };
        show(delivery);
        queue.current = queue.current.then(async () => {
            // Overtaken while it waited. The write that overtook it follows.
            if (latest.current.get(farmId) !== delivery) return;
            try {
                await apiPut('/api/account/notification-preferences', { farmId, delivery });
                stored.current.set(farmId, delivery);
            } catch {
                toast.error(t('saveFailed'));
                if (latest.current.get(farmId) === delivery) show(stored.current.get(farmId) ?? 'IMMEDIATE');
            }
        });
    }

    if (initial.length === 0) return null;

    return (
        <div className="mt-6 space-y-default rounded-lg border border-border-subtle bg-bg-default p-default">
            <Explained
                title={
                    <Heading level={2} className="text-sm">
                        {t('title')}
                    </Heading>
                }
                name={t('title')}
            >
                <div className="space-y-compact">
                    <p>{t('description')}</p>
                    <p>{t('emails')}</p>
                </div>
            </Explained>
            <ul className="space-y-default">
                {initial.map((f) => (
                    <li key={f.farmId} className="space-y-tight">
                        <p className="text-sm text-content-default">{f.farmName}</p>
                        <ToggleGroup
                            size="sm"
                            ariaLabel={t('choiceFor', { farm: f.farmName })}
                            options={CHOICES.map(([value, label]) => ({ value, label: t(label) }))}
                            selected={shown.get(f.farmId) ?? 'IMMEDIATE'}
                            selectAction={(value) => choose(f.farmId, value as NotificationDelivery)}
                            optionClassName="normal-case"
                        />
                    </li>
                ))}
            </ul>
            {/* In sight: a choice saves at once, and one of them holds back warnings. */}
            <dl className="space-y-compact text-xs text-content-muted">
                {CHOICES.map(([value, label, help]) => (
                    <div key={value}>
                        <dt className="font-medium text-content-default">{t(label)}</dt>
                        <dd>{t(help)}</dd>
                    </div>
                ))}
            </dl>
            {initial.length > 1 && <p className="text-xs text-content-muted">{t('severalFarms')}</p>}
        </div>
    );
}
