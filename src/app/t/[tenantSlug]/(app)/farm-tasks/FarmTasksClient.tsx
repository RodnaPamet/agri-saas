'use client';

/**
 * Farm Tasks — the field-work management queue (the sole task UI).
 *
 * Lists GET /farm-tasks?scope=all (every FARM_TASK + FIELD_OPERATION in the
 * tenant, soonest-due first) so OWNER/ADMIN/EDITOR can see and manage work
 * they assigned to others; operators complete their own list on /my-work.
 * Rows open the shared task detail at /farm-tasks/[taskId]; the header create
 * modal POSTs /farm-tasks.
 *
 * Capabilities surfaced here (all reuse the shared task backend, no fork):
 *   - Filter / search (status · assignee · due) + KPI strip — client-side over
 *     the bounded queue, mirroring the Journal list page.
 *   - Inline "Mark done" (POST /tasks/[id]/status → RESOLVED) for the assignee
 *     AND managers (canWrite), closing the gap where non-operators had no
 *     completion path outside the operator-locked /my-work.
 *   - Bulk assign / status / due / delete via /tasks/bulk/*.
 *
 * A farm task is a thin discriminator over the IC Task module: its
 * LiteFarm-catalog type + category ride in `Task.metadataJson`, and it links
 * to Locations / Equipment via TaskLink.
 */

import { useMemo, useState, useEffect, useCallback } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { isDueIn, TASK_DUE, type TaskDue } from '@/lib/tasks/due-window';
import { useToast } from '@/components/ui/hooks';
import { useTenantSWR } from '@/lib/hooks/use-tenant-swr';
import { useThresholdLoadMore, PullToRefresh } from '@/components/ui/hooks';
import { ScrollToTop } from '@/components/ui/scroll-to-top';
import { TableLoadMoreFooter } from '@/components/ui/table-load-more-footer';
import { useTenantApiUrl, useTenantContext } from '@/lib/tenant-context-provider';
import { ApiClientError, apiPost, isOfflineError } from '@/lib/api-client';
import { useOfflineSync } from '@/lib/offline/use-offline-sync';
import { OfflineSyncBar } from '@/components/offline/OfflineSyncBar';
import { Button } from '@/components/ui/button';
import { Plus, CircleCheck } from '@/components/ui/icons/nucleo';
import { Fab } from '@/components/ui/fab';
import { createColumns, useBulkDelete, useTableNoun } from '@/components/ui/table';
import { TableTitleCell } from '@/components/ui/table-title-cell';
import { EntityListPage } from '@/components/layout/EntityListPage';
import { EmptyState } from '@/components/ui/empty-state';
import { Modal } from '@/components/ui/modal';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { TaskLibraryModal, type ChosenTask } from '@/components/tasks/TaskLibraryModal';
import { Combobox, type ComboboxOption } from '@/components/ui/combobox';
import { UserCombobox } from '@/components/ui/user-combobox';
import { DatePicker } from '@/components/ui/date-picker';
import { parseYMD, toYMD, startOfUtcDay, ymdToInstant } from '@/components/ui/date-picker/date-utils';
import { StatusBadge, type StatusBadgeVariant } from '@/components/ui/status-badge';
import { useDateFormat } from '@/lib/i18n/use-date-format';
import { isSwitchedOff } from '@/lib/permissions';
import { TERMINAL_WORK_ITEM_STATUSES } from '@/app-layer/domain/work-item-status';
import { FilterProvider, useFilterContext, useFilters } from '@/components/ui/filter';
import { KpiFilterCard } from '@/components/ui/kpi-filter-card';
import { useKpiFilter, type KpiFilterDef } from '@/components/ui/kpi-filter';
import { FARM_TASK_FILTER_KEYS, buildFarmTaskFilters } from './filter-defs';
import { useHydratedNow } from '@/lib/hooks/use-hydrated-now';
import { useDailyStart, useFillOnce } from '@/lib/hooks/use-form-start';
import type { PageFormRecord } from '@/lib/assistant/page-forms';
import { FilledByAssistant } from '@/components/ai/filled-by-assistant';
import {
    FARM_TASK_TYPES,
    FARM_TASK_CATEGORIES,
    getFarmTaskType,
} from '@/lib/agriculture/farm-task-types';

interface FarmTaskRow {
    id: string;
    title: string;
    type: string;
    status: string;
    dueAt: string | null;
    createdAt: string;
    priority?: string | null;
    assignee: { id: string; name: string | null; email: string } | null;
    metadataJson?: { farmTaskType?: string; farmTaskCategory?: string } | null;
}

