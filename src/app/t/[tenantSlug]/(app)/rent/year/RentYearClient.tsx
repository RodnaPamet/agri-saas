'use client';

/**
 * «Рента за година» (#3636; owner decisions 2026-12-21): one row per person on
 * the «Аренда» register — their parcels, area, rent, paid and still due — for
 * one season, narrowed by contract, местност and land category, with a CSV.
 *
 * Rent in kind stays in kg; the farm may type its own price per tonne for the
 * season to see it in EUR as well (never a market price). A person's row opens
 * their payouts (owner, 2026-12-22); a payment recorded on a contract before
 * that counts here by each person's share — said so under the table. Whatever
 * could not be counted is listed, never dropped.
 *
 * Not on the SWR disk cache: the names are third parties' (the
 * `persistent-cache.ts` allowlist does not include this path).
 */
import { useMemo, useState } from 'react';
import { useTranslations } from 'next-intl';
import { ListPageShell } from '@/components/layout/ListPageShell';
import { PageBreadcrumbs } from '@/components/layout/PageBreadcrumbs';
import { Explained } from '@/components/ui/explained';
import { DataTable, createColumns } from '@/components/ui/table';
import { ActionCluster } from '@/components/ui/ActionCluster';
import { Button } from '@/components/ui/button';
import { useRentFormat } from '@/lib/agro/use-rent-format';
import { Combobox, type ComboboxOption } from '@/components/ui/combobox';
import { EmptyState } from '@/components/ui/empty-state';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import { FileContent, Lock, TableIcon } from '@/components/ui/icons/nucleo';
import { StatusBadge } from '@/components/ui/status-badge';
import { useDownloadFanfare } from '@/components/ui/hooks';
import { Heading } from '@/components/ui/typography';
import { apiPut } from '@/lib/api-client';
import { hasFeature } from '@/lib/entitlements';
import { useTenantSWR } from '@/lib/hooks/use-tenant-swr';
import { usePermissions, useTenantApiUrl, useTenantContext, useTenantHref } from '@/lib/tenant-context-provider';
import { RentPayoutSheet } from './RentPayoutSheet';
import type { OwnerRentRollData, OwnerRentRow, RentUnresolvedRow } from './rent-roll-data';

const ALL = '';

