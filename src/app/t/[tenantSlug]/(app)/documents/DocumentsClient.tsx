'use client';

/**
 * «Документи» on the website (#3898): the farm's library as the phone shows
 * it, newest first. A document that is gone keeps its row, and the row says
 * what became of it.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { EntityListPage } from '@/components/layout/EntityListPage';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { EmptyState } from '@/components/ui/empty-state';
import { useToast } from '@/components/ui/hooks';
import { InlineNotice } from '@/components/ui/inline-notice';
import { createColumns } from '@/components/ui/table';
import { TableTitleCell } from '@/components/ui/table-title-cell';
import { apiDelete, apiPost, ApiClientError, parseApiError } from '@/lib/api-client';
import { takeFile, WAITING_FILE_EVENT } from '@/lib/assistant/waiting-file';
import { parseContentDispositionFilename } from '@/lib/http/content-disposition';
import { useTenantSWR } from '@/lib/hooks/use-tenant-swr';
import { useDateFormat } from '@/lib/i18n/use-date-format';
import { formatBytesIn } from '@/lib/spatial/refusal-copy';
import { DocumentSettingsCard } from './DocumentSettingsCard';
import { documentStatus, type DocumentList, type DocumentRow, type DocumentSettings } from './document-row';
import { UploadDocumentModal } from './UploadDocumentModal';

/** A copy to Drive is made within two minutes of being asked for. */
const WHILE_COPYING_MS = 30_000;

