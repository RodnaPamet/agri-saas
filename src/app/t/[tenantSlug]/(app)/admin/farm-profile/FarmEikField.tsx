'use client';

/**
 * The farm's ЕИК. Not part of the form around it: a number is submitted once,
 * checked by staff, and only then stored (#3844). So a farm with none gets a
 * field and its own button, and every other farm sees where its number stands.
 */
import { useState } from 'react';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import { useTenantApiUrl } from '@/lib/tenant-context-provider';

export type EikVerification = 'NONE' | 'PENDING' | 'VERIFIED' | 'DISPUTED';

interface FarmEikFieldProps {
    /** The stored number; empty until staff have confirmed one. */
    eik: string;
    verification: EikVerification;
    onSubmitted: () => void;
}

export function FarmEikField({ eik, verification, onSubmitted }: FarmEikFieldProps) {
    const t = useTranslations('admin.farmProfile');
    const apiUrl = useTenantApiUrl();
    const [value, setValue] = useState('');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);

    if (eik || verification !== 'NONE') {
        return (
            <FormField label={t('fields.eik')} description={t(`eikField.state.${verification}`)}>
                <Input value={eik} readOnly />
            </FormField>
        );
    }

    async function submit() {
        setBusy(true);
        setError(null);
        try {
            const res = await fetch(apiUrl('/admin/farm-profile/eik'), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ eik: value.trim() }),
            });
            if (res.ok) {
                onSubmitted();
                return;
            }
            const refused = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
            setError(refused?.error?.message ?? t('eikField.failed'));
        } catch {
            setError(t('eikField.failed'));
        } finally {
            setBusy(false);
        }
    }

    return (
        <div className="space-y-tight">
            <FormField label={t('fields.eik')} description={t('eikField.hint')} error={error ?? undefined}>
                <Input
                    inputMode="numeric"
                    autoComplete="off"
                    maxLength={32}
                    value={value}
                    onChange={(e) => setValue(e.target.value)}
                />
            </FormField>
            <Button
                variant="secondary"
                onClick={() => void submit()}
                disabled={busy || !value.trim()}
                loading={busy}
            >
                {busy ? t('eikField.submitting') : t('eikField.submit')}
            </Button>
        </div>
    );
}
