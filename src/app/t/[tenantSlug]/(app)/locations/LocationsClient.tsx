'use client';

import { useMemo, useState } from 'react';
import { useTranslations } from 'next-intl';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { FilledByAssistant } from '@/components/ai/filled-by-assistant';
import { startText } from '@/lib/assistant/form-start';
import { useFillOnce, useFormStart } from '@/lib/hooks/use-form-start';
import { useTenantSWR, usePrefetchTenant } from '@/lib/hooks/use-tenant-swr';
import { usePermissions, useTenantApiUrl, useTenantContext } from '@/lib/tenant-context-provider';
import { ListPageShell } from '@/components/layout/ListPageShell';
import { PageBreadcrumbs } from '@/components/layout/PageBreadcrumbs';
import { DataTable, createColumns } from '@/components/ui/table';
import { Button } from '@/components/ui/button';
import { buttonVariants } from '@/components/ui/button-variants';
import { Heading } from '@/components/ui/typography';
import { Explained } from '@/components/ui/explained';
import { Modal } from '@/components/ui/modal';
import { SeuExportDialog } from '@/components/agro/SeuExportDialog';
import { StreetSlopeDialog } from '@/components/agro/StreetSlopeCard';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import { EmptyState } from '@/components/ui/empty-state';
import { AsyncState } from '@/components/ui/async-state';
import { Fab } from '@/components/ui/fab';
import { PullToRefresh } from '@/components/ui/hooks';
import { ScrollToTop } from '@/components/ui/scroll-to-top';
import { Plus } from '@/components/ui/icons/nucleo';
import { useWriteKey } from '@/lib/hooks/use-write-key';

interface LocationItem {
    id: string;
    name: string;
    description?: string | null;
    status: string;
    _count?: { parcels?: number };
}