export function RentYearClient({ canWrite }: { canWrite: boolean }) {
    const t = useTranslations('ag.rentYear');
    const tr = useTranslations('ag.rent');
    const { num, moneyAndKg, totalUnit } = useRentFormat();
    const tenantHref = useTenantHref();
    const apiUrl = useTenantApiUrl();
    const { plan } = useTenantContext();
    const canExport = usePermissions().reports.export;
    const fanfare = useDownloadFanfare();
    const thisYear = new Date().getFullYear();
    const [year, setYear] = useState(thisYear);
    const [leaseId, setLeaseId] = useState(ALL);
    const [locality, setLocality] = useState(ALL);
    const [landCategory, setLandCategory] = useState(ALL);
    const [open, setOpen] = useState<{ ownerId: string; fullName: string } | null>(null);
    const [removedPayouts, setRemovedPayouts] = useState<ReadonlySet<string>>(new Set());
    // A removal goes out seconds after the click, when its sheet may be closed.
    const [removeFailed, setRemoveFailed] = useState<{ ownerId: string; message: string } | null>(null);

    // The filters offer what the year holds: one kept from another year would
    // empty the page, and the «Ведомост» with it.
    const changeYear = (next: number) => {
        setYear(next);
        setLeaseId(ALL);
        setLocality(ALL);
        setLandCategory(ALL);
    };

    const query = useMemo(() => {
        const q = new URLSearchParams({ year: String(year) });
        if (leaseId) q.set('leaseId', leaseId);
        if (locality) q.set('locality', locality);
        if (landCategory) q.set('landCategory', landCategory);
        return q.toString();
    }, [year, leaseId, locality, landCategory]);
    const rollQ = useTenantSWR<OwnerRentRollData>(`/arenda/rent?${query}`);
    // The previous answer stays while the next loads, and for good if that
    // fails: another year's figures are not this one's.
    const roll = rollQ.data?.seasonYear === year ? rollQ.data : undefined;

    const yearOptions: ComboboxOption[] = useMemo(
        () => Array.from({ length: 6 }, (_, i) => thisYear + 1 - i).map((y) => ({ value: String(y), label: String(y) })),
        [thisYear],
    );
    const leaseOptions: ComboboxOption[] = useMemo(
        () => [{ value: ALL, label: t('allLeases') }, ...(roll?.options.leases ?? []).map((l) => ({ value: l.id, label: l.lessorName }))],
        [roll?.options.leases, t],
    );
    const localityOptions: ComboboxOption[] = useMemo(
        () => [{ value: ALL, label: t('allLocalities') }, ...(roll?.options.localities ?? []).map((l) => ({ value: l, label: l }))],
        [roll?.options.localities, t],
    );
    const categoryOptions: ComboboxOption[] = useMemo(
        () => [{ value: ALL, label: t('allCategories') }, ...(roll?.options.landCategories ?? []).map((c) => ({ value: c, label: c }))],
        [roll?.options.landCategories, t],
    );

    const columns = useMemo(
        () =>
            createColumns<OwnerRentRow>([
                {
                    id: 'owner',
                    header: t('colOwner'),
                    cell: ({ row }) => (
                        <span className="flex flex-wrap items-center gap-tight">
                            <span className="font-medium">{row.original.fullName}</span>
                            {row.original.deceased ? <StatusBadge variant="neutral">{t('deceased')}</StatusBadge> : null}
                        </span>
                    ),
                    meta: { mobileCard: { slot: 'title' } },
                },
                {
                    id: 'parcels',
                    header: t('colParcels'),
                    accessorFn: (o: OwnerRentRow) => [...new Set(o.lines.map((l) => l.cadastralId))].join(', '),
                    meta: { mobileCard: { slot: 'meta', label: t('colParcels') } },
                },
                {
                    id: 'area',
                    header: t('colArea'),
                    cell: ({ row }) => <span className="tabular-nums">{num(row.original.areaDca)}</span>,
                    meta: { mobileCard: { slot: 'meta', label: t('colArea') } },
                },
                {
                    id: 'rent',
                    header: t('colRent'),
                    cell: ({ row }) => (
                        <span className="tabular-nums">
                            {moneyAndKg(row.original.rentEur, row.original.rentKg)}
                            {row.original.rentKgInEur != null && row.original.rentKg > 0 ? (
                                <span className="block text-xs text-content-muted">{t('inEur', { eur: num(row.original.rentKgInEur) })}</span>
                            ) : null}
                        </span>
                    ),
                    meta: { mobileCard: { slot: 'meta', label: t('colRent') } },
                },
                {
                    id: 'paid',
                    header: t('colPaid'),
                    cell: ({ row }) => <span className="tabular-nums">{moneyAndKg(row.original.paidEur, row.original.paidKg)}</span>,
                    meta: { mobileCard: { slot: 'meta', label: t('colPaid') } },
                },
                {
                    id: 'due',
                    header: t('colDue'),
                    cell: ({ row }) => <span className="font-medium tabular-nums">{moneyAndKg(row.original.dueEur, row.original.dueKg)}</span>,
                    meta: { mobileCard: { slot: 'meta', label: t('colDue') } },
                },
            ]),
        [t, num, moneyAndKg],
    );

    // The same rule as <UpgradeGate>: no plan means nothing is gated.
    const pdfAllowed = !plan || hasFeature(plan, 'PDF_EXPORTS');

    const unresolvedText = (u: RentUnresolvedRow): string => {
        switch (u.reason) {
            case 'NO_RATE':
                return t('reasonRate', { lessor: u.lessorName ?? '' });
            case 'UNIT_NOT_PER_DCA':
                return t('unitNotPerDca', { lessor: u.lessorName ?? '' });
            case 'NO_AREA':
                return t('reasonArea', { parcel: u.cadastralId ?? '' });
            case 'SHARES_INCOMPLETE':
                return [
                    t('sharesIncomplete', { parcel: u.cadastralId ?? '' }),
                    u.paidEur || u.paidKg ? t('sharesIncompletePaid', { paid: moneyAndKg(u.paidEur ?? 0, u.paidKg ?? 0) }) : '',
                ].filter(Boolean).join(' ');
            case 'NO_HEIRS':
                return t('reasonHeirs', { name: u.fullName ?? '' });
            case 'PAYMENT_NOT_SHARED':
                return t('paymentNotShared', {
                    lessor: u.lessorName ?? '',
                    amount: `${num(u.amount ?? 0)} ${totalUnit(u.unit)}`.trim(),
                });
        }
    };

    return (
        <ListPageShell>
            <ListPageShell.Header>
                <div className="flex flex-wrap items-start justify-between gap-default">
                    <div>
                        <PageBreadcrumbs
                            items={[
                                { label: tr('bcDashboard'), href: tenantHref('/dashboard') },
                                { label: tr('title'), href: tenantHref('/rent') },
                                { label: t('title') },
                            ]}
                            className="mb-1"
                        />
                        <Explained title={<Heading level={1}>{t('title')}</Heading>} name={t('title')}>
                            {t('description')}
                        </Explained>
                        {roll?.truncated ? (
                            <p className="mt-1 text-sm text-content-warning" id="rent-year-truncated">
                                {t('truncated', { count: num(roll.leaseCap) })}
                            </p>
                        ) : null}
                    </div>
                    {/* Both items are exports, so without the switch there is no menu. */}
                    {canExport ? (
                        <ActionCluster
                            data-testid="rent-year-actions"
                            overflow={[
                                {
                                    label: t('statement'),
                                    icon: pdfAllowed ? FileContent : Lock,
                                    'data-testid': 'rent-year-statement',
                                    onClick: () => {
                                        if (pdfAllowed) fanfare();
                                        window.location.assign(
                                            pdfAllowed ? apiUrl(`/arenda/rent/statement?${query}`) : tenantHref('/admin/billing'),
                                        );
                                    },
                                },
                                {
                                    label: t('csv'),
                                    icon: TableIcon,
                                    'data-testid': 'rent-year-csv',
                                    onClick: () => window.location.assign(apiUrl(`/arenda/rent?${query}&format=csv`)),
                                },
                            ]}
                        />
                    ) : null}
                </div>
            </ListPageShell.Header>
            <ListPageShell.Filters>
                <div className="grid gap-default sm:grid-cols-2 lg:grid-cols-4">
                    <FormField label={t('year')}>
                        <Combobox
                            id="rent-year-year"
                            options={yearOptions}
                            selected={yearOptions.find((o) => o.value === String(year)) ?? null}
                            setSelected={(o) => o && changeYear(Number(o.value))}
                        />
                    </FormField>
                    <FormField label={t('lease')}>
                        <Combobox
                            id="rent-year-lease"
                            options={leaseOptions}
                            selected={leaseOptions.find((o) => o.value === leaseId) ?? null}
                            setSelected={(o) => setLeaseId(o?.value ?? ALL)}
                        />
                    </FormField>
                    <FormField label={t('locality')}>
                        <Combobox
                            id="rent-year-locality"
                            options={localityOptions}
                            selected={localityOptions.find((o) => o.value === locality) ?? null}
                            setSelected={(o) => setLocality(o?.value ?? ALL)}
                        />
                    </FormField>
                    <FormField label={t('landCategory')}>
                        <Combobox
                            id="rent-year-category"
                            options={categoryOptions}
                            selected={categoryOptions.find((o) => o.value === landCategory) ?? null}
                            setSelected={(o) => setLandCategory(o?.value ?? ALL)}
                        />
                    </FormField>
                </div>
                {canWrite && roll ? (
                    <ProducePrice
                        key={`${year}:${roll.producePricePerTonneEur ?? ''}`}
                        year={year}
                        current={roll.producePricePerTonneEur}
                        onSaved={() => void rollQ.mutate()}
                    />
                ) : roll?.producePricePerTonneEur != null ? (
                    <p className="pt-tight text-sm text-content-muted">
                        {t('price')}: {num(roll.producePricePerTonneEur)}
                    </p>
                ) : null}
            </ListPageShell.Filters>
            <ListPageShell.Body>
                <div className="flex h-full min-h-0 flex-col gap-section">
                    {rollQ.error && roll ? (
                        <p role="alert" className="shrink-0 text-sm text-content-error">{t('loadFailed')}</p>
                    ) : null}
                    {removeFailed && removeFailed.ownerId !== open?.ownerId ? (
                        <p role="alert" className="shrink-0 text-sm text-content-error">{removeFailed.message}</p>
                    ) : null}
                    <DataTable
                        fillBody
                        mobileFallback="card"
                        data-testid="rent-year-table"
                        data={roll?.owners ?? []}
                        columns={columns}
                        getRowId={(o) => o.ownerId}
                        // Nothing to do with a selection here, and with one on, a
                        // row would open only on a double click.
                        selectionEnabled={false}
                        onRowClick={(row) => setOpen(row.original)}
                        loading={!roll && !rollQ.error}
                        error={rollQ.error && !roll ? t('loadFailed') : undefined}
                        emptyState={<EmptyState size="sm" variant="no-records" title={t('emptyTitle')} description={t('emptyBody')} />}
                    />
                    {roll && roll.owners.length > 0 ? (
                        <dl className="grid shrink-0 grid-cols-2 gap-default text-sm sm:grid-cols-4" id="rent-year-totals">
                            <div>
                                <dt className="text-content-muted">{t('total')} · {t('colArea')}</dt>
                                <dd className="font-medium tabular-nums">{num(roll.totals.areaDca)}</dd>
                            </div>
                            <div>
                                <dt className="text-content-muted">{t('total')} · {t('colRent')}</dt>
                                <dd className="font-medium tabular-nums">
                                    {moneyAndKg(roll.totals.rentEur, roll.totals.rentKg)}
                                    {roll.totals.rentKgInEur != null && roll.totals.rentKg > 0
                                        ? ` (${t('inEur', { eur: num(roll.totals.rentKgInEur) })})`
                                        : ''}
                                </dd>
                            </div>
                            <div>
                                <dt className="text-content-muted">{t('total')} · {t('colPaid')}</dt>
                                <dd className="font-medium tabular-nums">{moneyAndKg(roll.totals.paidEur, roll.totals.paidKg)}</dd>
                            </div>
                            <div>
                                <dt className="text-content-muted">{t('total')} · {t('colDue')}</dt>
                                <dd className="font-medium tabular-nums">{moneyAndKg(roll.totals.dueEur, roll.totals.dueKg)}</dd>
                            </div>
                        </dl>
                    ) : null}
                    {roll && roll.owners.length > 0 ? <Explained className="shrink-0">{t('paidNote')}</Explained> : null}
                    {roll && roll.unresolved.length > 0 ? (
                        <section className="shrink-0 space-y-tight" id="rent-year-unresolved">
                            <Heading level={3}>{t('unresolvedTitle')}</Heading>
                            <ul className="list-disc space-y-tight pl-5 text-sm">
                                {roll.unresolved.map((u, i) => (
                                    <li key={`${u.reason}-${u.leaseId ?? ''}-${u.cadastralId ?? ''}-${u.ownerId ?? ''}-${i}`}>{unresolvedText(u)}</li>
                                ))}
                            </ul>
                        </section>
                    ) : null}
                </div>
                {open ? (
                    <RentPayoutSheet
                        key={`${open.ownerId}:${year}`}
                        person={open}
                        year={year}
                        canWrite={canWrite}
                        removed={removedPayouts}
                        onRemoved={(id) => {
                            setRemoveFailed(null);
                            setRemovedPayouts((s) => new Set(s).add(id));
                        }}
                        onRestored={(id) => setRemovedPayouts((s) => new Set([...s].filter((r) => r !== id)))}
                        removeFailed={removeFailed?.ownerId === open.ownerId ? removeFailed.message : null}
                        onRemoveFailed={(message) => setRemoveFailed({ ownerId: open.ownerId, message })}
                        onOpenPerson={setOpen}
                        onClose={() => setOpen(null)}
                        onChanged={() => void rollQ.mutate()}
                    />
                ) : null}
            </ListPageShell.Body>
        </ListPageShell>
    );
}

