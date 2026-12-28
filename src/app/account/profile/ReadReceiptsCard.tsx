'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';

import { Heading } from '@/components/ui/typography';
import { Switch } from '@/components/ui/switch';
import { apiPut } from '@/lib/api-client';
import { useToast } from '@/components/ui/hooks';

/**
 * «Видяно» in direct messages (OD19, #3859): on by default, and it works both
 * ways, which the text says because the switch alone cannot. Flips at once and
 * flips back if the write fails, like `ChannelDigestCard`: a person must not
 * be left thinking their readings are private when they are not.
 */
export function ReadReceiptsCard({ initialEnabled }: { initialEnabled: boolean }) {
    const t = useTranslations('account.readReceipts');
    const toast = useToast();
    const [enabled, setEnabled] = useState(initialEnabled);
    const [saving, setSaving] = useState(false);

    async function change(next: boolean): Promise<void> {
        setEnabled(next);
        setSaving(true);
        try {
            await apiPut('/api/account/read-receipts', { enabled: next });
        } catch {
            setEnabled(!next);
            toast.error(t('saveFailed'));
        } finally {
            setSaving(false);
        }
    }

    return (
        <div className="mt-6 space-y-default rounded-lg border border-border-subtle bg-bg-default p-default">
            <div className="space-y-1">
                <Heading level={2} className="text-sm">
                    {t('title')}
                </Heading>
                <p className="text-xs text-content-muted">{t('description')}</p>
            </div>
            <div className="flex items-center justify-between gap-default">
                <span className="text-sm text-content-default">{t('label')}</span>
                <Switch
                    checked={enabled}
                    disabled={saving}
                    onCheckedChange={change}
                    aria-label={t('label')}
                />
            </div>
        </div>
    );
}
