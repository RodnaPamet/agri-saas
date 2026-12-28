'use client';

/**
 * Slow a channel down, close it, or open it again (#3858).
 *
 * One channel is chosen and then changed, rather than a row of controls for
 * each of nearly fifty: a stray press here reaches everybody in the channel.
 * What already differs from normal is listed first, so a channel slowed last
 * month is not forgotten.
 */
import { useLocale, useTranslations } from 'next-intl';
import * as React from 'react';

import { Button } from '@/components/ui/button';
import { Combobox } from '@/components/ui/combobox';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { ErrorState } from '@/components/ui/error-state';
import { FormField } from '@/components/ui/form-field';
import { InlineNotice } from '@/components/ui/inline-notice';
import { Skeleton } from '@/components/ui/skeleton';
import { ToggleGroup } from '@/components/ui/toggle-group';
import { Heading } from '@/components/ui/typography';
import { apiPatch } from '@/lib/api-client';
import { SLOW_MODE_STEPS } from '@/lib/channels/slow-mode';
import { useTenantSWR } from '@/lib/hooks/use-tenant-swr';
import { useTenantApiUrl } from '@/lib/tenant-context-provider';

import { refusalReason } from './refusal-reason';

interface Row {
    id: string;
    key: string;
    nameBg: string;
    nameEn: string;
    memberCount: number;
    slowModeSeconds: number;
    archivedAt: string | null;
}

const PATH = '/admin/moderation/channels';

export function ChannelSettings() {
    const t = useTranslations('moderationQueue.channels');
    const locale = useLocale();
    const apiUrl = useTenantApiUrl();
    const { data, error, mutate } = useTenantSWR<{ channels: Row[] }>(PATH);

    const [channelId, setChannelId] = React.useState<string | null>(null);
    /** The wait chosen but not saved. Null: the channel's own. */
    const [wait, setWait] = React.useState<string | null>(null);
    const [confirming, setConfirming] = React.useState(false);
    const [busy, setBusy] = React.useState(false);
    const [notice, setNotice] = React.useState<{ ok: boolean; text: string } | null>(null);

    const nameOf = (c: Row) => (locale === 'bg' ? c.nameBg : c.nameEn);
    const waitLabel = (seconds: number) =>
        seconds === 0
            ? t('noWait')
            : seconds < 60 ? t('seconds', { count: seconds }) : t('minutes', { count: seconds / 60 });
    const stateOf = (c: Row) =>
        [
            c.archivedAt ? t('closed') : null,
            c.slowModeSeconds > 0 ? t('slowed', { wait: waitLabel(c.slowModeSeconds) }) : null,
        ].filter(Boolean).join(', ');

    const channels = data?.channels ?? [];
    const channel = channels.find((c) => c.id === channelId) ?? null;
    const changed = channels.filter((c) => c.archivedAt || c.slowModeSeconds > 0);
    const chosenWait = wait ?? String(channel?.slowModeSeconds ?? 0);

    const save = async (change: { slowModeSeconds?: number; archived?: boolean }, done: string) => {
        if (!channel) return;
        setBusy(true);
        setNotice(null);
        try {
            const saved = await apiPatch<Row>(
                apiUrl(`${PATH}/${encodeURIComponent(channel.id)}`),
                change,
            );
            await mutate(
                { channels: channels.map((c) => (c.id === saved.id ? saved : c)) },
                { revalidate: false },
            );
            setWait(null);
            setNotice({ ok: true, text: done });
        } catch (err) {
            setNotice({ ok: false, text: refusalReason(err) ?? t('failed') });
        } finally {
            setBusy(false);
        }
    };

    return (
        <div className="rounded-lg border border-border-subtle p-default space-y-default">
            <Heading level={2}>{t('title')}</Heading>
            <p className="text-content-muted">{t('intro')}</p>
            {error && !data ? (
                <ErrorState description={t('loadFailed')} onRetry={() => void mutate()} />
            ) : !data ? (
                <Skeleton className="h-11 w-full rounded-lg" />
            ) : (
                <>
                    <p className="text-sm">
                        {changed.length === 0
                            ? t('allNormal')
                            : changed.map((c) => `${nameOf(c)}: ${stateOf(c)}`).join('; ')}
                    </p>
                    <FormField label={t('pickLabel')}>
                        <Combobox<false, Row>
                            options={channels.map((c) => ({ value: c.id, label: nameOf(c), meta: c }))}
                            selected={channel ? { value: channel.id, label: nameOf(channel) } : null}
                            setSelected={(option) => {
                                setChannelId(option?.value ?? null);
                                setWait(null);
                                setNotice(null);
                            }}
                            optionDescription={(option) => (option.meta ? stateOf(option.meta) : null)}
                            placeholder={t('pickPlaceholder')}
                            searchPlaceholder={t('pickSearch')}
                            disabled={busy}
                            matchTriggerWidth
                            caret
                        />
                    </FormField>
                    {channel ? (
                        <>
                            <div className="space-y-tight">
                                <p className="text-sm font-medium">{t('waitLabel')}</p>
                                <ToggleGroup
                                    ariaLabel={t('waitLabel')}
                                    options={SLOW_MODE_STEPS.map((s) => ({
                                        value: String(s),
                                        label: waitLabel(s),
                                        disabled: busy,
                                    }))}
                                    selected={chosenWait}
                                    selectAction={setWait}
                                />
                                <p className="text-xs text-content-muted">{t('waitHint')}</p>
                            </div>
                            <div className="flex flex-wrap gap-tight">
                                <Button
                                    variant="primary"
                                    disabled={busy || chosenWait === String(channel.slowModeSeconds)}
                                    onClick={() => void save({ slowModeSeconds: Number(chosenWait) }, t('waitSaved'))}
                                >
                                    {t('saveWait')}
                                </Button>
                                {channel.archivedAt ? (
                                    <Button
                                        variant="secondary"
                                        disabled={busy}
                                        onClick={() => void save({ archived: false }, t('reopened'))}
                                    >
                                        {t('reopen')}
                                    </Button>
                                ) : (
                                    <Button variant="secondary" disabled={busy} onClick={() => setConfirming(true)}>
                                        {t('close')}
                                    </Button>
                                )}
                            </div>
                        </>
                    ) : null}
                    {notice ? (
                        <InlineNotice variant={notice.ok ? 'success' : 'error'}>{notice.text}</InlineNotice>
                    ) : null}
                </>
            )}
            <ConfirmDialog
                showModal={confirming}
                setShowModal={setConfirming}
                tone="warning"
                title={t('closeTitle', { channel: channel ? nameOf(channel) : '' })}
                description={t('closeBody')}
                confirmLabel={t('closeConfirm')}
                cancelLabel={t('cancel')}
                onConfirm={() => save({ archived: true }, t('closedDone'))}
            />
        </div>
    );
}