/** The farm's own price per tonne for rent in kind this season. */
function ProducePrice({ year, current, onSaved }: { year: number; current: number | null; onSaved: () => void }) {
    const t = useTranslations('ag.rentYear');
    const apiUrl = useTenantApiUrl();
    const [value, setValue] = useState(current == null ? '' : String(current));
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const put = async (price: number | null) => {
        setBusy(true);
        setError(null);
        try {
            await apiPut(apiUrl('/arenda/rent/price'), { seasonYear: year, pricePerTonneEur: price });
            onSaved();
        } catch {
            setError(t('priceFailed'));
        } finally {
            setBusy(false);
        }
    };
    const parsed = Number(value.replace(',', '.'));
    const valid = value.trim() !== '' && Number.isFinite(parsed) && parsed > 0;

    return (
        <div className="flex flex-wrap items-end gap-compact pt-default">
            <FormField label={t('price')} description={t('priceHint')}>
                <Input id="rent-year-price" inputMode="decimal" className="w-full sm:w-40" value={value} onChange={(e) => setValue(e.target.value)} />
            </FormField>
            <Button variant="secondary" size="sm" disabled={busy || !valid} onClick={() => void put(parsed)} id="rent-year-price-save">
                {t('priceSave')}
            </Button>
            {current != null ? (
                <Button variant="secondary" size="sm" disabled={busy} onClick={() => { setValue(''); void put(null); }} id="rent-year-price-clear">
                    {t('priceClear')}
                </Button>
            ) : null}
            {error ? <p role="alert" className="w-full text-sm text-content-error">{error}</p> : null}
        </div>
    );
}