export function LocationsClient({ tenantSlug }: { tenantSlug: string }) {
    const t = useTranslations('locations');
    const tCommon = useTranslations('common');
    const tTables = useTranslations('tables');
    const buildUrl = useTenantApiUrl();
    const prefetchData = usePrefetchTenant();
    const router = useRouter();
    // FIELD-kind only. A Location row is a growing field OR a grain bin/store
    // depending on `kind`, and this page's columns describe fields — a bin
    // rendered here shows "0 parcels" and a Status that does not apply to it.
    // Bins have their own page (/grain/bins) with capacity and fill.
    // `loadError`, not `error`: the create-modal's useState already owns the
    // identifier `error` in this function body, so a bare destructure is
    // TS2451 "Cannot redeclare block-scoped variable".
    const { data, error: loadError, mutate, isLoading } = useTenantSWR<LocationItem[]>(
        '/locations?kind=FIELD',
    );

    const [showNew, setShowNew] = useState(false);
    const [showSeu, setShowSeu] = useState(false);
    const tSeu = useTranslations('ag.seuExport');
    const [showStreetSlope, setShowStreetSlope] = useState(false);
    const tStreet = useTranslations('ag.streetSlope');
    const { isPlatformTenant, permissions } = useTenantContext();
    const canExport = usePermissions().reports.export;
    const [name, setName] = useState('');
    const writeKey = useWriteKey();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);

    // What the assistant left for this page (#3891). As for the button that
    // opens the same form, whether the person may add a block is the server's answer.
    const { start: blockStart, done: forgetStart } = useFormStart('block', true);
    const [filled, setFilled] = useState(false);
    useFillOnce(
        blockStart,
        true,
        (blockStart) => {
            setName(startText(blockStart.values, 'name') ?? '');
            setError(null);
            setFilled(true);
            setShowNew(true);
        },
        forgetStart,
    );
    // An assistant's name must not stay behind in the form the person opens next.
    const showForm: React.Dispatch<React.SetStateAction<boolean>> = (next) => {
        setShowNew(next);
        if (!filled || (typeof next === 'function' ? next(true) : next)) return;
        setFilled(false);
        setName('');
    };

    const create = async (e: React.FormEvent) => {
        e.preventDefault();
        setBusy(true);
        setError(null);
        try {
            await writeKey.post(buildUrl('/locations'), { name });
            setShowNew(false);
            setFilled(false);
            setName('');
            await mutate();
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Failed to create location');
        } finally {
            setBusy(false);
        }
    };

    const columns = useMemo(
        () => createColumns<LocationItem>([
            {
                accessorKey: 'name',
                header: t('colName'),
                cell: ({ row }) => (
                    // The whole row is clickable (onRowClick), but the name
                    // stays a real <Link> so keyboard/focus users can Tab to it
                    // and Enter to open. stopPropagation avoids a double-trigger
                    // when a pointer user clicks the link itself.
                    <Link
                        href={`/t/${tenantSlug}/locations/${row.original.id}`}
                        className="font-medium text-content-link hover:underline"
                        onClick={(e) => e.stopPropagation()}
                    >
                        {row.original.name}
                    </Link>
                ),
                meta: { mobileCard: { slot: 'title' } },
            },
            {
                accessorKey: 'status',
                header: t('colStatus'),
                // The enum value is what the server filters on; «ACTIVE» is not a
                // word a farmer reads.
                cell: ({ row }) => {
                    const key = `status.${row.original.status}`;
                    return t.has(key) ? t(key) : row.original.status;
                },
                meta: { mobileCard: { slot: 'status', label: t('colStatus') } },
            },
            {
                id: 'parcels',
                header: t('colParcels'),
                cell: ({ row }) => row.original._count?.parcels ?? 0,
                meta: { mobileCard: { slot: 'meta', label: t('colParcels') } },
            },
        ]),
        [tenantSlug, t],
    );

    return (
        <ListPageShell className="gap-section">
            <ListPageShell.Header>
                <div className="flex flex-wrap items-center justify-between gap-default">
                    <div>
                        <PageBreadcrumbs
                            items={[
                                { label: t('bcDashboard'), href: `/t/${tenantSlug}/dashboard` },
                                { label: t('bcLocations') },
                            ]}
                            className="mb-1"
                        />
                        <Explained title={<Heading level={1}>{t('title')}</Heading>} name={t('title')}>
                            {t('description')}
                        </Explained>
                    </div>
                    <div className="flex flex-wrap items-center gap-compact">
                        {/* The whole farm's СЕУ pack (#3540); a block's own is in its page's menu. */}
                        {canExport ? (
                            <Button variant="secondary" size="sm" onClick={() => setShowSeu(true)}>{tSeu('menuItem')}</Button>
                        ) : null}
                        {/* Worldwide street slope (#3597) — the platform farm only (owner 2026-12-19). */}
                        {isPlatformTenant ? (
                            <Button id="street-slope-open" variant="secondary" size="sm" onClick={() => setShowStreetSlope(true)}>{tStreet('menuItem')}</Button>
                        ) : null}
                        {permissions.canWrite && (
                            <Link href={`/t/${tenantSlug}/tables`} className={buttonVariants({ variant: 'secondary', size: 'sm' })}>{tTables('title')}</Link>
                        )}
                        <Button variant="primary" size="sm" onClick={() => setShowNew(true)}>{t('newLocation')}</Button>
                    </div>
                </div>
                <SeuExportDialog open={showSeu} setOpen={setShowSeu} locationId={null} />
                {isPlatformTenant ? <StreetSlopeDialog open={showStreetSlope} setOpen={setShowStreetSlope} /> : null}
            </ListPageShell.Header>
            <ListPageShell.Body>
                {/*
                  * A failed load must never fall through to the empty table.
                  * `data ?? []` made "the fetch never landed" and "this farm
                  * has no fields" the SAME observable, so an operator WITH
                  * fields was told they had none — #862's defect on the page
                  * that fix missed. AsyncState owns the split, and its
                  * `data !== undefined` check runs FIRST, so a failed
                  * BACKGROUND revalidation keeps stale rows on screen rather
                  * than blanking good data.
                  *
                  * The skeleton is this table in `loading` mode, not a
                  * <SkeletonTable>: that primitive is @deprecated and
                  * tests/guards/skeleton-parity.test.ts locks the convention
                  * that a list page passes `loading` through instead. First
                  * paint stays byte-identical to today's.
                  */}
                <AsyncState
                    data={data}
                    error={loadError}
                    isLoading={isLoading}
                    onRetry={() => void mutate()}
                    skeleton={(
                        <DataTable
                            fillBody
                            mobileFallback="card"
                            data-testid="locations-table-skeleton"
                            loading
                            data={[]}
                            columns={columns}
                            getRowId={(l) => l.id}
                        />
                    )}
                >
                    {(locations) => (
                    <DataTable
                        fillBody
                        mobileFallback="card"
                        data-testid="locations-table"
                        data={locations}
                        columns={columns}
                        getRowId={(l) => l.id}
                        // Hover-warm the detail SWR cache (the row's title Link
                        // already prefetches the route) so list→detail is instant.
                        onRowPrefetch={(row) => prefetchData(`/locations/${row.original.id}`)}
                        // Single click anywhere on a row opens the location — no
                        // selection checkboxes. The name cell keeps its own <Link>
                        // (keyboard path); the row handler is the pointer path.
                        onRowClick={(row) => router.push(`/t/${tenantSlug}/locations/${row.original.id}`)}
                        emptyState={(
                            <EmptyState
                                size="sm"
                                variant="no-records"
                                title={t('emptyTitle')}
                                description={t('emptyDesc')}
                                primaryAction={{ label: t('newLocation'), onClick: () => setShowNew(true) }}
                            />
                        )}
                    />
                    )}
                </AsyncState>
            </ListPageShell.Body>

            <Modal showModal={showNew} setShowModal={showForm} size="md" title={t('modalTitle')} description={t('modalDescription')}>
                <Modal.Header title={t('modalTitle')} description={t('modalHeaderDescription')} />
                <Modal.Form id="new-location-form" onSubmit={create}>
                    <Modal.Body>
                        <FilledByAssistant shown={filled} />
                        {error && (
                            <div role="alert" className="mb-4 rounded-lg border border-border-error bg-bg-error px-3 py-2 text-sm text-content-error">
                                {error}
                            </div>
                        )}
                        <FormField label={t('fieldName')} required>
                            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder={t('fieldNamePlaceholder')} />
                        </FormField>
                    </Modal.Body>
                    <Modal.Actions>
                        <Button variant="secondary" size="sm" type="button" onClick={() => showForm(false)}>{tCommon('cancel')}</Button>
                        <Button variant="primary" size="sm" type="submit" loading={busy} disabled={!name || busy}>{tCommon('create')}</Button>
                    </Modal.Actions>
                </Modal.Form>
            </Modal>

            {/* Mobile-only pull-to-refresh + scroll-to-top affordances. */}
            <PullToRefresh onRefresh={() => mutate()} />
            <ScrollToTop />

            {/* Mobile-only FAB — the primary create action in the thumb
                zone (md:hidden; the header button is the desktop affordance). */}
            <Fab
                onClick={() => setShowNew(true)}
                label={t('fabLabel')}
                icon={<Plus aria-hidden className="h-6 w-6" />}
            />
        </ListPageShell>
    );
}