interface EquipmentRow { id: string; name: string; category: string; make: string | null; model: string | null; }
interface LocationRow { id: string; name: string; }


const STATUS_BADGE: Record<string, StatusBadgeVariant> = {
    OPEN: 'neutral',
    TRIAGED: 'info',
    IN_PROGRESS: 'info',
    BLOCKED: 'error',
    PENDING_REVIEW: 'warning',
    RESOLVED: 'success',
    CLOSED: 'neutral',
    CANCELED: 'neutral',
};
// Statuses a task can legally reach RESOLVED from (BLOCKED must be unblocked
// first). "Mark done" is only offered from these — see WORK_ITEM_TRANSITIONS.
const DONE_FROM_STATUSES = ['OPEN', 'TRIAGED', 'IN_PROGRESS', 'PENDING_REVIEW'];
// Non-terminal targets for the bulk status action (terminal statuses need a
// per-task resolution note, so they aren't offered in bulk).
const BULK_STATUS_VALUES = ['OPEN', 'TRIAGED', 'IN_PROGRESS', 'BLOCKED'];

const TYPE_BY_VALUE = new Map(FARM_TASK_TYPES.map((t) => [t.key, t]));
// Keys in catalogue order; the visible names are `taskEnums.farmTaskType.*`.
const TYPE_KEYS = FARM_TASK_CATEGORIES.flatMap((cat) =>
    FARM_TASK_TYPES.filter((t) => t.category === cat).map((t) => t.key),
);

function resolveTaskTypeName(
    row: FarmTaskRow,
    typeLabel: (type: string) => string,
    farmTypeLabel: (key: string) => string,
): string {
    const key = row.metadataJson?.farmTaskType;
    if (key) {
        const def = getFarmTaskType(key);
        if (def) return farmTypeLabel(def.key);
    }
    return typeLabel(row.type);
}

export function FarmTasksClient({ tenantSlug, currentUserId }: { tenantSlug: string; currentUserId: string | null }) {
    const filterCtx = useFilterContext([], FARM_TASK_FILTER_KEYS);
    return (
        <FilterProvider value={filterCtx}>
            <FarmTasksInner tenantSlug={tenantSlug} currentUserId={currentUserId} />
        </FilterProvider>
    );
}

type FarmKpiId = 'total' | 'open' | 'overdue' | 'dueWeek';

