'use client';

import { useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { cardVariants } from '@/components/ui/card-variants';
import { Combobox } from '@/components/ui/combobox';
import { FormField } from '@/components/ui/form-field';
import { InlineNotice } from '@/components/ui/inline-notice';
import { Label } from '@/components/ui/label';
import { ProgressBar } from '@/components/ui/progress-bar';
import { Switch } from '@/components/ui/switch';
import { Heading } from '@/components/ui/typography';
import { ApiClientError, apiPut } from '@/lib/api-client';
import { formatBytesIn } from '@/lib/spatial/refusal-copy';
import { cn } from '@/lib/cn';
import { RETENTIONS, type DocumentSettings, type Retention } from './document-row';

/** How long the documents are kept, their copy in Drive, and the room used. */
export function DocumentSettingsCard({
    farmSlug,
    settings,
    onChanged,
}: {
    farmSlug: string;
    settings: DocumentSettings;
    onChanged: (next: DocumentSettings) => void;
}) {
    const t = useTranslations('documents');
    const locale = useLocale();
    const [saving, setSaving] = useState(false);
    const [failure, setFailure] = useState<string | null>(null);
    const options = RETENTIONS.map((value) => ({ value, label: t(`retentions.${value}`) }));

    const change = async (what: { retention?: Retention; driveSync?: boolean }) => {
        setSaving(true);
        setFailure(null);
        try {
            onChanged(await apiPut<DocumentSettings>(`/api/t/${farmSlug}/documents/settings`, what));
        } catch (error) {
            setFailure(error instanceof ApiClientError ? error.message : t('settingsFailed'));
        } finally {
            setSaving(false);
        }
    };

    return (
        <section className={cn(cardVariants(), 'space-y-default')} aria-label={t('settings')}>
            <Heading level={2}>{t('settings')}</Heading>
            {failure && <InlineNotice variant="error">{failure}</InlineNotice>}
            <div className="grid gap-default md:grid-cols-3">
                <FormField label={t('retention')} description={settings.mayEdit ? t('retentionHint') : t('adminsOnly')}>
                    <Combobox
                        id="documents-retention"
                        options={options}
                        selected={options.find((o) => o.value === settings.retention) ?? null}
                        setSelected={(option) => {
                            if (option && option.value !== settings.retention) {
                                void change({ retention: option.value as Retention });
                            }
                        }}
                        disabled={!settings.mayEdit || saving}
                        hideSearch
                        matchTriggerWidth
                    />
                </FormField>
                <div className="space-y-1">
                    <div className="flex items-center gap-default">
                        <Label htmlFor="documents-drive">{t('driveSync')}</Label>
                        <Switch
                            id="documents-drive"
                            aria-label={t('driveSync')}
                            checked={settings.driveSync}
                            disabled={!settings.mayEdit || saving || (!settings.google.connected && !settings.driveSync)}
                            onCheckedChange={(on) => void change({ driveSync: on })}
                        />
                    </div>
                    <p className="text-sm text-content-muted">
                        {settings.google.connected ? t('driveWhere') : t('driveNotConnected')}
                    </p>
                </div>
                <div className="space-y-1">
                    <p className="text-sm">
                        {t('used', {
                            used: formatBytesIn(locale, settings.usedBytes),
                            limit: formatBytesIn(locale, settings.limitBytes),
                        })}
                    </p>
                    <ProgressBar
                        value={Math.min(100, Math.round((settings.usedBytes / Math.max(1, settings.limitBytes)) * 100))}
                        size="sm"
                        aria-label={t('usedAria')}
                    />
                </div>
            </div>
        </section>
    );
}
