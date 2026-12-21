'use client';

/**
 * «Рента за година» (#3636; owner decisions 2026-12-21): one row per person on
 * the «Аренда» register — their parcels, area, rent, paid and still due — for
 * one season, narrowed by contract, местност and land category, with a CSV.
 *
 * Rent in kind stays in kg; the farm may type its own price per tonne for the
 * season to see it in EUR as well (never a market price). Payments are entered
 * per contract, so «Платено» is each person's share of them — said so under
 * the table. Whatever could not be counted is listed, never dropped.
 *
 * Not on the SWR disk cache: the names are third parties' (the
 * `persistent-cache.ts` allowlist does not include this path).
 */
import { useMemo, useState } from 'react';
import { useTranslations } from 'next-intl';
import { ListPageShell } from '@/components/layout/ListPageShell';
import { PageBreadcrumbs } from '@/components/layout/PageBreadcrumbs';
import { DataTable, createColumns } from '@/components/ui/table';
import { Button } from '@/components/ui/button';
import { buttonVariants } from '@/components/ui/button-variants';
import { Combobox, type ComboboxOption } from '@/components/ui/combobox';
import { EmptyState } from '@/components/ui/empty-state';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import { StatusBadge } from '@/components/ui/status-badge';
import { Heading } from '@/components/ui/typography';
import { apiPut } from '@/lib/api-client';
import { useTenantSWR } from '@/lib/hooks/use-tenant-swr';
import { useTenantApiUrl, useTenantHref } from '@/lib/tenant-context-provider';

interface RentLine {
    leaseId: string;
    cadastralId: string;
}

export interface OwnerRentRow {
    ownerId: string;
    fullName: string;
    deceased: boolean;
    lines: RentLine[];
    areaDca: number;
    rentEur: number;
    rentKg: number;
    rentKgInEur: number | null;
    paidEur: number;
    paidKg: number;
    dueEur: number;
    dueKg: number;
}

type Totals = Omit<OwnerRentRow, 'ownerId' | 'fullName' | 'deceased' | 'lines'>;

interface Unresolved {
    reason: 'NO_RATE' | 'UNIT_NOT_PER_DCA' | 'NO_AREA' | 'SHARES_INCOMPLETE' | 'NO_HEIRS';
    leaseId: string | null;
    lessorName: string | null;
    cadastralId: string | null;
    ownerId: string | null;
    fullName: string | null;
}

export interface OwnerRentRollData {
    seasonYear: number;
    producePricePerTonneEur: number | null;
    owners: OwnerRentRow[];
    totals: Totals;
    unresolved: Unresolved[];
    options: { leases: Array<{ id: string; lessorName: string }>; localities: string[]; landCategories: string[] };
    truncated: boolean;
    leaseCap: number;
}

const num = (n: number) => new Intl.NumberFormat('bg-BG', { maximumFractionDigits: 2 }).format(n);

/** EUR and kg side by side, never blended: «1 200 EUR · 450 кг». An empty side is left out. */
export function moneyAndKg(eur: number, kg: number): string {
    const parts: string[] = [];
    if (eur !== 0 || kg === 0) parts.push(`${num(eur)} EUR`);
    if (kg !== 0) parts.push(`${num(kg)} кг`);
    return parts.join(' · ');
}

const ALL = '';

export function RentYearClient({ canWrite }: { canWrite: boolean }) {
    const t = useTranslations('ag.rentYear');
    const tr = useTranslations('ag.rent');
    const tenantHref = useTenantHref();
    const apiUrl = useTenantApiUrl();
    const thisYear = new Date().getFullYear();
    const [year, setYear] = useState(thisYear);
    const [leaseId, setLeaseId] = useState(ALL);
    const [locality, setLocality] = useState(ALL);
    const [landCategory, setLandCategory] = useState(ALL);

    const query = useMemo(() => {
        const q = new URLSearchParams({ year: String(year) });
        if (leaseId) q.set('leaseId', leaseId);
        if (locality) q.set('locality', locality);
        if (landCategory) q.set('landCategory', landCategory);
        return q.toString();
    }, [year, leaseId, locality, landCategory]);
    const rollQ = useTenantSWR<OwnerRentRollData>(`/arenda/rent?${query}`);
    const roll = rollQ.data;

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
        [t],
    );

    const unresolvedText = (u: Unresolved): string => {
        switch (u.reason) {
            case 'NO_RATE':
                return t('reasonRate', { lessor: u.lessorName ?? '' });
            case 'UNIT_NOT_PER_DCA':
                return t('unitNotPerDca', { lessor: u.lessorName ?? '' });
            case 'NO_AREA':
                return t('reasonArea', { parcel: u.cadastralId ?? '' });
            case 'SHARES_INCOMPLETE':
                return t('sharesIncomplete', { parcel: u.cadastralId ?? '' });
            case 'NO_HEIRS':
                return t('reasonHeirs', { name: u.fullName ?? '' });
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
                        <Heading level={1}>{t('title')}</Heading>
                        <p className="text-sm text-content-muted">{t('description')}</p>
                        {roll?.truncated ? (
                            <p className="mt-1 text-sm text-content-warning" id="rent-year-truncated">
                                {t('truncated', { count: roll.leaseCap })}
                            </p>
                        ) : null}
                    </div>
                    <a
                        href={apiUrl(`/arenda/rent?${query}&format=csv`)}
                        className={buttonVariants({ variant: 'secondary', size: 'sm' })}
                        id="rent-year-csv"
                    >
                        CSV
                    </a>
                </div>
            </ListPageShell.Header>
            <ListPageShell.Filters>
                <div className="grid gap-default sm:grid-cols-2 lg:grid-cols-4">
                    <FormField label={t('year')}>
                        <Combobox
                            id="rent-year-year"
                            options={yearOptions}
                            selected={yearOptions.find((o) => o.value === String(year)) ?? null}
                            setSelected={(o) => o && setYear(Number(o.value))}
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
                {canWrite ? (
                    <ProducePrice
                        key={`${year}:${roll?.producePricePerTonneEur ?? ''}`}
                        year={year}
                        current={roll?.producePricePerTonneEur ?? null}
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
                    <DataTable
                        fillBody
                        mobileFallback="card"
                        data-testid="rent-year-table"
                        data={roll?.owners ?? []}
                        columns={columns}
                        getRowId={(o) => o.ownerId}
                        loading={rollQ.isLoading && !roll}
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
                    {roll && roll.owners.length > 0 ? <p className="shrink-0 text-xs text-content-muted">{t('paidNote')}</p> : null}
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
