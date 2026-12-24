'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';

import { useTenantApiUrl } from '@/lib/tenant-context-provider';

/**
 * Sends the farm's ЕИК or УРН to be checked by staff.
 *
 * `submit` resolves to `sent`, to `decided` when staff have settled that number
 * already, and to `refused`; the last two leave the server's sentence in `error`.
 */
export function useSubmitFarmNumber(kind: 'eik' | 'urn') {
    const t = useTranslations('admin.farmProfile');
    const apiUrl = useTenantApiUrl();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);

    async function submit(value: string): Promise<'sent' | 'decided' | 'refused'> {
        setBusy(true);
        setError(null);
        try {
            const res = await fetch(apiUrl(`/admin/farm-profile/${kind}`), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ [kind]: value.trim() }),
            });
            if (res.ok) return 'sent';
            const refused = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
            setError(refused?.error?.message ?? t(`${kind}Field.failed`));
            return res.status === 409 ? 'decided' : 'refused';
        } catch {
            setError(t(`${kind}Field.failed`));
            return 'refused';
        } finally {
            setBusy(false);
        }
    }

    return { submit, busy, error };
}
