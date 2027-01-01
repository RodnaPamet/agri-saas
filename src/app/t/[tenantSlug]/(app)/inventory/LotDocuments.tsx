'use client';

/**
 * The files of the farm's library that belong to this lot: link one that is
 * there, upload a new one, or take one off. The file itself stays in
 * «Документи», with that page's own checks.
 *
 * Shown only to a role that may see documents, because the names are often
 * people's.
 */
import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Combobox } from '@/components/ui/combobox';
import { FormField } from '@/components/ui/form-field';
import { Plus } from '@/components/ui/icons/nucleo';
import { InlineNotice } from '@/components/ui/inline-notice';
import { useToast, useToastWithUndo } from '@/components/ui/hooks';
import { Heading } from '@/components/ui/typography';
import { ApiClientError, apiDelete, apiPost } from '@/lib/api-client';
import { LOT_DOCUMENT_HOLD_MONTHS } from '@/lib/documents/lot-hold';
import type { TraceDocumentState } from '@/lib/inventory/trace-contract';
import { useTenantSWR } from '@/lib/hooks/use-tenant-swr';
import { useDateFormat } from '@/lib/i18n/use-date-format';
import { usePermissions, useTenantApiUrl } from '@/lib/tenant-context-provider';
import type { DocumentList, DocumentSettings } from '../documents/document-row';
import { downloadDocument } from '../documents/download-document';
import { UploadDocumentModal } from '../documents/UploadDocumentModal';

interface LotDocument {
    documentId: string;
    /** Null once a person deleted the file. */
    name: string | null;
    expiresOn: string | null;
    purgedAt: string | null;
    state: TraceDocumentState;
}
interface LotDocumentList { rows: LotDocument[]; truncated: boolean }

