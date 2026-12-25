'use client';

import { useCallback, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import type { Row } from '@tanstack/react-table';
import { Button } from '@/components/ui/button';
import { BoxArchive, Plus } from '@/components/ui/icons/nucleo';
import { createColumns } from '@/components/ui/table';
import {
    FilterProvider,
    createFilterDefs,
    useFilterContext,
    useFilters,
} from '@/components/ui/filter';
import type { FilterDefInput } from '@/components/ui/filter/filter-definitions';
import { EntityListPage } from '@/components/layout/EntityListPage';
import { GrainSectionNav } from '../GrainSectionNav';
import { EmptyState } from '@/components/ui/empty-state';
import { TableTitleCell } from '@/components/ui/table-title-cell';
import { AgStatusBadge } from '@/components/ag/ag-status';
import { StatusBadge } from '@/components/ui/status-badge';
import { ProgressBar } from '@/components/ui/progress-bar';
import { useNumberFormat } from '@/lib/i18n/use-number-format';
import { BinFormModal } from './BinFormModal';
import { useFormStart } from '@/lib/hooks/use-form-start';

// ─── Types ───
// BinDto — plain numbers (the usecase already coerces Decimals).
export interface BinRow {
    id: string;
    name: string;
    key: string | null;
    kind: 'BIN' | 'STORAGE';
    status: 'ACTIVE' | 'ARCHIVED';
    description: string | null;
    capacityTonnes: number | null;
    /** Stored produce CONVERTED to tonnes — comparable to capacityTonnes. */
    storedTonnes: number;
    lotCount: number;
    /** Ratio storedTonnes / capacity (0..1+); null without a capacity or when mixedUnits. */
    fillPct: number | null;
    /** Bin holds stock with no tonnage (e.g. `each`), so no honest fill exists. */
    mixedUnits: boolean;
    /** That unconvertible stock, per unit. */
    unconvertible: { unitKey: string; symbol: string; quantity: number; lotCount: number }[];
}

interface BinsClientProps {
    /**
     * When the SERVER fetched `initialData`, as epoch millis (#1946).
     *
     * Passed in rather than read from the client clock. `Date.now()` during a
     * client render asserts "fetched now", but the payload was fetched before
     * the document was serialised, sent, parsed and hydrated — so `staleTime`
     * was measured from HYDRATION, and the data could be
     * `staleTime + (fetch → hydrate)` old while the cache believed it fresh.
     * On a cold mobile connection that gap is seconds, not milliseconds.
     *
     * It also removes a `react-hooks/purity` suppression rather than
     * explaining it (#1730): the client no longer calls an impure function
     * during render.
     */
    fetchedAt: number;
    initialBins: BinRow[];
    tenantSlug: string;
    permissions: { canWrite: boolean };
    /**
     * SSR-parsed facet values. Without these the server renders the list
     * UNFILTERED while the client seeds `state` from `window.location.search`
     * on its first render, so a shared `?kind=BIN` link hydrates against a
     * different row set than it painted. `serverFilters` is the designed fix
     * (`filter-context.tsx`), and journal/assets/knowledge already use it.
     */
    initialFilters?: Record<string, string>;
}

/**
 * The icon shape the filter contract expects, derived from the contract type
 * itself so this file carries no direct legacy-icon-package dependency. Same
 * shape as `grain/costs/filter-defs.ts`, which is the precedent.
 *
 * `FilterIcon` is NOT exported from `@/components/ui/filter/types` — it is a
 * file-local union there — so importing it by name does not compile.
 */
type FilterIcon = FilterDefInput['icon'];

/** Cast helper — the nucleo icons are structurally compatible. */
const asIcon = (c: unknown): FilterIcon => c as FilterIcon;

export function BinsClient(props: BinsClientProps) {
    const t = useTranslations('grain.bins');
    const tStatus = useTranslations('ag.status.bin');

    // `kind` is the one real facet a bin has, and it is not decorative: a BIN
    // measures HARVESTED_PRODUCE only, a STORAGE row measures all stock
    // (see BIN_KINDS in usecases/grain-bin.ts). Before this the toolbar
    // rendered a Filter button whose popover held nothing but the search box.
    //
    // Defined INLINE rather than in a sibling `filter-defs.ts` on purpose.
    // The labels have to come from `t()` anyway (the sibling grain defs
    // hard-code English), and `tests/guards/no-hardcoded-ui-strings.test.ts`
    // caps hard-coded config props at a baseline the tree currently sits
    // exactly on — a new file with `label: 'Kind'` would breach a one-way
    // ratchet. A `t(...)` initializer is a CallExpression, not a
    // StringLiteral, so it is correctly invisible to that scan.
    //
    // SINGLE-select: BIN and STORAGE are mutually exclusive, so selecting
    // both would mean selecting neither. That also keeps it clear of
    // `multi-select-facet-route-parity`, which requires a CSV-parsing route
    // counterpart for every `multiple: true` facet.
    const { filters, filterKeys } = useMemo(
        () =>
            createFilterDefs({
                kind: {
                    label: t('colKind'),
                    icon: asIcon(BoxArchive),
                    options: [
                        { value: 'BIN', label: tStatus('BIN') },
                        { value: 'STORAGE', label: tStatus('STORAGE') },
                    ],
                    multiple: false,
                },
            }),
        [t, tStatus],
    );

    const filterCtx = useFilterContext(filters, filterKeys, {
        serverFilters: props.initialFilters,
    });
    return (
        <FilterProvider value={filterCtx}>
            <BinsPageInner {...props} />
        </FilterProvider>
    );
}

function BinsPageInner({ fetchedAt, initialBins, tenantSlug, permissions }: BinsClientProps) {
    const { formatDecimal } = useNumberFormat();
    const t = useTranslations('grain.bins');
    const router = useRouter();
    const apiUrl = useCallback(
        (path: string) => `/api/t/${tenantSlug}${path}`,
        [tenantSlug],
    );

    const filterCtx = useFilters();
    // `filters` comes from the context, not the outer closure — the defs are
    // built once in BinsClient and handed to the provider.
    const { search, state, filters, hasActive } = filterCtx;

    const [isCreateOpen, setIsCreateOpen] = useState(false);
    const binStart = useFormStart('bin', permissions.canWrite);
    // No `editing` state: the list creates, the detail page edits. Keeping a
    // never-set editing slot here would imply the list still edits.

    const binsQuery = useQuery<BinRow[]>({
        queryKey: ['grain-bins', tenantSlug, 'list'],
        queryFn: async () => {
            const res = await fetch(apiUrl('/grain/bins'));
            if (!res.ok) throw new Error('Failed to fetch bins');
            return res.json();
        },
        initialData: initialBins,
        initialDataUpdatedAt: fetchedAt,
        staleTime: 30_000,
    });

    // Stable ref so the search memo below doesn't recompute every render.
    const rawBins = useMemo(() => binsQuery.data ?? [], [binsQuery.data]);
    const loading = binsQuery.isLoading && !binsQuery.data;

    // A failed list read must surface as an error, not as the empty
    // state (which claims zero rows). Gated on having nothing to show so
    // a failed background refetch never blanks cached/SSR rows — the
    // DataTable renders `error` INSTEAD of the table.
    const loadError =
        binsQuery.isError && rawBins.length === 0 ? t('loadFailed') : undefined;

    // Live free-text search (name / key) + the `kind` facet, both over the
    // loaded rows. In-memory because GET /grain/bins takes no query params
    // and the usecase already caps the list at LIST_TAKE (500), so there is
    // a bounded set to narrow.
    const bins = useMemo(() => {
        const q = search.trim().toLowerCase();
        const kinds = state.kind;
        const wanted =
            Array.isArray(kinds) && kinds.length > 0
                ? new Set(kinds as string[])
                : null;
        if (!q && !wanted) return rawBins;
        // guardrail-ignore: in-memory filter over the loaded page, not a DB query.
        return rawBins.filter((b) => {
            if (wanted && !wanted.has(b.kind)) return false;
            if (!q) return true;
            return (
                b.name.toLowerCase().includes(q) ||
                (b.key ?? '').toLowerCase().includes(q)
            );
        });
    }, [rawBins, search, state.kind]);

    const handleRowClick = useCallback(
        (row: Row<BinRow>) => {
            // Opens the bin DETAIL page. It used to open the edit form, which
            // meant a READER — who cannot write — got a completely inert
            // table, and the purpose-built read endpoint had no callers.
            // Editing now lives on the detail page.
            router.push(`/t/${tenantSlug}/grain/bins/${row.original.id}`);
        },
        [router, tenantSlug],
    );
    const getRowId = useCallback((b: BinRow) => b.id, []);

    const columns = useMemo(
        () =>
            createColumns<BinRow>([
                {
                    accessorKey: 'name',
                    header: t('colName'),
                    cell: ({ row }) => (
                        <TableTitleCell id={`bin-link-${row.original.id}`}>
                            {row.original.name}
                        </TableTitleCell>
                    ),
                    meta: { mobileCard: { slot: 'title' } },
                },
                {
                    accessorKey: 'kind',
                    header: t('colKind'),
                    cell: ({ row }) => (
                        <span className="flex flex-wrap items-center gap-tight">
                            <AgStatusBadge entity="bin" status={row.original.kind} />
                            {/* Only the exceptional state is badged — ACTIVE is
                                the norm and a badge on every row is noise. An
                                archived bin keeps counting nowhere, but it must
                                not silently look like a live one. */}
                            {row.original.status === 'ARCHIVED' && (
                                <StatusBadge variant="neutral">{t('archived')}</StatusBadge>
                            )}
                        </span>
                    ),
                    meta: { mobileCard: { slot: 'status', label: t('colKind') } },
                },
                {
                    id: 'capacityTonnes',
                    header: t('colCapacity'),
                    accessorFn: (b) => b.capacityTonnes ?? -1,
                    cell: ({ row }) => (
                        <span className="text-xs text-content-default tabular-nums block text-right">
                            {formatDecimal(row.original.capacityTonnes)}
                        </span>
                    ),
                    meta: { mobileCard: { slot: 'meta', label: t('colCapacity') } },
                },
                {
                    id: 'storedTonnes',
                    header: t('colStored'),
                    accessorFn: (b) => b.storedTonnes,
                    cell: ({ row }) => (
                        <span className="text-xs text-content-default tabular-nums block text-right">
                            {formatDecimal(row.original.storedTonnes)}
                            {/* Stock with no tonnage is listed beside the tonnes
                                rather than folded into them — numbers + unit
                                symbols only, so no i18n key is needed. */}
                            {row.original.unconvertible.map((u) => (
                                <span
                                    key={u.unitKey}
                                    className="block text-content-subtle"
                                >
                                    {`+${formatDecimal(u.quantity)} ${u.symbol}`}
                                </span>
                            ))}
                        </span>
                    ),
                    meta: { mobileCard: { slot: 'meta', label: t('colStored') } },
                },
                {
                    id: 'fillPct',
                    header: t('colFill'),
                    accessorFn: (b) => b.fillPct ?? -1,
                    cell: ({ row }) => {
                        const ratio = row.original.fillPct;
                        if (ratio == null) {
                            // Distinguish "no capacity configured" (—) from
                            // "capacity set but the contents have no tonnage",
                            // so a suppressed fill bar is explained rather than
                            // just blank.
                            return (
                                <span className="text-xs text-content-subtle">
                                    {row.original.mixedUnits
                                        ? t('fillMixedUnits')
                                        : '—'}
                                </span>
                            );
                        }
                        const pct = Math.round(ratio * 100);
                        return (
                            <ProgressBar
                                value={pct}
                                variant={pct >= 100 ? 'warning' : 'success'}
                                size="sm"
                                showValue
                                className="w-24"
                                aria-label={t('fillAria', { pct })}
                            />
                        );
                    },
                    meta: { mobileCard: { slot: 'meta', label: t('colFill') } },
                },
                {
                    id: 'lotCount',
                    header: t('colLots'),
                    accessorFn: (b) => b.lotCount,
                    cell: ({ row }) => (
                        <span className="text-xs text-content-muted tabular-nums">
                            {row.original.lotCount}
                        </span>
                    ),
                },
            ]),
        [t, formatDecimal],
    );

    return (
        <EntityListPage<BinRow>
            className="animate-fadeIn gap-section"
            header={{
                breadcrumbs: [
                    { label: t('breadcrumbDashboard'), href: `/t/${tenantSlug}/dashboard` },
                    { label: t('breadcrumbBins') },
                ],
                title: t('title'),
                description: t('description'),
                actions: permissions.canWrite ? (
                    <Button
                        variant="primary"
                        icon={<Plus className="-ml-0.5 -mr-2.5" />}
                        id="new-bin-btn"
                        onClick={() => setIsCreateOpen(true)}
                    >
                        {t('newBin')}
                    </Button>
                ) : null,
            }}
            filters={{
                defs: filters,
                searchId: 'grain-bins-search',
                searchPlaceholder: t('searchPlaceholder'),
                toolbarActions: (
                    <GrainSectionNav tenantSlug={tenantSlug} active="bins" />
                ),
            }}
            table={{
                data: bins,
                columns,
                loading,
                error: loadError,
                getRowId,
                mobileFallback: 'card',
                onRowClick: permissions.canWrite ? handleRowClick : undefined,
                // `hasActive` covers the facet as well as the search box —
                // `search` alone would show the "no bins yet" empty state to
                // someone who has bins but filtered them all out by kind,
                // which reads as data loss rather than an empty result.
                emptyState: hasActive ? (
                    <EmptyState
                        size="sm"
                        variant="no-results"
                        title={t('emptyNoResultsTitle')}
                        description={t('emptyNoResultsDesc')}
                    />
                ) : (
                    <EmptyState
                        size="sm"
                        variant="no-records"
                        title={t('emptyTitle')}
                        description={t('emptyDescription')}
                        primaryAction={
                            permissions.canWrite
                                ? {
                                      label: t('addBin'),
                                      onClick: () => setIsCreateOpen(true),
                                  }
                                : undefined
                        }
                    />
                ),
                resourceName: (p) => (p ? t('bins') : t('bin')),
                'data-testid': 'grain-bins-table',
                className: 'hover:bg-bg-muted',
            }}
        >
            {permissions.canWrite && (
                /* No `onSaved` here: BinFormModal already invalidates
                   ['grain-bins', tenantSlug], which prefix-matches this page's
                   query key and refetches it for every observer. An explicit
                   refetch() on top made it two round-trips for one save —
                   refetch defaults to cancelRefetch:true and the queryFn
                   passes no AbortSignal, so the first request still went over
                   the wire. The prop stays on the modal; BinDetailClient uses
                   it. */
                <BinFormModal
                    open={isCreateOpen || binStart.start !== null}
                    setOpen={binStart.closing(setIsCreateOpen)}
                    starting={binStart.start?.values}
                    tenantSlug={tenantSlug}
                />
            )}
        </EntityListPage>
    );
}
