'use client';

/**
 * «Заявки за обаждане» — the console half of P10.5 §1b.
 *
 * A lead is a phone number held only so that somebody can ring it, so the
 * screen has two verbs: mark it contacted, and delete it once dealt with.
 * Delete goes through Epic 67's undo window and there is nothing behind it.
 * The inviter is never shown — «чрез покана» says only that it came through
 * one.
 */
import { useTranslations } from 'next-intl';
import * as React from 'react';

import { EntityListPage } from '@/components/layout/EntityListPage';
import { EmptyState } from '@/components/ui/empty-state';
import { useToastWithUndo } from '@/components/ui/hooks';
import { CircleCheck, Trash } from '@/components/ui/icons/nucleo';
import { StatusBadge } from '@/components/ui/status-badge';
import { createColumns } from '@/components/ui/table';
import { TableTitleCell } from '@/components/ui/table-title-cell';
import { Tooltip } from '@/components/ui/tooltip';
import { FilterProvider, useFilterContext } from '@/components/ui/filter';
import { ApiClientError, apiDelete, apiPatch } from '@/lib/api-client';
import { useTenantSWR } from '@/lib/hooks/use-tenant-swr';
import { useDateFormat } from '@/lib/i18n/use-date-format';
import { useTenantApiUrl } from '@/lib/tenant-context-provider';

interface LeadRow {
    id: string;
    contactName: string;
    contactPhone: string;
    contactEmail: string | null;
    referred: boolean;
    createdAt: string;
    contactedAt: string | null;
}

const ICON_BTN =
    'inline-flex h-7 w-7 items-center justify-center rounded-md text-content-muted transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

export function ReferralLeadsConsoleClient({ tenantSlug }: { tenantSlug: string }) {
    const filterCtx = useFilterContext([], [], { syncUrl: false });
    return (
        <FilterProvider value={filterCtx}>
            <ReferralLeadsConsoleInner tenantSlug={tenantSlug} />
        </FilterProvider>
    );
}

