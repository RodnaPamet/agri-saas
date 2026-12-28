'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter, useParams } from 'next/navigation';
import { useTenantApiUrl, useTenantHref, useTenantContext } from '@/lib/tenant-context-provider';
import { useFormStart } from '@/lib/hooks/use-form-start';
import { useTenantSWR } from '@/lib/hooks/use-tenant-swr';
import { startNumber, startText } from '@/lib/assistant/form-start';
import { saidAsHtml } from '@/lib/assistant/said-as-html';
import { CACHE_KEYS } from '@/lib/swr-keys';
import { EntityDetailLayout } from '@/components/layout/EntityDetailLayout';
import { MetaStrip } from '@/components/ui/meta-strip';
import { Button } from '@/components/ui/button';
import { Pen2, CalendarIcon, Trash } from '@/components/ui/icons/nucleo';
import { Tooltip } from '@/components/ui/tooltip';
import { Modal } from '@/components/ui/modal';
import { FormField } from '@/components/ui/form-field';
import { DatePicker, type DateValue } from '@/components/ui/date-picker';
import { toYMD } from '@/components/ui/date-picker/date-utils';
import { useDownloadFanfare, useToast, useToastWithUndo } from '@/components/ui/hooks';
import { parseContentDispositionFilename } from '@/lib/http/content-disposition';
import { Eyebrow, Heading } from '@/components/ui/typography';
import { cardVariants } from '@/components/ui/card';
import { cn } from '@/lib/cn';
import { apiDelete, ApiClientError, isOfflineError } from '@/lib/api-client';
import { InlineNotice } from '@/components/ui/inline-notice';
import { EmptyState } from '@/components/ui/empty-state';
import { StatusBadge, type StatusBadgeVariant } from '@/components/ui/status-badge';
import { sanitizeRichTextHtml } from '@/lib/security/sanitize';
import { useDateFormat } from '@/lib/i18n/use-date-format';
import { useNumberFormat } from '@/lib/i18n/use-number-format';
import { JournalEntryModal } from '../JournalEntryModal';
import { JournalPhotosTab } from './JournalPhotosTab';
import { LOG_ENTRY_TYPE_LABELS } from '../filter-defs';
import { useTranslations } from 'next-intl';
import type { RecordStock } from '@/lib/inventory/record-stock';
import { RecordStockLines } from './RecordStockLines';

const STATUS_BADGE: Record<string, StatusBadgeVariant> = {
    PLANNED: 'info',
    DONE: 'success',
};

type Tab = 'details' | 'quantities' | 'photos';

interface QuantityRow {
    id: string;
    measure: string;
    value: string | number;
    unitId: string;
    label?: string | null;
    unit?: { id: string; symbol: string; name: string } | null;
}
interface LocationLink {
    locationId?: string;
    location?: { id: string; name: string } | null;
}
interface EquipmentLink {
    // `LogEquipment` points at `Asset` since the Equipment merge. The
    // legacy field names stay accepted so an entry rendered from a
    // cached/offline payload minted before the merge still resolves.
    assetId?: string;
    asset?: { id: string; name: string; type?: string | null } | null;
    equipmentId?: string;
    equipment?: { id: string; name: string; category?: string | null } | null;
}
interface PhotoLink {
    id: string;
    caption?: string | null;
    createdAt: string;
    fileRecord?: { id: string; originalName?: string } | null;
}
interface LogEntryDetail {
    id: string;
    /**
     * Optimistic-lock version (#919). Replayed as If-Match when an edit is
     * queued offline, so the server rejects a stale write instead of
     * clobbering a change made while the operator had no signal.
     */
    version: number;
    type: string;
    status: string;
    title: string;
    notes?: string | null;
    occurredAt: string;
    createdAt: string;
    updatedAt: string;
    quantities?: QuantityRow[];
    files?: PhotoLink[];
    locations?: LocationLink[];
    equipment?: EquipmentLink[];
    costAmount?: number | string | null;
    costCurrency?: string | null;
    /** БАБХ — set when this entry is the INPUT_APPLICATION record of a field
     * operation, so the journal offers manual ДНЕВНИК generation. */
    operationParcelId?: string | null;
    fieldOperation?: { taskId: string; locationId: string } | null;
    /** The lot this entry's harvest made; absent on a cached older payload. */
    harvestLot?: { id: string; lotCode: string; withdrawnAt: string | null } | null;
    /** The field that harvest is known to come from. */
    harvestParcelId?: string | null;
    /** The server's own answer for this caller; absent on a cached older payload. */
    mayEdit?: boolean;
    mayDelete?: boolean;
    /** Null when the store has no part in the record; absent on a cached older payload. */
    stock?: RecordStock | null;
}

