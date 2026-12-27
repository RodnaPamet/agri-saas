'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';

import { useTenantSWR } from '@/lib/hooks/use-tenant-swr';
import { useTenantApiUrl } from '@/lib/tenant-context-provider';
import { apiPost } from '@/lib/api-client';
import { useDateFormat } from '@/lib/i18n/use-date-format';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { NumberStepper } from '@/components/ui/number-stepper';
import { useCopyToClipboard } from '@/components/ui/hooks/use-copy-to-clipboard';
import { FormField } from '@/components/ui/form-field';
import { Explained } from '@/components/ui/explained';
import { Heading } from '@/components/ui/typography';
import { InlineNotice } from '@/components/ui/inline-notice';
import { EmptyState } from '@/components/ui/empty-state';
import { StatusBadge } from '@/components/ui/status-badge';
import { ListPageShell } from '@/components/layout/ListPageShell';
import { PageBreadcrumbs } from '@/components/layout/PageBreadcrumbs';

interface AccessKeyRow {
    id: string;
    code: string;
    note: string | null;
    createdAt: string;
    usedAt: string | null;
    usedByEmail: string | null;
    revokedAt: string | null;
}

/**
 * «Ключове за достъп» (#3463): make a batch, see which are free, used (by whom
 * and when) or revoked, copy one or every free one, revoke a free one.
 */
export function AccessKeysAdminClient() {
    const t = useTranslations('accessKeysAdmin');
    const { formatDate } = useDateFormat();
    const url = useTenantApiUrl();
    const { data, isLoading, mutate } = useTenantSWR<{ keys: AccessKeyRow[] }>('/admin/access-keys');
    const [count, setCount] = useState(10);
    const [note, setNote] = useState('');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const { copy: copyText } = useCopyToClipboard();
    const [copied, setCopied] = useState<string | null>(null);

    const keys = data?.keys ?? [];
    const free = keys.filter((k) => !k.usedAt && !k.revokedAt);
    const used = keys.filter((k) => k.usedAt).length;
    const revoked = keys.filter((k) => !k.usedAt && k.revokedAt).length;

    async function create(event: React.FormEvent) {
        event.preventDefault();
        setBusy(true);
        setError(null);
        try {
            await apiPost(url('/admin/access-keys'), {
                count: Math.max(1, Math.min(100, Math.round(count))),
                note: note.trim() || null,
            });
            setNote('');
            await mutate();
        } catch {
            setError(t('failed'));
        } finally {
            setBusy(false);
        }
    }

    async function revoke(id: string) {
        setError(null);
        try {
            await apiPost(url(`/admin/access-keys/${id}/revoke`), {});
            await mutate();
        } catch {
            setError(t('failed'));
        }
    }

    async function copy(text: string, marker: string) {
        await copyText(text, {
            onSuccess: () => {
                setCopied(marker);
                setTimeout(() => setCopied(null), 1500);
            },
            onError: () => setError(t('failed')),
        });
    }

    return (
        <ListPageShell>
            <ListPageShell.Header>
                <PageBreadcrumbs items={[{ label: t('title') }]} />
                <Explained title={<Heading level={1}>{t('title')}</Heading>} name={t('title')}>
                    {t('intro')}
                </Explained>
            </ListPageShell.Header>

            <ListPageShell.Body>
                {error ? <InlineNotice variant="error">{error}</InlineNotice> : null}

                <form onSubmit={create} className="flex flex-wrap items-end gap-default">
                    <FormField label={t('count')}>
                        <NumberStepper
                            value={count}
                            onChange={setCount}
                            min={1}
                            max={100}
                            ariaLabel={t('count')}
                        />
                    </FormField>
                    <FormField label={t('note')} className="min-w-0 flex-1">
                        <Input value={note} maxLength={200} onChange={(e) => setNote(e.target.value)} />
                    </FormField>
                    <Button type="submit" variant="primary" size="sm" disabled={busy}>
                        {busy ? t('creating') : t('create')}
                    </Button>
                </form>

                {keys.length > 0 ? (
                    <div className="flex flex-wrap items-center justify-between gap-default">
                        <p className="text-sm text-content-muted">
                            {t('summary', { free: free.length, used, revoked })}
                        </p>
                        <Button
                            variant="secondary"
                            size="sm"
                            disabled={free.length === 0}
                            onClick={() => void copy(free.map((k) => k.code).join('\n'), 'all')}
                        >
                            {copied === 'all' ? t('copied') : t('copyFree')}
                        </Button>
                    </div>
                ) : null}

                {!isLoading && keys.length === 0 ? <EmptyState title={t('empty')} /> : null}

                <div className="space-y-tight">
                    {keys.map((k) => {
                        const isFree = !k.usedAt && !k.revokedAt;
                        return (
                            <div
                                key={k.id}
                                className="flex flex-wrap items-center justify-between gap-default rounded-md border border-border-default p-default"
                            >
                                <div className="min-w-0 space-y-tight">
                                    <div className="flex flex-wrap items-center gap-tight">
                                        <span className="font-mono text-sm tracking-wider text-content-default">
                                            {k.code}
                                        </span>
                                        <StatusBadge variant={isFree ? 'success' : k.usedAt ? 'info' : 'neutral'}>
                                            {isFree ? t('free') : k.usedAt ? t('used') : t('revoked')}
                                        </StatusBadge>
                                    </div>
                                    {k.note ? <p className="text-xs text-content-muted">{k.note}</p> : null}
                                    {k.usedAt ? (
                                        <p className="text-xs text-content-subtle">
                                            {k.usedByEmail
                                                ? t('usedBy', { email: k.usedByEmail, date: formatDate(k.usedAt) })
                                                : t('usedByDeleted', { date: formatDate(k.usedAt) })}
                                        </p>
                                    ) : null}
                                </div>
                                {isFree ? (
                                    <div className="flex gap-tight">
                                        <Button variant="ghost" size="sm" onClick={() => void copy(k.code, k.id)}>
                                            {copied === k.id ? t('copied') : t('copy')}
                                        </Button>
                                        <Button variant="ghost" size="sm" onClick={() => void revoke(k.id)}>
                                            {t('revoke')}
                                        </Button>
                                    </div>
                                ) : null}
                            </div>
                        );
                    })}
                </div>
            </ListPageShell.Body>
        </ListPageShell>
    );
}
