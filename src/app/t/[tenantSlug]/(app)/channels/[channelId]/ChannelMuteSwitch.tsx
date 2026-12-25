'use client';

/**
 * «Без известия» — stops alerts about mentions and answers in one channel
 * (#3857), as the iPhone does. For members only: a mute is part of a
 * membership, so the page does not mount this for anybody else.
 *
 * It flips at once and flips BACK when the server refuses, with a toast: a
 * switch left on would say «no alerts» while they go on arriving.
 */
import { useTranslations } from 'next-intl';
import * as React from 'react';

import { useToast } from '@/components/ui/hooks';
import { Switch } from '@/components/ui/switch';
import { apiDelete, apiPost } from '@/lib/api-client';

export function ChannelMuteSwitch({
    channelId,
    muted,
    onChanged,
    onFailed,
}: {
    channelId: string;
    /** What the server holds. */
    muted: boolean;
    onChanged: (muted: boolean) => void;
    onFailed: () => void;
}) {
    const t = useTranslations('channels.mute');
    const toast = useToast();
    const [saving, setSaving] = React.useState<boolean | null>(null);
    const titleId = React.useId();
    const hintId = React.useId();
    const shown = saving ?? muted;

    async function change(next: boolean): Promise<void> {
        if (saving !== null) return;
        const path = `/api/social/channels/${encodeURIComponent(channelId)}/mute`;
        setSaving(next);
        try {
            if (next) await apiPost(path, {});
            else await apiDelete(path);
            onChanged(next);
        } catch {
            toast.error(t('failed'));
            onFailed();
        } finally {
            setSaving(null);
        }
    }

    return (
        // The whole line is the target: the switch alone is under 44px.
        <label className="flex min-h-11 cursor-pointer items-center gap-compact">
            <Switch
                checked={shown}
                // Not `disabled`: that would drop the keyboard focus.
                aria-disabled={saving !== null || undefined}
                onCheckedChange={(next) => void change(next)}
                aria-labelledby={titleId}
                aria-describedby={hintId}
            />
            <span className="min-w-0">
                <span id={titleId} className="block text-sm text-content-emphasis">
                    {t('title')}
                </span>
                <span id={hintId} className="block text-xs text-content-muted">
                    {shown ? t('hintOn') : t('hintOff')}
                </span>
            </span>
        </label>
    );
}