export function DocumentsClient({
    tenantSlug,
    initialList,
    initialSettings,
    mayUpload,
}: {
    tenantSlug: string;
    initialList: DocumentList;
    initialSettings: DocumentSettings;
    mayUpload: boolean;
}) {
    const t = useTranslations('documents');
    const locale = useLocale();
    const toast = useToast();
    const { formatDate } = useDateFormat();
    const list = useTenantSWR<DocumentList>('/documents', {
        fallbackData: initialList,
        refreshInterval: (now?: DocumentList) =>
            now?.rows.some((row) => row.drive.state === 'PENDING') ? WHILE_COPYING_MS : 0,
    });
    const settings = useTenantSWR<DocumentSettings>('/documents/settings', { fallbackData: initialSettings });
    const rows = useMemo(() => [...(list.data?.rows ?? [])], [list.data]);
    const current = settings.data ?? initialSettings;

    /** Undefined: closed. Null: open, and the person chooses the file there. */
    const [uploading, setUploading] = useState<File | null | undefined>(undefined);
    const [deleting, setDeleting] = useState<DocumentRow | null>(null);
    const [busy, setBusy] = useState<string | null>(null);

    // A file from the assistant's paperclip.
    useEffect(() => {
        if (!mayUpload) return;
        const take = () => {
            const file = takeFile('document', tenantSlug);
            if (file) setUploading(file);
        };
        take();
        window.addEventListener(WAITING_FILE_EVENT, take);
        return () => window.removeEventListener(WAITING_FILE_EVENT, take);
    }, [mayUpload, tenantSlug]);

    const refresh = useCallback(() => {
        void list.mutate();
        void settings.mutate();
    }, [list, settings]);

    const said = useCallback((error: unknown) => (error instanceof ApiClientError ? error.message : t('failed')), [t]);

    const download = useCallback(
        async (row: DocumentRow) => {
            setBusy(row.id);
            try {
                const res = await fetch(`/api/t/${tenantSlug}/documents/${row.id}/content`);
                if (!res.ok) {
                    toast.error((await parseApiError(res)).message ?? t('failed'));
                    return;
                }
                const url = URL.createObjectURL(await res.blob());
                const link = document.createElement('a');
                link.href = url;
                link.download = parseContentDispositionFilename(res.headers.get('Content-Disposition')) ?? row.name ?? 'document';
                document.body.appendChild(link);
                link.click();
                link.remove();
                URL.revokeObjectURL(url);
            } catch {
                toast.error(t('failed'));
            } finally {
                setBusy(null);
            }
        },
        [tenantSlug, toast, t],
    );

    const copyAgain = useCallback(
        async (row: DocumentRow) => {
            setBusy(row.id);
            try {
                await apiPost(`/api/t/${tenantSlug}/documents/${row.id}/drive-copy`, {});
                await list.mutate();
            } catch (error) {
                toast.error(said(error));
            } finally {
                setBusy(null);
            }
        },
        [tenantSlug, list, toast, said],
    );

    const columns = useMemo(
        () =>
            createColumns<DocumentRow>([
                {
                    accessorKey: 'name',
                    header: t('name'),
                    cell: ({ row }) => <TableTitleCell>{row.original.name ?? t('deletedDocument')}</TableTitleCell>,
                    meta: { mobileCard: { slot: 'title' } },
                },
                {
                    id: 'state',
                    header: t('state'),
                    accessorFn: (row) => row.expiresOn ?? '',
                    cell: ({ row }) => {
                        const status = documentStatus(row.original);
                        return (
                            <span className="text-sm">
                                {t(`status.${status.key}`, {
                                    day: status.day ? formatDate(status.day) : '',
                                    who: status.who ?? '',
                                })}
                                {row.original.purgedAt === null && row.original.drive.state !== 'OFF' && (
                                    <span className="block text-content-muted">{t(`drive.${row.original.drive.state}`)}</span>
                                )}
                            </span>
                        );
                    },
                    meta: { mobileCard: { slot: 'meta', label: t('state') } },
                },
                {
                    id: 'uploaded',
                    header: t('uploaded'),
                    accessorFn: (row) => row.uploadedAt,
                    cell: ({ row }) => (
                        <span className="text-sm text-content-muted">
                            {formatDate(row.original.uploadedAt)}
                            {row.original.uploadedBy.name && <span className="block">{row.original.uploadedBy.name}</span>}
                        </span>
                    ),
                    meta: { mobileCard: { slot: 'meta', label: t('uploaded') } },
                },
                {
                    id: 'size',
                    header: t('size'),
                    accessorFn: (row) => row.sizeBytes,
                    cell: ({ row }) => (
                        <span className="block text-right text-sm tabular-nums text-content-muted">
                            {formatBytesIn(locale, row.original.sizeBytes)}
                        </span>
                    ),
                },
                {
                    id: 'actions',
                    header: t('actions'),
                    enableSorting: false,
                    cell: ({ row }) =>
                        row.original.purgedAt === null && (
                            <span className="flex flex-wrap gap-tight">
                                <Button
                                    variant="secondary"
                                    size="sm"
                                    disabled={busy === row.original.id}
                                    onClick={() => void download(row.original)}
                                >
                                    {t('download')}
                                </Button>
                                {row.original.drive.state === 'FAILED' && current.mayEdit && (
                                    <Button
                                        variant="ghost"
                                        size="sm"
                                        disabled={busy === row.original.id}
                                        onClick={() => void copyAgain(row.original)}
                                    >
                                        {t('copyAgain')}
                                    </Button>
                                )}
                                {row.original.mayDelete && (
                                    <Button variant="ghost" size="sm" onClick={() => setDeleting(row.original)}>
                                        {t('delete')}
                                    </Button>
                                )}
                            </span>
                        ),
                    meta: { mobileCard: { slot: 'actions' } },
                },
            ]),
        [t, formatDate, locale, busy, download, copyAgain, current.mayEdit],
    );

    return (
        <EntityListPage<DocumentRow>
            className="animate-fadeIn gap-section"
            header={{
                breadcrumbs: [
                    { label: t('breadcrumbDashboard'), href: `/t/${tenantSlug}/dashboard` },
                    { label: t('title') },
                ],
                title: t('title'),
                description: t('description'),
                actions: mayUpload ? (
                    <Button variant="primary" id="upload-document-btn" onClick={() => setUploading(null)}>
                        {t('uploadTitle')}
                    </Button>
                ) : null,
            }}
            banner={list.data?.truncated ? <InlineNotice variant="info">{t('truncated')}</InlineNotice> : undefined}
            kpis={
                <DocumentSettingsCard
                    farmSlug={tenantSlug}
                    settings={current}
                    onChanged={(next) => void settings.mutate(next, { revalidate: false })}
                />
            }
            table={{
                data: rows,
                columns,
                error: list.error && rows.length === 0 ? t('failed') : undefined,
                getRowId: (row) => row.id,
                mobileFallback: 'card',
                emptyState: (
                    <EmptyState size="sm" variant="no-records" title={t('empty')} description={t('emptyDescription')} />
                ),
                'data-testid': 'documents-table',
            }}
        >
            {uploading !== undefined && (
                <UploadDocumentModal
                    key={uploading?.name ?? 'choose'}
                    farmSlug={tenantSlug}
                    file={uploading}
                    settings={current}
                    onClose={() => setUploading(undefined)}
                    onUploaded={() => {
                        setUploading(undefined);
                        refresh();
                    }}
                />
            )}
            <ConfirmDialog
                showModal={deleting !== null}
                setShowModal={() => setDeleting(null)}
                tone="danger"
                title={t('deleteTitle')}
                description={t('deleteBody')}
                confirmLabel={t('delete')}
                onConfirm={async () => {
                    if (deleting === null) return;
                    try {
                        await apiDelete(`/api/t/${tenantSlug}/documents/${deleting.id}`);
                        refresh();
                    } catch (error) {
                        toast.error(said(error));
                    }
                }}
            />
        </EntityListPage>
    );
}