export default function JournalDetailPage() {
    const { formatDateTime } = useDateFormat();
    const { formatDecimal } = useNumberFormat();
    const params = useParams();
    const apiUrl = useTenantApiUrl();
    const tenantHref = useTenantHref();
    const { permissions, appPermissions, tenantSlug, googleIntegrationEnabled, availableModules } = useTenantContext();
    const t = useTranslations('journal.detail');
    const te = useTranslations('journalEnums');
    const fanfare = useDownloadFanfare();
    const entryId = params.id as string;

    const detailKey = CACHE_KEYS.journal.detail(entryId);
    const { data: entry, error, isLoading, mutate } = useTenantSWR<LogEntryDetail>(detailKey);

    const [activeTab, setActiveTab] = useState<Tab>('details');
    const [editing, setEditing] = useState(false);
    // A correction the assistant prepared for this entry (#3891). The form
    // appears only once the entry is here, and only for who may change it.
    const { start, closing } = useFormStart('diary_entry', permissions.canWrite);
    const toast = useToast();
    const triggerUndoToast = useToastWithUndo();
    const router = useRouter();

    /**
     * Delete the entry — Epic 67 undo pattern. Entries are freely deletable by
     * design (the ДНЕВНИК sources from OperationParcel, not LogEntry), and a
     * soft delete is restorable from the journal Trash, so this is the routine
     * reversible branch: navigate back to the list and let the DELETE fire
     * after the 5s window.
     */
    /**
     * #887 — the delete COMMITS 5s after the click, so these two pieces of
     * state are the page's only way to report what happened. Before them a
     * failed DELETE was entirely unobservable: the operator read "Entry
     * deleted", navigated away, and the request died unseen.
     *
     * `deletePending` is an INTERLOCK, not a spinner flag. Moving navigation
     * into onCommit means the operator now stays on a fully interactive entry
     * for the whole window — a state that did not exist before — so the Delete
     * and Edit buttons below have to be closed for its duration.
     */
    const [deletePending, setDeletePending] = useState(false);
    const [deleteError, setDeleteError] = useState<string | null>(null);

    /**
     * Set in the effect BODY, not only the cleanup: StrictMode mounts,
     * unmounts and remounts in development, so a ref whose only writer is the
     * cleanup reads false on the second mount and would suppress the commit
     * navigation permanently.
     */
    const mountedRef = useRef(true);
    useEffect(() => {
        mountedRef.current = true;
        return () => { mountedRef.current = false; };
    }, []);

    /**
     * Delete the entry — Epic 67 undo pattern, and since 2026-10-24 the undo
     * window is the ONLY recovery there is.
     *
     * This used to read "the delete is SOFT, but restoring it is ADMIN-ONLY, so
     * an EDITOR who deletes by mistake cannot put it back". The owner then
     * removed «Кошче» — "what's deleted is deleted" — so the delete is now
     * physical and NOBODY can put it back, admin included. Every argument below
     * for the undo window and the interlocks got stronger, not weaker.
     *
     * Navigation lives in `onCommit`, not in this body — that is the whole of
     * #887. `useToastWithUndo` deliberately does not re-throw, so a rejected
     * DELETE is observable only through `onError`, and an `onError` on an
     * unmounted page can render nothing.
     */
    const handleDeleteEntry = () => {
        setDeleteError(null);
        setDeletePending(true);
        triggerUndoToast({
            message: t('entryDeleted'),
            undoMessage: t('undo'),
            // apiDelete, not a bare fetch: a bare fetch rejects with the
            // platform TypeError ("Load failed" on WebKit) and leaves no typed
            // code to branch on. The SW returns early on non-GET, so offline
            // this genuinely never reaches the server — the offline copy is
            // the truth, not a guess.
            action: () => apiDelete(apiUrl(`/journal/${entryId}`)),
            onUndo: () => setDeletePending(false),
            onError: (err: unknown) => {
                setDeletePending(false);
                // A 409 is the server's answer, not a doubt about it: part of
                // the harvest has left its lot, and it says what to do instead.
                const refused = err instanceof ApiClientError && err.status === 409;
                const message = isOfflineError(err)
                    ? t('deleteFailedOffline')
                    : refused
                      ? err.message
                      : t('deleteFailedBody');
                setDeleteError(message);
                // If they left during the window the banner renders to nobody.
                // Sonner's portal is mounted at the app shell and survives
                // client-side navigation, so a sticky toast is the only
                // surface that still reaches them.
                if (!mountedRef.current) {
                    toast.error(t('deleteFailedTitle'), { description: message });
                }
            },
            onCommit: () => {
                // Only once the server has confirmed. Skipped if they already
                // navigated: yanking someone back five seconds later is its
                // own defect.
                if (mountedRef.current) router.push(tenantHref('/journal'));
            },
        });
    };

    // БАБХ ДНЕВНИК (PDF) — offered on entries that record a field operation.
    const [showDnevnik, setShowDnevnik] = useState(false);
    const [dnevnikBusy, setDnevnikBusy] = useState(false);
    const [driveBusy, setDriveBusy] = useState(false);
    const [dnevnikFrom, setDnevnikFrom] = useState<DateValue>(() => {
        const n = new Date();
        return new Date(Date.UTC(n.getFullYear(), 0, 1));
    });
    const [dnevnikTo, setDnevnikTo] = useState<DateValue>(() => {
        const n = new Date();
        return new Date(Date.UTC(n.getFullYear(), n.getMonth(), n.getDate()));
    });
    const generateDnevnik = async () => {
        const locationId = entry?.fieldOperation?.locationId;
        if (!locationId) return;
        setDnevnikBusy(true);
        try {
            const res = await fetch(apiUrl(`/locations/${locationId}/farm-record`), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ from: toYMD(dnevnikFrom), to: toYMD(dnevnikTo) }),
            });
            if (!res.ok) throw new Error('generation failed');
            const blob = await res.blob();
            // The shared parser (#1833). The regex here was
            // `/filename="?([^"]+)"?/` — no `=`, so it matched the literal
            // `filename` inside `filename*=` too, and it never read the
            // extended form, so every Cyrillic ДНЕВНИК downloaded under its
            // transliteration.
            const fileName =
                parseContentDispositionFilename(res.headers.get('Content-Disposition')) ??
                `dnevnik-${toYMD(dnevnikFrom)}_${toYMD(dnevnikTo)}.pdf`;
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = fileName;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            URL.revokeObjectURL(url);
            setShowDnevnik(false);
            // The first download of the day plays the fanfare (owner, 2026-12-19).
            fanfare();
        } catch {
            toast.error(t('dnevnikGenerateFail'));
        } finally {
            setDnevnikBusy(false);
        }
    };

    /**
     * Both halves of the server's gate, so the control is ABSENT rather than
     * refusing (#2019): admin — the owner's ruling, matching the credential
     * the export resolves — AND the `integrations.google` flag, which is
     * default-OFF and comes from the tenant layout because there is no
     * client-side flags hook.
     */
    const driveExportEnabled = !!googleIntegrationEnabled && permissions.canAdmin;

    /**
     * Send the same per-block register to Drive instead of downloading it.
     *
     * No blob dance — the bytes never reach the browser. The server renders,
     * uploads and reports where the file landed.
     *
     * The refusal's sentence comes from the SERVER, already translated — the
     * owner's #1677 ruling, so that neither client keeps a code catalogue.
     *
     * That matters most for `REGISTER_EMPTY_FOR_PERIOD`, which is NOT a
     * fault: an untreated block in a period is the ordinary case, and
     * «Няма записи за този период.» is already its `errors.*` entry. A local
     * "the export failed" here would be a wrong statement about what
     * happened, and a local catalogue would be a second copy of sentences the
     * server already sends.
     */
    const exportDnevnikToDrive = async () => {
        const locationId = entry?.fieldOperation?.locationId;
        if (!locationId) return;
        setDriveBusy(true);
        try {
            const res = await fetch(apiUrl(`/locations/${locationId}/farm-record/drive`), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ from: toYMD(dnevnikFrom), to: toYMD(dnevnikTo) }),
            });
            if (!res.ok) {
                // Read leniently: failing to parse the envelope must not
                // become a second, less useful failure.
                const body = (await res.json().catch(() => null)) as { message?: string } | null;
                toast.error(body?.message?.trim() || t('dnevnikDriveFail'));
                return;
            }
            toast.success(t('dnevnikDriveOk'));
            setShowDnevnik(false);
        } catch {
            toast.error(t('dnevnikDriveFail'));
        } finally {
            setDriveBusy(false);
        }
    };

    const breadcrumbs = [
        { label: t('dashboard'), href: tenantHref('/dashboard') },
        { label: t('breadcrumb'), href: tenantHref('/journal') },
        { label: entry?.title ?? t('entryFallback') },
    ];

    if (isLoading && !entry) {
        return (
            <EntityDetailLayout loading title="" breadcrumbs={breadcrumbs}>
                <></>
            </EntityDetailLayout>
        );
    }
    if (error && !entry) {
        return (
            <EntityDetailLayout error={(error as Error).message} title="" breadcrumbs={breadcrumbs}>
                <></>
            </EntityDetailLayout>
        );
    }
    if (!entry) {
        return (
            <EntityDetailLayout empty={{ message: t('notFound') }} title="" breadcrumbs={breadcrumbs}>
                <></>
            </EntityDetailLayout>
        );
    }

    const quantities = entry.quantities ?? [];
    const photos = entry.files ?? [];
    const locations = entry.locations ?? [];
    const equipment = entry.equipment ?? [];
    // A treatment's row belongs to whoever recorded it, and to administrators.
    // `!== false`, so a payload cached before the field existed keeps today's
    // rule instead of taking the control from its own author.
    const mayEdit = permissions.canWrite && entry.mayEdit !== false;
    const said = (field: string) => startText(start?.values, field);
    const saidNotes = said('notes');
    const mayDelete = permissions.canWrite && entry.mayDelete !== false;

    const tabs: ReadonlyArray<{ key: Tab; label: string; count?: number }> = [
        { key: 'details', label: t('tabDetails') },
        { key: 'quantities', label: t('tabQuantities'), count: quantities.length },
        { key: 'photos', label: t('tabPhotos'), count: photos.length },
    ];

    return (
        <EntityDetailLayout
            id="journal-detail-page"
            breadcrumbs={breadcrumbs}
            title={<span id="journal-title-heading">{entry.title}</span>}
            meta={
                <MetaStrip
                    items={[
                        {
                            label: t('metaType'),
                            value:
                                entry.type in LOG_ENTRY_TYPE_LABELS
                                    ? te(`logType.${entry.type}`)
                                    : String(entry.type).replace(/_/g, ' '),
                        },
                        {
                            kind: 'status' as const,
                            label: t('metaStatus'),
                            value:
                                entry.status in STATUS_BADGE
                                    ? te(`status.${entry.status}`)
                                    : entry.status,
                            variant: STATUS_BADGE[entry.status] ?? 'neutral',
                        },
                        // Provenance, not a restriction: an entry minted by a
                        // field operation is still fully editable/deletable —
                        // this just tells the farmer where it came from.
                        ...(entry.operationParcelId
                            ? [{
                                  kind: 'status' as const,
                                  label: t('metaOrigin'),
                                  value: t('originFieldOperation'),
                                  variant: 'info' as const,
                              }]
                            : []),
                    ]}
                />
            }
            actions={
                <div className="flex items-center gap-compact">

                    {entry.fieldOperation && appPermissions.reports.export && (
                        <Button
                            variant="secondary"
                            size="sm"
                            icon={<CalendarIcon className="size-4" />}
                            onClick={() => setShowDnevnik(true)}
                            id="journal-dnevnik-btn"
                        >
                            {t('dnevnikBtn')}
                        </Button>
                    )}
                    {mayDelete && (
                        <Tooltip content={t('deleteEntry')}>
                            <Button
                                variant="destructive-outline"
                                size="icon"
                                onClick={handleDeleteEntry}
                                // Newly reachable: until #887 the page
                                // navigated away on click, so a second tap was
                                // impossible. Now the operator stays for 5s and
                                // could arm a second commit for the same entry
                                // — which the server answers 404, not a no-op.
                                disabled={deletePending}
                                id="delete-journal-btn"
                                aria-label={t('deleteEntry')}
                            >
                                <Trash className="size-4" />
                            </Button>
                        </Tooltip>
                    )}
                    {mayEdit && (
                        <Tooltip content={t('editEntry')}>
                            <Button
                                variant="secondary"
                                size="icon"
                                onClick={() => setEditing(true)}
                                // #887 interlock, and the reason this change is
                                // safe at all. The undo window is now spent ON
                                // this page, so Edit is reachable between the
                                // click and the commit. An edit saved in that
                                // window is silently destroyed 5s later, and
                                // since «Кошче» went there is no restore at
                                // all — not for an EDITOR, not for an admin.
                                // Closed here rather than left for the
                                // operator to discover.
                                disabled={deletePending}
                                id="edit-journal-btn"
                                aria-label={t('editEntry')}
                            >
                                <Pen2 className="size-4" />
                            </Button>
                        </Tooltip>
                    )}
                </div>
            }
            tabs={tabs}
            activeTab={activeTab}
            onTabChange={(k) => setActiveTab(k)}
        >
            {/* #887 — the page's only delete error surface. It sits in the tab
                PANEL, not inside one tab's body, so a failure is visible
                wherever the operator happens to be. */}
            {deleteError && (
                <InlineNotice
                    variant="error"
                    id="journal-delete-error"
                    title={t('deleteFailedTitle')}
                    onDismiss={() => setDeleteError(null)}
                    dismissLabel={t('deleteFailedDismiss')}
                >
                    {deleteError}
                </InlineNotice>
            )}

            {mayEdit && (
                <JournalEntryModal
                    // The form reads `initial` when it opens, so a start gets a form of its own.
                    key={start ? 'filled' : 'own'}
                    open={(editing || start !== null) && !deletePending}
                    setOpen={closing(setEditing)}
                    filled={start !== null}
                    tenantSlug={tenantSlug}
                    grainEnabled={availableModules === undefined || availableModules.includes('GRAIN')}
                    inventoryEnabled={availableModules === undefined || availableModules.includes('INVENTORY')}
                    initial={{
                        id: entry.id,
                        // The version the operator is editing, replayed as
                        // If-Match so a queued edit cannot clobber a change
                        // made while they were offline (#919).
                        version: entry.version,
                        type: entry.type,
                        status: said('status') ?? entry.status,
                        occurredAt: said('occurredOn') ?? entry.occurredAt,
                        title: said('title') ?? entry.title,
                        notes: saidNotes === undefined ? entry.notes : saidAsHtml(saidNotes),
                        quantities: quantities.map((q) => ({
                            measure: q.measure,
                            value: q.value,
                            unitId: q.unitId,
                            label: q.label,
                        })),
                        locationIds: locations
                            .map((l) => l.locationId ?? l.location?.id)
                            .filter((id): id is string => Boolean(id)),
                        // Seeded because updateLogEntry REPLACES these sets —
                        // omitting them would silently clear the entry's
                        // equipment links on every edit.
                        equipmentIds: equipment
                            .map((e) => e.assetId ?? e.asset?.id ?? e.equipmentId ?? e.equipment?.id)
                            .filter((id): id is string => Boolean(id)),
                        costAmount: startNumber(start?.values, 'costAmount') ?? entry.costAmount ?? null,
                        harvestLot: entry.harvestLot,
                        harvestParcelId: entry.harvestParcelId,
                    }}
                    onSaved={() => void mutate()}
                />
            )}

            {activeTab === 'details' && (
                <div className={cn(cardVariants(), 'space-y-default')} id="journal-detail">
                    <div className="grid grid-cols-2 md:grid-cols-3 gap-default">
                        <div>
                            <Eyebrow>{t('occurred')}</Eyebrow>
                            <p className="text-sm">{formatDateTime(entry.occurredAt)}</p>
                        </div>
                        <div>
                            <Eyebrow>{t('locations')}</Eyebrow>
                            <p className="text-sm">
                                {locations.length
                                    ? locations.map((l) => l.location?.name).filter(Boolean).join(', ')
                                    : '—'}
                            </p>
                        </div>
                        <div>
                            <Eyebrow>{t('equipment')}</Eyebrow>
                            <p className="text-sm">
                                {equipment.length
                                    ? equipment.map((e) => e.asset?.name ?? e.equipment?.name).filter(Boolean).join(', ')
                                    : '—'}
                            </p>
                        </div>
                        <div>
                            <Eyebrow>{t('cost')}</Eyebrow>
                            <p className="text-sm tabular-nums">
                                {entry.costAmount != null
                                    ? `${formatDecimal(entry.costAmount)}${entry.costCurrency ? ` ${entry.costCurrency}` : ''}`
                                    : '—'}
                            </p>
                        </div>
                    </div>

                    <RecordStockLines stock={entry.stock} />

                    <div>
                        <Eyebrow>{t('notes')}</Eyebrow>
                        {entry.notes ? (
                            <div
                                className="prose prose-sm prose-invert max-w-none text-sm"
                                // Notes are sanitized server-side on write
                                // (sanitizeRichTextHtml at the usecase boundary);
                                // re-sanitized here client-side as defence-in-depth,
                                // mirroring the policy-detail HTML render.
                                dangerouslySetInnerHTML={{ __html: sanitizeRichTextHtml(entry.notes) }}
                            />
                        ) : (
                            <p className="text-sm text-content-muted">—</p>
                        )}
                    </div>

                    <div className="grid grid-cols-2 gap-default border-t border-border-default/50 pt-4">
                        <div>
                            <Eyebrow>{t('created')}</Eyebrow>
                            <p className="text-sm text-content-muted">{formatDateTime(entry.createdAt)}</p>
                        </div>
                        <div>
                            <Eyebrow>{t('updated')}</Eyebrow>
                            <p className="text-sm text-content-muted">{formatDateTime(entry.updatedAt)}</p>
                        </div>
                    </div>
                </div>
            )}

            {activeTab === 'quantities' && (
                <div className={cn(cardVariants(), 'space-y-default')} id="journal-quantities">
                    <Heading level={3}>{t('quantitiesHeading')}</Heading>
                    {quantities.length === 0 ? (
                        <EmptyState
                            size="sm"
                            variant="no-records"
                            title={t('noQuantitiesTitle')}
                            description={t('quantitiesEmptyDescription')}
                        />
                    ) : (
                        <ul className="divide-y divide-border-subtle">
                            {quantities.map((q) => (
                                <li key={q.id} className="flex items-center justify-between py-2">
                                    <span className="text-sm">
                                        <StatusBadge variant="neutral" size="sm">
                                            {te(`measure.${q.measure}`)}
                                        </StatusBadge>{' '}
                                        {q.label || '—'}
                                    </span>
                                    <span className="font-mono text-sm tabular-nums text-content-emphasis">
                                        {formatDecimal(q.value, 6)} {q.unit?.symbol ?? ''}
                                    </span>
                                </li>
                            ))}
                        </ul>
                    )}
                </div>
            )}

            {activeTab === 'photos' && (
                <div className="space-y-default">
                    <JournalPhotosTab
                        entryId={entryId}
                        photos={photos}
                        apiUrl={apiUrl}
                        canWrite={permissions.canWrite}
                        onChanged={() => void mutate()}
                    />
                </div>
            )}

            {/* БАБХ ДНЕВНИК (PDF) — manual generation for this operation's location. */}
            <Modal
                showModal={showDnevnik}
                setShowModal={(v) => { if (!v) setShowDnevnik(false); }}
                size="sm"
                title={t('dnevnikTitle')}
                description={t('dnevnikDescription')}
                isDirty={false}
            >
                <Modal.Header title={t('dnevnikTitle')} description={t('dnevnikDescription')} />
                <Modal.Body>
                    <div className="flex flex-col gap-default sm:flex-row">
                        <FormField label={t('dnevnikFrom')}>
                            <DatePicker value={dnevnikFrom} onChange={(d) => d && setDnevnikFrom(d)} />
                        </FormField>
                        <FormField label={t('dnevnikTo')}>
                            <DatePicker value={dnevnikTo} onChange={(d) => d && setDnevnikTo(d)} />
                        </FormField>
                    </div>
                </Modal.Body>
                <Modal.Actions>
                    <Button variant="secondary" size="sm" type="button" onClick={() => setShowDnevnik(false)}>{t('dnevnikCancel')}</Button>
                    {driveExportEnabled && (
                        <Button
                            variant="secondary"
                            size="sm"
                            type="button"
                            loading={driveBusy}
                            disabled={driveBusy || dnevnikBusy}
                            data-testid="dnevnik-drive-export"
                            onClick={() => void exportDnevnikToDrive()}
                        >
                            {t('dnevnikDrive')}
                        </Button>
                    )}
                    <Button variant="primary" size="sm" type="button" loading={dnevnikBusy} disabled={dnevnikBusy || driveBusy} onClick={() => void generateDnevnik()}>{t('dnevnikDownload')}</Button>
                </Modal.Actions>
            </Modal>
        </EntityDetailLayout>
    );
}