function FarmTasksInner({ tenantSlug, currentUserId }: { tenantSlug: string; currentUserId: string | null }) {
    const { formatDate } = useDateFormat();
    const buildUrl = useTenantApiUrl();
    const tenantHref = (path: string) => `/t/${tenantSlug}${path}`;
    const router = useRouter();
    const { permissions, role, appPermissions } = useTenantContext();
    // What the server will accept: writing at all, AND the role screen's own
    // switch for that verb. An offered control that answers 403 is worse than
    // an absent one.
    const canWrite = !!permissions.canWrite;
    const canCreate = canWrite && !isSwitchedOff(role, appPermissions, 'tasks.create');
    const canEditTasks = canWrite && !isSwitchedOff(role, appPermissions, 'tasks.edit');
    const canAssign = canWrite && !isSwitchedOff(role, appPermissions, 'tasks.assign');
    const { online, pending, readable, queueGrowing, foreign, durability, submit: enqueueSubmit, flush } = useOfflineSync();
    const t = useTranslations('farmTasks');
    const noun = useTableNoun('tasks');
    const toast = useToast();
    const te = useTranslations('taskEnums');
    const statusLabel = (s: string) => (te.has(`status.${s}`) ? te(`status.${s}`) : s);
    const typeLabel = (ty: string) => (te.has(`type.${ty}`) ? te(`type.${ty}`) : ty.replace(/_/g, ' '));
    const farmTypeLabel = (key: string) => te(`farmTaskType.${key}`);
    const typeOptions: ComboboxOption[] = TYPE_KEYS.map((key) => ({ value: key, label: farmTypeLabel(key) }));
    const categoryLabel = (c: string) => (te.has(`category.${c}`) ? te(`category.${c}`) : c);

    // Manager view — the whole tenant's field work, so the assignee filter is
    // meaningful and it fully replaces the retired compliance task list.
    const { data: tasks, mutate, isLoading } = useTenantSWR<FarmTaskRow[]>('/farm-tasks?scope=all');
    const rows = useMemo(() => tasks ?? [], [tasks]);

    const { state, search, hasActive, clearAll } = useFilters();

    // Hydration-safe "now" for overdue / due-soon logic (avoids SSR mismatch).
    //
    // #1471 — this was `useState<Date | null>(null)` plus a mount effect, an
    // inline reimplementation of `useHydratedNow()`. Same contract, same
    // reason (a timestamp read during render differs between server and
    // client and trips a hydration mismatch), so using the hook removes a
    // `set-state-in-effect` finding rather than suppressing one. Nine other
    // files already read it this way.
    const now = useHydratedNow();

    // Client-side filtering over the bounded queue (mirrors the Journal page —
    // the endpoint returns a flat merged array, not a filtered query).
    const filtered = useMemo(() => {
        const q = search.trim().toLowerCase();
        return rows.filter((row) => {
            const statuses = state.status ?? [];
            if (statuses.length && !statuses.includes(row.status)) return false;
            const assignees = state.assigneeUserId ?? [];
            if (assignees.length && !(row.assignee?.id && assignees.includes(row.assignee.id))) return false;
            const due = state.due ?? [];
            if (due.length) {
                const dueDate = row.dueAt ? new Date(row.dueAt) : null;
                if (!now || !dueDate) return false;
                const finished = (TERMINAL_WORK_ITEM_STATUSES as readonly string[]).includes(row.status);
                const isIn = (window: TaskDue) =>
                    due.includes(window) && isDueIn(window, dueDate, now) && !(window === 'overdue' && finished);
                if (!TASK_DUE.some(isIn)) return false;
            }
            if (q) {
                const hay = `${row.title} ${resolveTaskTypeName(row, typeLabel, farmTypeLabel)} ${row.assignee?.name ?? ''} ${row.assignee?.email ?? ''}`.toLowerCase();
                if (!hay.includes(q)) return false;
            }
            return true;
        });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [rows, state, search, now]);

    // ── KPI strip (counts over the loaded queue, not a refilter) ──
    // guardrail-ignore: KPI count, not a client-side refilter.
    const totalTasks = rows.length;
    // guardrail-ignore: KPI count.
    const openTasks = rows.filter((r) => r.status === 'OPEN').length;
    // guardrail-ignore: KPI count.
    const overdueTasks = rows.filter((r) => !!(now && r.dueAt && new Date(r.dueAt) < now && !(TERMINAL_WORK_ITEM_STATUSES as readonly string[]).includes(r.status))).length;
    // guardrail-ignore: KPI count.
    const dueWeekTasks = rows.filter((r) => {
        if (!now || !r.dueAt) return false;
        const d = new Date(r.dueAt);
        return d >= now && d <= new Date(now.getTime() + 7 * 86_400_000);
    }).length;
    const farmKpiDefs: ReadonlyArray<KpiFilterDef<FarmKpiId>> = useMemo(
        () => [
            { id: 'total', apply: (ctx) => ctx.clearAll(), isActive: (s) => Object.keys(s).length === 0 },
            { id: 'open', apply: (ctx) => ctx.set('status', 'OPEN'), isActive: (s) => (s.status ?? []).includes('OPEN'), clear: (ctx) => ctx.removeAll('status') },
            { id: 'overdue', apply: (ctx) => ctx.set('due', 'overdue'), isActive: (s) => (s.due ?? []).includes('overdue'), clear: (ctx) => ctx.removeAll('due') },
            { id: 'dueWeek', apply: (ctx) => ctx.set('due', 'next7d'), isActive: (s) => (s.due ?? []).includes('next7d'), clear: (ctx) => ctx.removeAll('due') },
        ],
        [],
    );
    const { activeKpiId, toggle: toggleKpi } = useKpiFilter(farmKpiDefs);

    const liveFilters = useMemo(() => buildFarmTaskFilters(te, rows), [te, rows]);

    // ── Create-modal state ──
    const [isCreateOpen, setIsCreateOpen] = useState(false);
    const [title, setTitle] = useState('');
    const [farmTaskType, setFarmTaskType] = useState('');
    const [description, setDescription] = useState('');
    // The library opens first on «Задача» (#3656).
    const [libraryOpen, setLibraryOpen] = useState(false);
    const [dueAt, setDueAt] = useState<Date | null>(null);
    const [assigneeUserId, setAssigneeUserId] = useState<string | null>(null);
    const [locationIds, setLocationIds] = useState<string[]>([]);
    const [equipmentIds, setEquipmentIds] = useState<string[]>([]);
    // Only the assistant sets these: this form chooses whole blocks.
    const [parcels, setParcels] = useState<readonly PageFormRecord[]>([]);
    const [filled, setFilled] = useState(false);
    const [submitting, setSubmitting] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const { data: locations } = useTenantSWR<LocationRow[]>('/locations');
    const { data: equipment } = useTenantSWR<EquipmentRow[]>(isCreateOpen ? '/equipment' : null);

    // The FAB jumps to a field's parcel map (where a spray / field operation
    // begins). Relabelled honestly to what it does — it does not create a task.
    const goToFieldMap = () => {
        const first = locations?.[0];
        router.push(first ? tenantHref(`/locations/${first.id}?tab=map`) : tenantHref('/locations'));
    };

    const locationOptions: ComboboxOption[] = useMemo(
        () => (locations ?? []).map((l) => ({ value: l.id, label: l.name })),
        [locations],
    );
    const equipmentOptions: ComboboxOption[] = useMemo(
        () => (equipment ?? []).map((e) => ({
            value: e.id,
            label: [e.name, [e.make, e.model].filter(Boolean).join(' ')].filter(Boolean).join(' · '),
        })),
        [equipment],
    );

    const resetForm = () => {
        setTitle(''); setFarmTaskType(''); setDescription(''); setDueAt(null);
        setAssigneeUserId(null); setLocationIds([]); setEquipmentIds([]); setError(null);
        setParcels([]); setFilled(false);
    };
    // A task the assistant prepared (#3903).
    const { start, done } = useDailyStart('task', canCreate);
    useFillOnce(
        start,
        true,
        (said) => {
            resetForm();
            setTitle(said.title ?? '');
            setFarmTaskType(said.farmTaskType ?? '');
            setDescription(said.description ?? '');
            setDueAt(parseYMD(said.dueOn));
            if (canAssign) setAssigneeUserId(said.assignee?.id ?? null);
            setParcels(said.chosenParcels ?? []);
            setFilled(true);
            setIsCreateOpen(true);
        },
        done,
    );
    const openCreate = () => { setLibraryOpen(true); };
    // A library task fills the form; «Празна задача» (null) leaves it empty.
    const chooseFromLibrary = (task: ChosenTask | null) => {
        resetForm();
        if (task) {
            setTitle(task.title);
            setFarmTaskType(task.farmTaskType);
            setDescription(task.description ?? '');
        }
        setIsCreateOpen(true);
    };
    const canSubmit = title.trim().length > 0 && farmTaskType.length > 0 && !submitting;

    const submit = async () => {
        setSubmitting(true);
        setError(null);
        try {
            // Through the OUTBOX, as journal creation already was. Online it
            // POSTs immediately; offline it queues and the worker replays on
            // reconnect, carrying its outbox id as the Idempotency-Key so the
            // server returns the original task instead of minting a second.
            //
            // This was only safe once the route READ that header — it was
            // being sent and ignored, so queueing first would have duplicated
            // every replayed task in a БАБХ work record.
            const result = await enqueueSubmit({
                url: buildUrl('/farm-tasks'),
                method: 'POST',
                body: {
                    title: title.trim(),
                    farmTaskType,
                    description: description.trim() || null,
                    dueAt: dueAt ? dueAt.toISOString() : null,
                    assigneeUserId: assigneeUserId || null,
                    locationIds,
                    ...(parcels.length > 0 ? { parcelIds: parcels.map((parcel) => parcel.id) } : {}),
                    equipmentIds,
                },
                label: title.trim() || t('create'),
            });
            setIsCreateOpen(false);
            resetForm();
            // Offline there is nothing new to fetch — the row arrives on the
            // refetch after the replay. Revalidating here would only fail.
            if (result === 'sent') await mutate();
        } catch (err) {
            // Task creation does NOT queue: the outbox sends an
            // Idempotency-Key but the /farm-tasks POST route does not read one,
            // so a replay would mint a duplicate. Task.clientMutationId and its
            // unique index already exist (work.prisma) — the wiring is missing,
            // not the schema. Until that lands, say plainly that nothing was
            // saved, and say why it differs from the journal entry the operator
            // just watched queue successfully. Reported 2026-09-11.
            setError(
                isOfflineError(err)
                    ? t('createOffline')
                    : err instanceof Error ? err.message : 'Failed to create task',
            );
        } finally {
            setSubmitting(false);
        }
    };

    // ── Inline "Mark done" — assignee self-serve OR manager (canWrite). One
    // click completes with a default resolution (the detail page prompts for a
    // richer note). The server enforces the real authorization + transition. ──
    const [markingId, setMarkingId] = useState<string | null>(null);
    const markDone = useCallback(async (id: string) => {
        setMarkingId(id);
        try {
            await mutate((cur) => (cur ? cur.map((r) => (r.id === id ? { ...r, status: 'RESOLVED' } : r)) : cur), { revalidate: false });
            await apiPost(buildUrl(`/tasks/${id}/status`), { status: 'RESOLVED', resolution: t('quickDoneResolution') });
        } catch {
            /* revalidation below reverts the optimistic patch */
        } finally {
            setMarkingId(null);
            await mutate();
        }
    }, [mutate, buildUrl, t]);

    // ── Bulk selection + actions ──
    const [selected, setSelected] = useState<Set<string>>(new Set());
    const selectedRows = useMemo(() => Object.fromEntries([...selected].map((id) => [id, true])), [selected]);
    const [bulkAction, setBulkAction] = useState('');
    const [bulkValue, setBulkValue] = useState('');
    const [bulkBusy, setBulkBusy] = useState(false);
    const bulkActionOptions: ComboboxOption[] = [
        ...(canAssign ? [{ value: 'assign', label: te('ui.assign') }] : []),
        ...(canEditTasks
            ? [
                  { value: 'status', label: te('ui.changeStatus') },
                  { value: 'due', label: te('ui.setDueDate') },
              ]
            : []),
    ];
    const bulkStatusOptions: ComboboxOption[] = BULK_STATUS_VALUES.map((v) => ({ value: v, label: statusLabel(v) }));

    const bulkDelete = useBulkDelete<FarmTaskRow>({
        entitySingular: noun(false),
        entityPlural: noun(true),
        onDelete: async (ids) => {
            await apiPost(buildUrl('/tasks/bulk/delete'), { taskIds: ids });
            setSelected(new Set());
            await mutate();
        },
    });

    const handleBulkSubmit = async () => {
        if (!bulkAction || selected.size === 0) return;
        const ids = [...selected];
        setBulkBusy(true);
        try {
            if (bulkAction === 'assign') {
                await apiPost(buildUrl('/tasks/bulk/assign'), { taskIds: ids, assigneeUserId: bulkValue || null });
            } else if (bulkAction === 'status') {
                await apiPost(buildUrl('/tasks/bulk/status'), { taskIds: ids, status: bulkValue });
            } else if (bulkAction === 'due') {
                await apiPost(buildUrl('/tasks/bulk/due'), { taskIds: ids, dueAt: ymdToInstant(bulkValue) });
            }
            setSelected(new Set());
            setBulkAction(''); setBulkValue('');
        } catch (err) {
            // The call is all-or-nothing, so the selection stays: the farmer
            // unticks what was refused and tries again. The server's sentence
            // is already in their language; a platform error is not.
            toast.error(err instanceof ApiClientError ? err.message : t('bulkFailed'));
        } finally {
            setBulkBusy(false);
            await mutate();
        }
    };

    const columns = useMemo(
        () =>
            createColumns<FarmTaskRow>([
                {
                    accessorKey: 'title',
                    header: t('colTitle'),
                    // Title is a <Link> (TableTitleCell) so a single click on it
                    // navigates to the detail even while row-selection owns the
                    // row's single click — canonical list-page behaviour.
                    cell: ({ row }) => (
                        <TableTitleCell
                            href={tenantHref(`/farm-tasks/${row.original.id}`)}
                            id={`farm-task-link-${row.original.id}`}
                        >
                            {row.original.title}
                        </TableTitleCell>
                    ),
                    meta: { mobileCard: { slot: 'title' } },
                },
                {
                    id: 'taskType',
                    header: t('colTaskType'),
                    accessorFn: (r) => resolveTaskTypeName(r, typeLabel, farmTypeLabel),
                    cell: ({ getValue }) => (<span className="text-content-muted">{getValue() as string}</span>),
                    meta: { mobileCard: { slot: 'subtitle' } },
                },
                {
                    id: 'dueAt',
                    header: t('colDue'),
                    accessorFn: (row) => row.dueAt,
                    cell: ({ row }) => row.original.dueAt
                        ? (<span className="text-xs text-content-muted">{formatDate(row.original.dueAt)}</span>)
                        : (<span className="text-content-subtle">—</span>),
                    meta: { disableTruncate: true, mobileCard: { slot: 'meta', label: t('colDue') } },
                },
                {
                    accessorKey: 'status',
                    header: t('colStatus'),
                    cell: ({ row }) => (
                        <StatusBadge variant={STATUS_BADGE[row.original.status] ?? 'neutral'} size="sm">
                            {statusLabel(row.original.status)}
                        </StatusBadge>
                    ),
                    meta: { mobileCard: { slot: 'status' } },
                },
                {
                    id: 'assignee',
                    header: t('colAssignee'),
                    accessorFn: (row) => row.assignee?.name ?? row.assignee?.email ?? '—',
                    cell: ({ getValue }) => (<span className="text-xs text-content-muted">{getValue() as string}</span>),
                },
                {
                    id: 'actions',
                    header: '',
                    cell: ({ row }) => {
                        const r = row.original;
                        const eligible = (canEditTasks || (!!currentUserId && r.assignee?.id === currentUserId)) && DONE_FROM_STATUSES.includes(r.status);
                        if (!eligible) return null;
                        return (
                            <Button
                                variant="secondary"
                                size="sm"
                                icon={<CircleCheck className="size-4" />}
                                loading={markingId === r.id}
                                onClick={(e) => { e.stopPropagation(); void markDone(r.id); }}
                                id={`mark-done-${r.id}`}
                            >
                                {t('detail.markDone')}
                            </Button>
                        );
                    },
                    meta: { mobileCard: { slot: 'meta' } },
                },
            ]),
        // eslint-disable-next-line react-hooks/exhaustive-deps -- read 2026-10-17 for #1730: `dueAt` and `title` appear in this body only as a column id, an `accessorKey` and `row.original.*`; the state variables of those names belong to the create form above and never enter the memo. No state value is omitted (#2033 is the sibling where one was)
        [t, te, canEditTasks, currentUserId, markingId, markDone],
    );

    // Roadmap-6 P3 — window the queue to a bounded first slice with a
    // "Load more" footer. Applied to the FILTERED rows.
    const { visibleRows, totalCount, hasMore, loadMore } = useThresholdLoadMore(filtered);

    return (
        <EntityListPage<FarmTaskRow>
            className="gap-section"
            header={{
                breadcrumbs: [
                    { label: t('dashboard'), href: tenantHref('/dashboard') },
                    { label: t('breadcrumb') },
                ],
                title: t('title'),
                explains: t('description'),
                actions: canCreate ? (
                    <Button
                        variant="primary"
                        icon={<Plus className="-ml-0.5 -mr-2.5" />}
                        onClick={openCreate}
                        id="new-farm-task-btn"
                    >
                        {t('addTask')}
                    </Button>
                ) : undefined,
            }}
            kpis={
                <div className="grid grid-cols-2 md:grid-cols-4 gap-default">
                    <KpiFilterCard label={t('kpiTotal')} value={totalTasks} onClick={() => toggleKpi('total')} selected={activeKpiId === 'total'} />
                    <KpiFilterCard label={t('kpiOpen')} value={openTasks} tone="attention" onClick={() => toggleKpi('open')} selected={activeKpiId === 'open'} />
                    <KpiFilterCard label={t('kpiOverdue')} value={overdueTasks} tone={overdueTasks > 0 ? 'critical' : 'default'} onClick={() => toggleKpi('overdue')} selected={activeKpiId === 'overdue'} />
                    <KpiFilterCard label={t('kpiDueWeek')} value={dueWeekTasks} tone="attention" onClick={() => toggleKpi('dueWeek')} selected={activeKpiId === 'dueWeek'} />
                </div>
            }
            filters={{
                defs: liveFilters,
                searchId: 'farm-tasks-search',
                searchPlaceholder: t('searchPlaceholder'),
            }}
            tableFooter={
                <TableLoadMoreFooter
                    hasMore={hasMore}
                    visibleCount={visibleRows.length}
                    totalCount={totalCount}
                    onLoadMore={loadMore}
                    resourceName={noun(true)}
                    testId="farm-tasks-load-more"
                />
            }
            table={{
                data: visibleRows,
                columns,
                loading: isLoading && !tasks,
                getRowId: (t) => t.id,
                mobileFallback: 'card',
                onRowClick: (row) => router.push(tenantHref(`/farm-tasks/${row.original.id}`)),
                onRowPrefetch: (row) => router.prefetch(tenantHref(`/farm-tasks/${row.original.id}`)),
                ...(canEditTasks || canAssign
                    ? {
                          selectedRows,
                          onRowSelectionChange: (rowsSel) => setSelected(new Set(rowsSel.map((r) => r.original.id))),
                          selectionControls: () => (
                              <div className="flex items-center gap-compact flex-wrap">
                                  <Combobox
                                      hideSearch
                                      id="bulk-action-select"
                                      selected={bulkActionOptions.find((o) => o.value === bulkAction) ?? null}
                                      setSelected={(opt) => { setBulkAction(opt?.value ?? ''); setBulkValue(''); }}
                                      options={bulkActionOptions}
                                      placeholder={t('bulkChooseAction')}
                                      matchTriggerWidth
                                      buttonProps={{ className: 'text-sm' }}
                                  />
                                  {bulkAction === 'assign' && (
                                      <UserCombobox
                                          tenantSlug={tenantSlug}
                                          selectedId={bulkValue || null}
                                          onChange={(id) => { setBulkValue(id ?? ''); }}
                                          forceDropdown
                                          matchTriggerWidth
                                          placeholder={t('unassigned')}
                                          className="w-full sm:w-44"
                                          id="bulk-value-input"
                                      />
                                  )}
                                  {bulkAction === 'status' && (
                                      <Combobox
                                          hideSearch
                                          id="bulk-value-input"
                                          selected={bulkStatusOptions.find((o) => o.value === bulkValue) ?? null}
                                          setSelected={(opt) => setBulkValue(opt?.value ?? '')}
                                          options={bulkStatusOptions}
                                          placeholder={t('bulkSelectStatus')}
                                          matchTriggerWidth
                                          buttonProps={{ className: 'text-sm' }}
                                      />
                                  )}
                                  {bulkAction === 'due' && (
                                      <DatePicker
                                          id="bulk-value-input"
                                          className="w-full sm:w-40 text-sm"
                                          placeholder={t('datePlaceholder')}
                                          clearable
                                          align="start"
                                          value={parseYMD(bulkValue)}
                                          onChange={(next) => setBulkValue(toYMD(next) ?? '')}
                                          disabledDays={{ before: startOfUtcDay(new Date()) }}
                                          aria-label={t('bulkDueAria')}
                                      />
                                  )}
                                  <Button
                                      variant="primary"
                                      size="sm"
                                      id="bulk-apply-btn"
                                      disabled={!bulkAction || (bulkAction === 'status' && !bulkValue) || bulkBusy}
                                      loading={bulkBusy}
                                      onClick={() => void handleBulkSubmit()}
                                  >
                                      {te('ui.apply')}
                                  </Button>
                                  {canEditTasks && (
                                      <Button
                                          variant="destructive"
                                          size="sm"
                                          id="bulk-delete-btn"
                                          disabled={selected.size === 0}
                                          onClick={() => bulkDelete.triggerByIds([...selected])}
                                      >
                                          {t('bulkDelete')}
                                      </Button>
                                  )}
                              </div>
                          ),
                      }
                    : {}),
                emptyState: hasActive ? (
                    <EmptyState
                        size="sm"
                        variant="no-results"
                        title={t('filteredEmptyTitle')}
                        description={t('filteredEmptyDescription')}
                        secondaryAction={{ label: t('clearFilters'), onClick: () => clearAll() }}
                    />
                ) : (
                    <EmptyState
                        size="sm"
                        variant="no-records"
                        title={t('emptyTitle')}
                        description={t('emptyDescription')}
                        primaryAction={canCreate ? { label: t('emptyAction'), onClick: openCreate } : undefined}
                    />
                ),
                resourceName: noun,
                'data-testid': 'farm-tasks-table',
                className: 'hover:bg-bg-muted',
            }}
        >
            {/* A task created with no signal is now QUEUED, not lost — but the
                list cannot show it until the replay lands, so without this strip
                the modal would simply close and the operator would see nothing.
                A silent success is the failure mode this whole surface has been
                fixing all along. Mirrors JournalClient. */}
            {(!online || pending > 0) && (
                <OfflineSyncBar
                    readable={readable}
                    online={online}
                    pending={pending}
                    queueGrowing={queueGrowing} foreign={foreign}
                    storagePersisted={durability?.persisted ?? null}
                    onSyncNow={() => void flush()}
                    className="fixed inset-x-0 bottom-0 z-40 md:left-auto md:right-[calc(1rem+var(--assistant-dock,0px))] md:bottom-4 md:max-w-sm"
                />
            )}
            <PullToRefresh onRefresh={() => mutate()} />
            <ScrollToTop />
            {bulkDelete.dialog}
            <Fab
                onClick={goToFieldMap}
                label={t('openFieldMap')}
                icon={<Plus aria-hidden className="h-6 w-6" />}
            />
            <TaskLibraryModal open={libraryOpen} setOpen={setLibraryOpen} onChoose={chooseFromLibrary} />
            <Modal
                showModal={isCreateOpen}
                setShowModal={setIsCreateOpen}
                size="lg"
                title={t('modalTitle')}
                description={t('modalDescription')}
                preventDefaultClose={submitting}
                isDirty={
                    title.trim().length > 0 || farmTaskType.length > 0 || description.trim().length > 0 || dueAt !== null ||
                    assigneeUserId !== null || locationIds.length > 0 || equipmentIds.length > 0
                }
            >
                <Modal.Header title={t('modalTitle')} description={t('modalDescription')} />
                <Modal.Form
                    id="farm-task-form"
                    onSubmit={(e) => { e.preventDefault(); void submit(); }}
                >
                    <Modal.Body>
                        <FilledByAssistant shown={filled} />
                        {error && (
                            <div role="alert" id="farm-task-error" className="mb-4 rounded-lg border border-border-error bg-bg-error px-3 py-2 text-sm text-content-error">
                                {error}
                            </div>
                        )}
                        <fieldset disabled={submitting} className="m-0 p-0 border-0 space-y-default">
                            <FormField label={t('fieldTitle')} required>
                                <Input id="farm-task-title" value={title} onChange={(e) => setTitle(e.target.value)} placeholder={t('titlePlaceholder')} />
                            </FormField>
                            <FormField label={t('fieldTaskType')} required>
                                <Combobox
                                    id="farm-task-type"
                                    options={typeOptions}
                                    selected={typeOptions.find((o) => o.value === farmTaskType) ?? null}
                                    setSelected={(o) => setFarmTaskType(o?.value ?? '')}
                                    optionDescription={(o) => { const def = TYPE_BY_VALUE.get(o.value); return def ? categoryLabel(def.category) : null; }}
                                    placeholder={t('taskTypePlaceholder')}
                                    searchPlaceholder={t('taskTypeSearch')}
                                    aria-label={t('taskTypeAria')}
                                    matchTriggerWidth
                                />
                            </FormField>
                            <FormField label={t('fieldDescription')}>
                                <Textarea id="farm-task-description" value={description} onChange={(e) => setDescription(e.target.value)} rows={3} />
                            </FormField>
                            <div className="grid grid-cols-1 md:grid-cols-2 gap-default">
                                <FormField label={t('fieldDueDate')}>
                                    <DatePicker id="farm-task-due" className="w-full" value={dueAt} onChange={setDueAt} clearable placeholder={t('datePlaceholder')} aria-label={t('dueDateAria')} />
                                </FormField>
                                {canAssign && (
                                    <FormField label={t('fieldAssignee')}>
                                        <UserCombobox id="farm-task-assignee" tenantSlug={tenantSlug} selectedId={assigneeUserId} onChange={(userId) => setAssigneeUserId(userId)} placeholder={t('unassigned')} forceDropdown={false} />
                                    </FormField>
                                )}
                            </div>
                            <FormField label={t('fieldLocations')}>
                                <Combobox
                                    id="farm-task-locations"
                                    multiple
                                    options={locationOptions}
                                    selected={locationOptions.filter((o) => locationIds.includes(o.value))}
                                    setSelected={(opts) => setLocationIds(opts.map((o) => o.value))}
                                    placeholder={locationOptions.length ? t('locationsPlaceholder') : t('locationsEmpty')}
                                    aria-label={t('locationsAria')}
                                    matchTriggerWidth
                                />
                            </FormField>
                            {parcels.length > 0 && (
                                <div className="space-y-1" id="farm-task-parcels">
                                    <p className="text-sm font-medium text-content-emphasis">{t('fieldParcels')}</p>
                                    <p className="text-sm">{parcels.map((parcel) => parcel.label).join(', ')}</p>
                                    <Button variant="ghost" size="sm" type="button" onClick={() => setParcels([])}>
                                        {t('removeParcels')}
                                    </Button>
                                </div>
                            )}
                            <FormField label={t('fieldEquipment')}>
                                <Combobox
                                    id="farm-task-equipment"
                                    multiple
                                    options={equipmentOptions}
                                    selected={equipmentOptions.filter((o) => equipmentIds.includes(o.value))}
                                    setSelected={(opts) => setEquipmentIds(opts.map((o) => o.value))}
                                    placeholder={equipmentOptions.length ? t('equipmentPlaceholder') : t('equipmentEmpty')}
                                    aria-label={t('equipmentAria')}
                                    matchTriggerWidth
                                />
                            </FormField>
                        </fieldset>
                    </Modal.Body>
                    <Modal.Actions>
                        <Button variant="secondary" size="sm" type="button" onClick={() => setIsCreateOpen(false)} disabled={submitting} id="farm-task-cancel">
                            {t('cancel')}
                        </Button>
                        <Button variant="primary" size="sm" type="submit" loading={submitting} disabled={!canSubmit} id="farm-task-submit">
                            {t('create')}
                        </Button>
                    </Modal.Actions>
                </Modal.Form>
            </Modal>
        </EntityListPage>
    );
}