export function LotDocuments({ lotId, farmSlug, onChanged }: { lotId: string; farmSlug: string; onChanged: () => void }) {
    const t = useTranslations('inventory.lotDocuments');
    const { documents: may } = usePermissions();
    const buildUrl = useTenantApiUrl();
    const { formatDate } = useDateFormat();
    const toast = useToast();
    const triggerUndoToast = useToastWithUndo();

    const path = `/inventory/lots/${lotId}/documents`;
    const linked = useTenantSWR<LotDocumentList>(may.view ? path : null, { keepPreviousData: false });
    const library = useTenantSWR<DocumentList>(may.view && may.upload ? '/documents' : null);
    const settings = useTenantSWR<DocumentSettings>(may.view && may.upload ? '/documents/settings' : null);

    const [chosen, setChosen] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const [uploading, setUploading] = useState(false);
    /** Taken off, and still within the time to undo it. */
    const [removing, setRemoving] = useState<ReadonlySet<string>>(new Set());

    if (!may.view) return null;

    const rows = (linked.data?.rows ?? []).filter((row) => !removing.has(row.documentId));
    const known = new Set(linked.data?.rows.map((row) => row.documentId));
    const options = (library.data?.rows ?? [])
        .filter((row) => row.purgedAt === null && !known.has(row.id))
        .map((row) => ({ value: row.id, label: row.name ?? '' }));
    const said = (error: unknown) => (error instanceof ApiClientError ? error.message : t('failed'));

    const refresh = () => {
        onChanged();
        return Promise.all([linked.mutate(), library.mutate()]);
    };
    const link = async (documentId: string, failed: (error: unknown) => string = said) => {
        setBusy(true);
        try {
            await apiPost(buildUrl(path), { documentId });
            setChosen(null);
        } catch (error) {
            toast.error(failed(error));
        } finally {
            setBusy(false);
            void refresh();
        }
    };
    const open = async (row: LotDocument) => {
        try {
            const refused = await downloadDocument(farmSlug, row.documentId, row.name);
            if (refused !== null) toast.error(refused || t('failed'));
        } catch {
            toast.error(t('failed'));
        }
    };
    const show = (documentId: string) => setRemoving((now) => new Set([...now].filter((id) => id !== documentId)));
    const removeDocument = ({ documentId, purgedAt, expiresOn }: LotDocument) => {
        setRemoving((now) => new Set([...now, documentId]));
        triggerUndoToast({
            message: purgedAt ? t('removedDeleted') : expiresOn ? t('removed', { day: formatDate(expiresOn) }) : t('removedNoLimit'),
            undoMessage: t('undo'),
            action: () => apiDelete(buildUrl(`${path}?documentId=${encodeURIComponent(documentId)}`)),
            undoAction: () => show(documentId),
            onCommit: () => void refresh().finally(() => show(documentId)),
            onError: (error) => {
                show(documentId);
                toast.error(said(error));
            },
        });
    };

    return (
        <section id="lot-documents" aria-labelledby="lot-documents-heading" className="mt-default space-y-default border-t border-border-subtle pt-default">
            <div className="flex flex-wrap items-center justify-between gap-compact">
                <Heading level={3} id="lot-documents-heading">{t('title')}</Heading>
                {may.upload && settings.data && (
                    <Button id="lot-document-upload" variant="secondary" size="sm" type="button" icon={<Plus />} onClick={() => setUploading(true)}>
                        {t('add')}
                    </Button>
                )}
            </div>
            <p className="text-sm text-content-muted">{t('intro')}</p>

            {/* A failed read is not an empty list. */}
            {!linked.data && linked.error ? (
                <div role="alert" className="flex flex-wrap items-center gap-compact">
                    <p className="text-sm text-content-error">{t('loadError')}</p>
                    <Button variant="secondary" size="sm" type="button" onClick={() => void linked.mutate()}>{t('retry')}</Button>
                </div>
            ) : !linked.data ? (
                <p className="text-sm text-content-subtle">{t('loading')}</p>
            ) : rows.length === 0 ? (
                <p className="text-sm text-content-subtle">{t('empty')}</p>
            ) : (
                <ul className="space-y-tight text-sm">
                    {rows.map((row) => (
                        <li key={row.documentId} className="flex flex-wrap items-center justify-between gap-compact border-b border-border-subtle py-1.5">
                            <span className="min-w-0 flex-1 basis-40">
                                <span className="block break-words font-medium text-content-emphasis">{row.name ?? t('deleted')}</span>
                                <span className={row.purgedAt ? 'block text-content-warning' : 'block text-content-muted'}>
                                    {row.purgedAt ? t('deletedOn', { day: formatDate(row.purgedAt) })
                                        : row.expiresOn ? t('keptUntil', { day: formatDate(row.expiresOn) }) : t('keptForever')}
                                </span>
                                {!row.purgedAt && row.state !== 'AVAILABLE' && (
                                    <span className="block text-content-warning">{t(row.state === 'INFECTED' ? 'infected' : 'unchecked')}</span>
                                )}
                            </span>
                            <span className="flex flex-wrap gap-tight">
                                {!row.purgedAt && row.state === 'AVAILABLE' && (
                                    <Button variant="secondary" size="sm" type="button" onClick={() => void open(row)}>{t('open')}</Button>
                                )}
                                {may.upload && (
                                    <Button
                                        variant="ghost"
                                        size="sm"
                                        type="button"
                                        aria-label={t('removeOf', { name: row.name ?? t('deleted') })}
                                        onClick={() => removeDocument(row)}
                                    >
                                        {t('remove')}
                                    </Button>
                                )}
                            </span>
                        </li>
                    ))}
                </ul>
            )}
            {linked.data?.truncated && <InlineNotice variant="info">{t('truncated', { count: linked.data.rows.length })}</InlineNotice>}

            {may.upload && library.data && (
                <FormField label={t('choose')} hint={library.data.truncated ? t('chooseCut', { count: library.data.rows.length }) : undefined}>
                    <div className="flex items-end gap-compact">
                        <div className="min-w-0 flex-1">
                            <Combobox
                                id="lot-document-choose"
                                options={options}
                                selected={options.find((o) => o.value === chosen) ?? null}
                                setSelected={(o) => setChosen(o?.value ?? null)}
                                placeholder={t('choosePlaceholder')}
                                searchPlaceholder={t('chooseSearch')}
                                emptyState={t('chooseNone')}
                            />
                        </div>
                        <Button
                            id="lot-document-link"
                            variant="secondary"
                            size="sm"
                            type="button"
                            loading={busy}
                            disabled={busy || chosen === null}
                            onClick={() => chosen && void link(chosen)}
                        >
                            {t('link')}
                        </Button>
                    </div>
                </FormField>
            )}

            {uploading && settings.data && (
                <UploadDocumentModal
                    farmSlug={farmSlug}
                    file={null}
                    settings={settings.data}
                    keptAtLeastMonths={LOT_DOCUMENT_HOLD_MONTHS}
                    onClose={() => setUploading(false)}
                    onUploaded={(documentId) => {
                        setUploading(false);
                        // The file is safe in the library even when the link fails.
                        void link(documentId, () => t('uploadedNotLinked'));
                    }}
                />
            )}
        </section>
    );
}
