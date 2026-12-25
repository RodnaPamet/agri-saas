'use client';

/**
 * «Каталог на събитията» — the owner console for the GLOBAL events catalogue
 * (#3078).
 *
 * The catalogue had a keyed write API since #15 and zero rows in production,
 * because nothing OFFERED it to a person; P9.4's EVENT channel card has
 * reported `dormant` every night as a result. Owner ruling 2026-12-20: events
 * are entered by hand by the owner or the moderation deputy, so the deliverable
 * is this screen, and the copy asks for checked events only.
 *
 * ## Delete goes through the undo window, and there is no trash behind it
 *
 * `deleteAgriEvent` is a real delete, for every farm at once. Epic 67's window
 * is therefore the WHOLE recovery: the row disappears, «Отмени» puts it back,
 * and only after five seconds does the DELETE leave the browser. An event that
 * is already gone (another tab, the deputy) answers 404, which is the outcome
 * the owner asked for — so it is treated as done rather than as a failure that
 * resurrects a row the server no longer has.
 */
import { useTranslations } from 'next-intl';
import * as React from 'react';

import { EntityListPage } from '@/components/layout/EntityListPage';
import { Button } from '@/components/ui/button';
import { FilterProvider, useFilterContext } from '@/components/ui/filter';
import { EmptyState } from '@/components/ui/empty-state';
import { useToastWithUndo } from '@/components/ui/hooks';
import { Pen2, Plus, Trash } from '@/components/ui/icons/nucleo';
import { StatusBadge } from '@/components/ui/status-badge';
import { createColumns } from '@/components/ui/table';
import { TableTitleCell } from '@/components/ui/table-title-cell';
import { ToggleGroup } from '@/components/ui/toggle-group';
import { Tooltip } from '@/components/ui/tooltip';
import { AGRI_EVENT_CATEGORIES, type AgriEventCategory } from '@/app-layer/schemas/agri-event.schemas';
import { ApiClientError, apiDelete } from '@/lib/api-client';
import { useFormStart } from '@/lib/hooks/use-form-start';
import { useStartRecord } from '@/lib/hooks/use-start-record';
import { useTenantSWR } from '@/lib/hooks/use-tenant-swr';
import { useDateFormat } from '@/lib/i18n/use-date-format';
import { useTenantApiUrl } from '@/lib/tenant-context-provider';

import { AgriEventFormModal, CATEGORY_LABEL_KEY, type AgriEventRow } from './AgriEventFormModal';

interface ConsolePayload {
    upcoming: AgriEventRow[];
    past: AgriEventRow[];
}

type Tab = 'upcoming' | 'past';

const ICON_BTN =
    'inline-flex h-7 w-7 items-center justify-center rounded-md text-content-muted transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

/**
 * `EntityListPage` mounts a `FilterToolbar`, which reads a filter context —
 * there are no facets here (the upcoming/past switch rides the toolbar's
 * action slot), so the provider is empty and does not touch the URL.
 */
export function AgriEventsConsoleClient({ tenantSlug }: { tenantSlug: string }) {
    const filterCtx = useFilterContext([], [], { syncUrl: false });
    return (
        <FilterProvider value={filterCtx}>
            <AgriEventsConsoleInner tenantSlug={tenantSlug} />
        </FilterProvider>
    );
}

