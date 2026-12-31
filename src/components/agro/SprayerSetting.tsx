'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { apiPut } from '@/lib/api-client';
import { useTenantApiUrl } from '@/lib/tenant-context-provider';

/**
 * Whether the farm's sprayer reduces drift, asked once beside the hours it
 * decides (#4120; owner, 2026-12-31). Until it is answered the strict limit holds.
 */
export function SprayerSetting({ reducesDrift, canWrite, onSaved }: { reducesDrift: boolean | null; canWrite: boolean; onSaved: () => void }) {
    const t = useTranslations('ag.sprayer');
    const apiUrl = useTenantApiUrl();
    const [changing, setChanging] = useState(false);
    const [saving, setSaving] = useState(false);
    const [failed, setFailed] = useState(false);

    const answer = async (value: boolean) => {
        setSaving(true);
        setFailed(false);
        try {
            await apiPut(apiUrl('/climate/sprayer'), { reducesDrift: value });
            setChanging(false);
            onSaved();
        } catch {
            setFailed(true);
        } finally {
            setSaving(false);
        }
    };

    const asking = canWrite && (reducesDrift === null || changing);
    return (
        <div className="mt-1 space-y-tight text-xs text-content-muted" data-testid="sprayer-setting">
            <p>{t(reducesDrift === null ? 'unanswered' : reducesDrift ? 'reduces' : 'doesNot')}</p>
            {asking ? (
                <div className="flex flex-wrap items-center gap-tight">
                    <span className="text-content-default">{t('question')}</span>
                    <Button variant="secondary" size="xs" disabled={saving} onClick={() => void answer(true)}>{t('yes')}</Button>
                    <Button variant="secondary" size="xs" disabled={saving} onClick={() => void answer(false)}>{t('no')}</Button>
                </div>
            ) : canWrite ? (
                <Button variant="ghost" size="xs" onClick={() => setChanging(true)}>{t('change')}</Button>
            ) : null}
            {failed && <p className="text-content-error" role="alert">{t('failed')}</p>}
        </div>
    );
}