function ReferralLeadsConsoleInner({ tenantSlug }: { tenantSlug: string }) {
    const t = useTranslations('referralLeadsConsole');
    const { formatDateTime } = useDateFormat();
    const apiUrl = useTenantApiUrl();
    const triggerUndoToast = useToastWithUndo();
    const { data, error, isLoading, mutate } = useTenantSWR<LeadRow[]>('/admin/referral-leads');
    const [hidden, setHidden] = React.useState<ReadonlySet<string>>(() => new Set());
    const [failed, setFailed] = React.useState<string | null>(null);

    const rows = React.useMemo(() => (data ?? []).filter((r) => !hidden.has(r.id)), [data, hidden]);

    const markContacted = React.useCallback(
        async (row: LeadRow) => {
            setFailed(null);
            try {
                await apiPatch(apiUrl(`/admin/referral-leads/${encodeURIComponent(row.id)}`), {});
                void mutate();
            } catch {
                setFailed(t('actionFailed'));
            }
        },
        [apiUrl, mutate, t],
    );

    const handleDelete = React.useCallback(
        (row: LeadRow) => {
            const restore = () =>
                setHidden((prev) => {
                    const next = new Set(prev);
                    next.delete(row.id);
                    return next;
                });
            setHidden((prev) => new Set(prev).add(row.id));
            triggerUndoToast({
                message: t('deletedToast'),
                undoMessage: t('undo'),
                action: async () => {
                    try {
                        await apiDelete(apiUrl(`/admin/referral-leads/${encodeURIComponent(row.id)}`));
                    } catch (err) {
                        if (err instanceof ApiClientError && err.status === 404) return;
                        throw err;
                    }
                },
                undoAction: restore,
                onError: restore,
                onCommit: () => {
                    void mutate();
                },
            });
        },
        [apiUrl, mutate, t, triggerUndoToast],
    );

    const columns = React.useMemo(
        () =>
            createColumns<LeadRow>([
                {
                    id: 'name',
                    header: t('colName'),
                    accessorFn: (r) => r.contactName,
                    cell: ({ row }) => (
                        <TableTitleCell id={`referral-lead-${row.original.id}`}>{row.original.contactName}</TableTitleCell>
                    ),
                    meta: { mobileCard: { slot: 'title' } },
                },
                {
                    id: 'phone',
                    header: t('colPhone'),
                    accessorFn: (r) => r.contactPhone,
                    cell: ({ row }) => (
                        <a className="tabular-nums underline underline-offset-2" href={`tel:${row.original.contactPhone}`}>
                            {row.original.contactPhone}
                        </a>
                    ),
                    meta: { mobileCard: { slot: 'meta', label: t('colPhone') } },
                },
                {
                    id: 'email',
                    header: t('colEmail'),
                    accessorFn: (r) => r.contactEmail ?? '',
                    cell: ({ row }) => <span className="text-content-muted">{row.original.contactEmail ?? '—'}</span>,
                    meta: { mobileCard: { slot: 'meta', label: t('colEmail'), hideWhenEmpty: true } },
                },
                {
                    id: 'status',
                    header: t('colStatus'),
                    accessorFn: (r) => (r.contactedAt ? 1 : 0),
                    cell: ({ row }) =>
                        row.original.contactedAt ? (
                            <StatusBadge variant="success">{t('contacted')}</StatusBadge>
                        ) : (
                            <StatusBadge variant="warning">{t('waiting')}</StatusBadge>
                        ),
                    meta: { mobileCard: { slot: 'status' } },
                },
                {
                    id: 'created',
                    header: t('colCreated'),
                    accessorFn: (r) => r.createdAt,
                    cell: ({ row }) => (
                        <span className="text-content-muted tabular-nums">
                            {formatDateTime(row.original.createdAt)}
                            {row.original.referred ? ` · ${t('viaInvitation')}` : ''}
                        </span>
                    ),
                    meta: { mobileCard: { slot: 'meta', label: t('colCreated') } },
                },
                {
                    id: 'actions',
                    header: '',
                    enableHiding: false,
                    cell: ({ row }) => (
                        <div className="flex items-center justify-end gap-tight">
                            {row.original.contactedAt ? null : (
                                <Tooltip content={t('markContacted')}>
                                    <button
                                        type="button"
                                        aria-label={t('markContacted')}
                                        className={`${ICON_BTN} hover:bg-bg-muted hover:text-content-emphasis`}
                                        id={`referral-lead-contacted-${row.original.id}`}
                                        onClick={() => void markContacted(row.original)}
                                    >
                                        <CircleCheck className="h-3.5 w-3.5" aria-hidden />
                                    </button>
                                </Tooltip>
                            )}
                            <Tooltip content={t('delete')}>
                                <button
                                    type="button"
                                    aria-label={t('delete')}
                                    className={`${ICON_BTN} hover:bg-bg-error hover:text-content-error`}
                                    id={`referral-lead-delete-${row.original.id}`}
                                    onClick={() => handleDelete(row.original)}
                                >
                                    <Trash className="h-3.5 w-3.5" aria-hidden />
                                </button>
                            </Tooltip>
                        </div>
                    ),
                    meta: { mobileCard: { slot: 'actions' } },
                },
            ]),
        [formatDateTime, handleDelete, markContacted, t],
    );

    return (
        <EntityListPage<LeadRow>
            className="animate-fadeIn gap-section"
            header={{
                breadcrumbs: [
                    { label: t('breadcrumbAdmin'), href: `/t/${tenantSlug}/admin` },
                    { label: t('breadcrumbCurrent') },
                ],
                title: t('title'),
                explains: t('description'),
                description: failed ?? undefined,
            }}
            filters={{ defs: [] }}
            table={{
                data: rows,
                columns,
                loading: isLoading && !data,
                error: error && !data ? t('loadFailed') : undefined,
                getRowId: (r) => r.id,
                selectionEnabled: false,
                mobileFallback: 'card',
                emptyState: (
                    <EmptyState size="sm" variant="no-records" title={t('emptyTitle')} description={t('emptyDescription')} />
                ),
                resourceName: (plural) => (plural ? t('leads') : t('lead')),
            }}
        />
    );
}