function AgriEventsConsoleInner({ tenantSlug }: { tenantSlug: string }) {
    const t = useTranslations('agriEventsConsole');
    const tCat = useTranslations('ag.events');
    const { formatDateTime } = useDateFormat();
    const apiUrl = useTenantApiUrl();
    const triggerUndoToast = useToastWithUndo();

    const { data, error, isLoading, mutate } = useTenantSWR<ConsolePayload>('/admin/agri-events');

    const [tab, setTab] = React.useState<Tab>('upcoming');
    const [modalOpen, setModalOpen] = React.useState(false);
    const [editing, setEditing] = React.useState<AgriEventRow | null>(null);
    // Rows the owner has deleted inside the undo window. Held locally rather
    // than written into the SWR cache, so a background revalidation during the
    // window cannot bring a row back before the DELETE has even been sent.
    const [hidden, setHidden] = React.useState<ReadonlySet<string>>(() => new Set());

    const rows = React.useMemo(
        () => (tab === 'upcoming' ? data?.upcoming : data?.past)?.filter((r) => !hidden.has(r.id)) ?? [],
        [data, tab, hidden],
    );

    const openCreate = React.useCallback(() => {
        setEditing(null);
        setModalOpen(true);
    }, []);
    const openEdit = React.useCallback((row: AgriEventRow) => {
        setEditing(row);
        setModalOpen(true);
    }, []);

    // An event the assistant prepared (#3891), new or a correction. The page is
    // the platform staff's alone, so whoever is here may save it.
    const { start, done: forgetStart, closing } = useFormStart('agri_event', true);
    const everyRow = React.useMemo(() => [...(data?.upcoming ?? []), ...(data?.past ?? [])], [data]);
    const startEvent = useStartRecord<AgriEventRow>({
        id: start?.record?.id,
        rows: everyRow,
        url: () => apiUrl('/admin/agri-events'),
        inside: ['upcoming', 'past'],
        onMissing: forgetStart,
    });
    const filled = start !== null && (start.record === undefined || startEvent !== null) ? start : null;

    const handleDelete = React.useCallback(
        (row: AgriEventRow) => {
            const restore = () =>
                setHidden((prev) => {
                    const next = new Set(prev);
                    next.delete(row.id);
                    return next;
                });
            setHidden((prev) => new Set(prev).add(row.id));
            triggerUndoToast({
                message: t('deletedToast', { title: row.title }),
                undoMessage: t('undo'),
                action: async () => {
                    try {
                        await apiDelete(apiUrl(`/admin/agri-events/${encodeURIComponent(row.id)}`));
                    } catch (err) {
                        // Already gone is what was asked for.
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

    const categoryLabel = React.useCallback(
        (c: string) =>
            (AGRI_EVENT_CATEGORIES as readonly string[]).includes(c)
                ? tCat(CATEGORY_LABEL_KEY[c as AgriEventCategory])
                : c,
        [tCat],
    );

    const when = React.useCallback(
        (r: AgriEventRow) =>
            r.endsAt ? `${formatDateTime(r.startsAt)} – ${formatDateTime(r.endsAt)}` : formatDateTime(r.startsAt),
        [formatDateTime],
    );

    const columns = React.useMemo(
        () =>
            createColumns<AgriEventRow>([
                {
                    id: 'title',
                    header: t('colTitle'),
                    accessorFn: (r) => r.title,
                    cell: ({ row }) => (
                        <TableTitleCell id={`agri-event-${row.original.id}`}>{row.original.title}</TableTitleCell>
                    ),
                    meta: { mobileCard: { slot: 'title' } },
                },
                {
                    id: 'category',
                    header: t('colCategory'),
                    accessorFn: (r) => r.category,
                    cell: ({ row }) => (
                        <StatusBadge variant="info">{categoryLabel(row.original.category)}</StatusBadge>
                    ),
                    meta: { mobileCard: { slot: 'status' } },
                },
                {
                    id: 'when',
                    header: t('colWhen'),
                    accessorFn: (r) => r.startsAt,
                    cell: ({ row }) => (
                        <span className="text-content-muted tabular-nums">{when(row.original)}</span>
                    ),
                    meta: { mobileCard: { slot: 'meta', label: t('colWhen') } },
                },
                {
                    id: 'place',
                    header: t('colPlace'),
                    accessorFn: (r) => r.place ?? '',
                    cell: ({ row }) => (
                        <span className="text-content-muted">{row.original.place ?? '—'}</span>
                    ),
                    meta: { mobileCard: { slot: 'meta', label: t('colPlace'), hideWhenEmpty: true } },
                },
                {
                    id: 'actions',
                    header: '',
                    enableHiding: false,
                    cell: ({ row }) => (
                        <div className="flex items-center justify-end gap-tight">
                            <Tooltip content={t('edit')}>
                                <button
                                    type="button"
                                    aria-label={t('edit')}
                                    className={`${ICON_BTN} hover:bg-bg-muted hover:text-content-emphasis`}
                                    id={`agri-event-edit-${row.original.id}`}
                                    onClick={(e) => {
                                        e.stopPropagation();
                                        openEdit(row.original);
                                    }}
                                >
                                    <Pen2 className="h-3.5 w-3.5" aria-hidden />
                                </button>
                            </Tooltip>
                            <Tooltip content={t('delete')}>
                                <button
                                    type="button"
                                    aria-label={t('delete')}
                                    className={`${ICON_BTN} hover:bg-bg-error hover:text-content-error`}
                                    id={`agri-event-delete-${row.original.id}`}
                                    onClick={(e) => {
                                        e.stopPropagation();
                                        handleDelete(row.original);
                                    }}
                                >
                                    <Trash className="h-3.5 w-3.5" aria-hidden />
                                </button>
                            </Tooltip>
                        </div>
                    ),
                    meta: { mobileCard: { slot: 'actions' } },
                },
            ]),
        [categoryLabel, handleDelete, openEdit, t, when],
    );

    const loadError = error && !data ? t('loadFailed') : undefined;

    return (
        <EntityListPage<AgriEventRow>
            className="animate-fadeIn gap-section"
            header={{
                breadcrumbs: [
                    { label: t('breadcrumbAdmin'), href: `/t/${tenantSlug}/admin` },
                    { label: t('breadcrumbCurrent') },
                ],
                title: t('title'),
                description: t('description'),
                actions: (
                    <Button variant="primary" icon={<Plus />} id="new-agri-event-btn" onClick={openCreate}>
                        {t('newEvent')}
                    </Button>
                ),
            }}
            filters={{
                defs: [],
                toolbarActions: (
                    <ToggleGroup
                        ariaLabel={t('tabsLabel')}
                        options={[
                            { value: 'upcoming', label: t('tabUpcoming'), id: 'agri-events-tab-upcoming' },
                            { value: 'past', label: t('tabPast'), id: 'agri-events-tab-past' },
                        ]}
                        selected={tab}
                        selectAction={(v) => setTab(v as Tab)}
                    />
                ),
            }}
            table={{
                data: rows,
                columns,
                loading: isLoading && !data,
                error: loadError,
                getRowId: (r) => r.id,
                selectionEnabled: false,
                mobileFallback: 'card',
                onRowClick: (row) => openEdit(row.original),
                emptyState:
                    tab === 'upcoming' ? (
                        <EmptyState
                            size="sm"
                            variant="no-records"
                            title={t('emptyUpcomingTitle')}
                            description={t('emptyUpcomingDescription')}
                            primaryAction={{ label: t('create'), onClick: openCreate }}
                        />
                    ) : (
                        <EmptyState
                            size="sm"
                            variant="no-records"
                            title={t('emptyPastTitle')}
                            description={t('emptyPastDescription')}
                        />
                    ),
                resourceName: (plural) => (plural ? t('events') : t('event')),
            }}
        >
            {modalOpen || filled ? (
                <AgriEventFormModal
                    key={filled ? `filled-${startEvent?.id ?? 'new'}` : (editing?.id ?? 'new')}
                    open
                    setOpen={closing(setModalOpen)}
                    event={filled ? startEvent : editing}
                    starting={filled?.values}
                    onSaved={() => {
                        void mutate();
                    }}
                />
            ) : null}
        </EntityListPage>
    );
}
