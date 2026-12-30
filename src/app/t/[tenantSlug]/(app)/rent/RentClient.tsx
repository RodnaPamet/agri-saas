'use client';

/**
 * RentClient — the tenant-wide land-obligation surface (roadmap 3/3). Folds the
 * rent roll (leased area / rent / expiring contracts, via RentRollCard) and the
 * full аренда/наем register into one page: every lease across every parcel,
 * created / edited / removed here. A lease is parcel-bound, so create picks a
 * parcel via a Combobox. Honors a `?locationId` deep-link from a location page.
 */
import { useMemo, useState } from 'react';
import { useTranslations } from 'next-intl';
import { useSearchParams } from 'next/navigation';
import { useFillOnce, useFormStart } from '@/lib/hooks/use-form-start';
import { useStartRecord } from '@/lib/hooks/use-start-record';
import { useTenantSWR } from '@/lib/hooks/use-tenant-swr';
import { onlySaid, startDay, startRecordId, startText, type FormStartValues } from '@/lib/assistant/form-start';
import { usePermissions, useTenantApiUrl, useTenantHref } from '@/lib/tenant-context-provider';
import { UpgradeGate } from '@/components/UpgradeGate';
import { apiPatch, apiDelete } from '@/lib/api-client';
import { ListPageShell } from '@/components/layout/ListPageShell';
import { PageBreadcrumbs } from '@/components/layout/PageBreadcrumbs';
import { Explained } from '@/components/ui/explained';
import { DataTable, createColumns, useColumnsDropdown } from '@/components/ui/table';
import { Button } from '@/components/ui/button';
import { buttonVariants } from '@/components/ui/button-variants';
import { Heading } from '@/components/ui/typography';
import { Modal } from '@/components/ui/modal';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import { Combobox, type ComboboxOption } from '@/components/ui/combobox';
import { StatusBadge } from '@/components/ui/status-badge';
import { EmptyState } from '@/components/ui/empty-state';
import { RentRollCard, type RentRollData } from '@/components/ui/map/RentRollCard';
import { leaseExpiryTier, LEASE_EXPIRY_TONE, daysUntil } from '@/lib/agro/lease-expiry';
import { useRentFormat } from '@/lib/agro/use-rent-format';
import { DomainCostEntriesPanel } from '@/components/agro/DomainCostEntriesPanel';
import { LeasePaymentsPanel } from '@/components/agro/LeasePaymentsPanel';
import {
    LeaseFormFields,
    EMPTY_LEASE_FORM,
    leaseToForm,
    leaseFormToBody,
    validateLeaseForm,
    type LeaseFormState,
} from '@/components/agro/LeaseFormFields';
import { FilledByAssistant } from '@/components/ai/filled-by-assistant';
import { Fab } from '@/components/ui/fab';
import { PullToRefresh, useDownloadFanfare, useToastWithUndo } from '@/components/ui/hooks';
import { ScrollToTop } from '@/components/ui/scroll-to-top';
import { GridIcon, Plus, PenWriting, Trash } from '@/components/ui/icons/nucleo';
import { LeaseParcelsModal, type LeaseParcelsTarget } from './LeaseParcelsModal';
import { useDateFormat } from '@/lib/i18n/use-date-format';
import { useWriteKey } from '@/lib/hooks/use-write-key';
import { contractNotes } from '@/lib/arenda/contract-check';
import { dayKeyInTz, FARM_TIME_ZONE } from '@/lib/calendar-day-key';

interface LeaseRow {
    id: string;
    parcelId: string;
    lessorName: string;
    lessorEik: string | null;
    kind: 'ARENDA' | 'NAEM';
    rentAmount: string | number | null;
    rentUnit: string | null;
    startDate: string | null;
    endDate: string | null;
    documentRef: string | null;
    officeRegistered: boolean;
    entryNumber: string | null;
    entryDate: string | null;
    notes: string | null;
    /** Its rent is paid out per person on «Рента за година» (#3636). */
    paidPerPerson: boolean;
    parcel: {
        id: string;
        name: string;
        areaHa: string | number | null;
        location: { id: string; name: string };
    };
}

interface ParcelOption {
    id: string;
    name: string;
    locationId: string;
    locationName: string;
}

// The lease field set lives in the shared <LeaseFormFields>; the Rent modal
// adds only `parcelId` (a lease is parcel-bound and the modal picks it).
type FormState = LeaseFormState & { parcelId: string };
const EMPTY_FORM: FormState = { ...EMPTY_LEASE_FORM, parcelId: '' };

/** The fields of a lease that were said to the assistant, and only those (#3891). */
function saidLease(values: FormStartValues): Partial<LeaseFormState> {
    const kind = startText(values, 'kind');
    return onlySaid<LeaseFormState>({
        lessorName: startText(values, 'lessorName'),
        lessorEik: startText(values, 'lessorEik'),
        kind: kind === 'ARENDA' || kind === 'NAEM' ? kind : undefined,
        rentAmount: startText(values, 'rentAmount'),
        rentUnit: startText(values, 'rentUnit'),
        startDate: startDay(values, 'startDate'),
        endDate: startDay(values, 'endDate'),
        documentRef: startText(values, 'documentRef'),
        notes: startText(values, 'notes'),
    });
}

export function RentClient({
    tenantSlug,
    permissions,
    art70 = false,
}: {
    tenantSlug: string;
    permissions: { canWrite: boolean };
    /** «Заявление по чл. 70» (#3636): the server's reading of `arenda.art70`. */
    art70?: boolean;
}) {
    const { formatDate } = useDateFormat();
    const t = useTranslations('ag.rent');
    const tl = useTranslations('ag.lease');
    const tc = useTranslations('common');
    const { num, unit } = useRentFormat();
    const buildUrl = useTenantApiUrl();
    const canExport = usePermissions().reports.export;
    const fanfare = useDownloadFanfare();
    const writeKey = useWriteKey();
    const tenantHref = useTenantHref();
    const triggerUndoToast = useToastWithUndo();

    const locationId = useSearchParams().get('locationId') ?? undefined;
    const scope = locationId ? `?locationId=${locationId}` : '';

    const leasesQ = useTenantSWR<{ leases: LeaseRow[] }>(`/leases${scope}`);
    const parcelsQ = useTenantSWR<{ parcels: ParcelOption[] }>('/leases/parcel-options');
    // Lifted the rent-roll SWR up from RentRollCard so every lease mutation
    // (save / undo-commit / pull-to-refresh) revalidates the KPI card too —
    // otherwise the card stays stale (and the first-lease card never appears).
    const rentRollQ = useTenantSWR<RentRollData>(`/reports/rent-roll${scope}`);
    const leases = useMemo(() => leasesQ.data?.leases ?? [], [leasesQ.data]);
    const parcelOptions = useMemo(() => parcelsQ.data?.parcels ?? [], [parcelsQ.data]);

    // The location name for the deep-linked filter chip. Read from the parcel
    // catalogue (already fetched, tenant-wide) rather than `leases[0]` — off a
    // row it disappears exactly when the location has no leases, which is when
    // the chip matters most.
    const locationName = locationId
        ? parcelOptions.find((p) => p.locationId === locationId)?.locationName
        : undefined;

    // „Неплатени" — narrow the register to lessors who still have outstanding
    // rent this season. Keyed by (lessor × unit) because the roll books each
    // unit separately: a lessor can be settled in лв but not in кг.
    const [unpaidOnly, setUnpaidOnly] = useState(false);
    const unpaidKeys = useMemo(() => {
        const set = new Set<string>();
        for (const row of rentRollQ.data?.byLessor ?? []) {
            if (row.outstanding > 0) set.add(`${row.lessorName}|${row.rentUnit ?? ''}`);
        }
        return set;
    }, [rentRollQ.data]);
    const visibleLeases = useMemo(
        () => (unpaidOnly ? leases.filter((l) => unpaidKeys.has(`${l.lessorName}|${l.rentUnit ?? ''}`)) : leases),
        [unpaidOnly, leases, unpaidKeys],
    );

    const [showModal, setShowModal] = useState(false);
    // «Парцели по договора» (#3636): which register parcels the lease covers.
    const [parcelsFor, setParcelsFor] = useState<LeaseParcelsTarget | null>(null);
    const [editingId, setEditingId] = useState<string | null>(null);
    const [form, setForm] = useState<FormState>(EMPTY_FORM);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const set = <K extends keyof FormState>(k: K, v: FormState[K]) =>
        setForm((f) => ({ ...f, [k]: v }));

    const [filled, setFilled] = useState(false);
    /** A payment the assistant was told of, for the lease that is open (#3891). */
    const [saidPayment, setSaidPayment] = useState<{ amount?: string; season?: string } | null>(null);

    const openCreate = () => {
        setFilled(false);
        setSaidPayment(null);
        setEditingId(null);
        setForm(EMPTY_FORM);
        setError(null);
        setShowModal(true);
    };
    const openEdit = (l: LeaseRow) => {
        setFilled(false);
        setSaidPayment(null);
        setEditingId(l.id);
        setForm({ ...leaseToForm(l), parcelId: l.parcelId });
        setError(null);
        setShowModal(true);
    };

    // What the assistant left for this page: a new lease, or a correction
    // (#3891). Taken over into the form once, so that a list that reloads
    // afterwards never writes over what the person has typed since.
    const { start: leaseStart, done: forgetStart } = useFormStart('lease', permissions.canWrite);
    const startLease = useStartRecord<LeaseRow>({
        id: leaseStart?.record?.id,
        rows: leases,
        url: () => buildUrl('/leases'),
        inside: 'leases',
        onMissing: forgetStart,
    });
    useFillOnce(
        leaseStart,
        leaseStart?.record === undefined || startLease !== null,
        (leaseStart) => {
            const said = saidLease(leaseStart.values);
            setEditingId(startLease?.id ?? null);
            setForm(
                startLease
                    ? { ...leaseToForm(startLease), parcelId: startLease.parcelId, ...said }
                    : { ...EMPTY_FORM, parcelId: startRecordId(leaseStart.values, 'chosenParcel') ?? '', ...said },
            );
            setError(null);
            setFilled(true);
            setSaidPayment(null);
            setShowModal(true);
        },
        forgetStart,
    );

    // A payment is written in its lease, below the lease's own fields.
    const { start: paymentStart, done: forgetPayment } = useFormStart('rent_payment', permissions.canWrite);
    const paidLease = useStartRecord<LeaseRow>({
        id: startRecordId(paymentStart?.values, 'chosenLease'),
        rows: leases,
        url: () => buildUrl('/leases'),
        inside: 'leases',
        onMissing: forgetPayment,
    });
    useFillOnce(
        paymentStart,
        paidLease !== null,
        (paymentStart) => {
            if (paidLease === null) return;
            setEditingId(paidLease.id);
            setForm({ ...leaseToForm(paidLease), parcelId: paidLease.parcelId });
            setSaidPayment({
                amount: startText(paymentStart.values, 'amountPaid'),
                season: startText(paymentStart.values, 'seasonYear'),
            });
            setError(null);
            setFilled(false);
            setShowModal(true);
        },
        forgetPayment,
    );

    const parcelComboOptions: ComboboxOption<ParcelOption>[] = useMemo(
        () =>
            // While a location filter is active, only its parcels are
            // selectable — creating a lease on an unrelated parcel from a
            // location-scoped view would silently leave the view.
            parcelOptions
                .filter((p) => !locationId || p.locationId === locationId)
                .map((p) => ({
                label: p.name,
                value: p.id,
                meta: p,
            })),
        [parcelOptions, locationId],
    );
    const selectedParcel = parcelComboOptions.find((o) => o.value === form.parcelId) ?? null;
    const selectedParcelName = parcelOptions.find((p) => p.id === form.parcelId)?.name ?? '';

    const save = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!form.parcelId) {
            setError(t('parcelRequired'));
            return;
        }
        const invalid = validateLeaseForm(form);
        if (invalid) {
            setError(tl(invalid));
            return;
        }
        const body = leaseFormToBody(form);
        setBusy(true);
        setError(null);
        try {
            if (editingId) await apiPatch(buildUrl(`/leases/${editingId}`), body);
            else await writeKey.post(buildUrl('/leases'), { ...body, parcelId: form.parcelId });
            setShowModal(false);
            await Promise.all([leasesQ.mutate(), rentRollQ.mutate()]);
        } catch (err) {
            setError(err instanceof Error ? err.message : tl('saveFailed'));
        } finally {
            setBusy(false);
        }
    };

    const remove = (l: LeaseRow) => {
        if (!permissions.canWrite) return;
        // Epic 67 — optimistic remove + 5s undo window; the DELETE only fires
        // if the user doesn't hit Undo. SWR's `mutate` is referentially stable
        // and its functional updater sees the CURRENT cache, so this stays
        // correct even though the column cells that call it are memoised.
        let snapshot: LeaseRow[] = [];
        void leasesQ.mutate(
            (cur) => {
                snapshot = cur?.leases ?? [];
                return { leases: snapshot.filter((x) => x.id !== l.id) };
            },
            { revalidate: false },
        );
        const restore = () => {
            void leasesQ.mutate({ leases: snapshot }, { revalidate: false });
        };
        triggerUndoToast({
            action: () => apiDelete(buildUrl(`/leases/${l.id}`)),
            undoAction: restore,
            onCommit: () => {
                void leasesQ.mutate();
                void rentRollQ.mutate();
            },
            onError: restore,
            message: t('leaseRemoved'),
            undoMessage: t('undo'),
        });
    };

    const kindLabel = (k: 'ARENDA' | 'NAEM') => (k === 'ARENDA' ? tl('kindArenda') : tl('kindNaem'));
    const rentLabel = (l: LeaseRow) =>
        l.rentAmount != null ? `${num(l.rentAmount)} ${unit(l.rentUnit)}`.trim() : '—';
    const termLabel = (l: LeaseRow) => {
        const s = l.startDate ? formatDate(l.startDate) : null;
        const e = l.endDate ? formatDate(l.endDate) : null;
        if (s && e) return `${s} – ${e}`;
        if (e) return `→ ${e}`;
        if (s) return `${s} →`;
        return '—';
    };
    /** What the law says of the term. Not the entry: most contracts here have none typed. */
    const termNotes = (l: LeaseRow) => contractNotes(
        { kind: l.kind, startsOn: l.startDate?.slice(0, 10) ?? null, endsOn: l.endDate?.slice(0, 10) ?? null, entered: true },
        dayKeyInTz(new Date(), FARM_TIME_ZONE),
    ).map((note) => t(note === 'SHORT_ARENDA' ? 'termShortArenda' : 'termEndsBefore31May'));
    const statusBadge = (l: LeaseRow) => {
        if (!l.endDate) return <StatusBadge variant="success">{t('statusActive')}</StatusBadge>;
        const d = daysUntil(l.endDate);
        // One shared clock: the tier + tone come from lease-expiry so this badge
        // and the card's expiring list are identical functions of daysLeft.
        const tier = leaseExpiryTier(d);
        if (tier === 'expired') return <StatusBadge variant="neutral">{t('statusExpired')}</StatusBadge>;
        if (tier === 'ok') return <StatusBadge variant="success">{t('statusActive')}</StatusBadge>;
        return (
            <StatusBadge variant={LEASE_EXPIRY_TONE[tier]}>
                {t('statusExpiring', { days: d })}
            </StatusBadge>
        );
    };

    const columns = useMemo(
        () =>
            createColumns<LeaseRow>([
                {
                    accessorKey: 'lessorName',
                    header: t('colLessor'),
                    cell: ({ row }) => (
                        <span className="font-medium text-content-emphasis">{row.original.lessorName}</span>
                    ),
                    meta: { mobileCard: { slot: 'title' } },
                },
                {
                    id: 'parcel',
                    header: t('colParcel'),
                    cell: ({ row }) => (
                        <span className="text-content-muted">
                            {row.original.parcel.name}
                            <span className="text-content-subtle"> · {row.original.parcel.location.name}</span>
                        </span>
                    ),
                    meta: { mobileCard: { slot: 'meta', label: t('colParcel') } },
                },
                {
                    id: 'kind',
                    header: t('colKind'),
                    cell: ({ row }) => kindLabel(row.original.kind),
                    meta: { mobileCard: { slot: 'meta', label: t('colKind') } },
                },
                {
                    id: 'rent',
                    header: t('colRent'),
                    cell: ({ row }) => <span className="tabular-nums">{rentLabel(row.original)}</span>,
                    meta: { mobileCard: { slot: 'meta', label: t('colRent') } },
                },
                {
                    id: 'term',
                    header: t('colTerm'),
                    cell: ({ row }) => (
                        <span className="tabular-nums">
                            {termLabel(row.original)}
                            {termNotes(row.original).map((note) => (
                                <span key={note} className="block text-xs text-content-warning">{note}</span>
                            ))}
                        </span>
                    ),
                    meta: { mobileCard: { slot: 'meta', label: t('colTerm') } },
                },
                {
                    id: 'status',
                    header: t('colStatus'),
                    cell: ({ row }) => statusBadge(row.original),
                    meta: { mobileCard: { slot: 'status', label: t('colStatus') } },
                },
                {
                    id: 'documentRef',
                    header: tl('documentRef'),
                    accessorFn: (l: LeaseRow) => l.documentRef || '—',
                    meta: { mobileCard: { slot: 'meta', label: tl('documentRef') } },
                },
                {
                    id: 'officeRegistered',
                    header: t('colOffice'),
                    accessorFn: (l: LeaseRow) => (l.officeRegistered ? t('officeYes') : '—'),
                    meta: { mobileCard: { slot: 'meta', label: t('colOffice') } },
                },
                {
                    id: 'actions',
                    header: '',
                    // Read-only members get no row actions (the server asserts
                    // too — this just stops offering what would be refused).
                    cell: ({ row }) => (permissions.canWrite ? (
                        <div className="flex items-center justify-end gap-tight">
                            <button
                                type="button"
                                onClick={(e) => {
                                    e.stopPropagation();
                                    setParcelsFor(row.original);
                                }}
                                aria-label={t('parcelsAction')}
                                className="text-content-subtle hover:text-content-default"
                            >
                                <GridIcon className="size-4" aria-hidden="true" />
                            </button>
                            <button
                                type="button"
                                onClick={(e) => {
                                    e.stopPropagation();
                                    openEdit(row.original);
                                }}
                                aria-label={tc('edit')}
                                className="text-content-subtle hover:text-content-default"
                            >
                                <PenWriting className="size-4" aria-hidden="true" />
                            </button>
                            <button
                                type="button"
                                onClick={(e) => {
                                    e.stopPropagation();
                                    remove(row.original);
                                }}
                                aria-label={tc('delete')}
                                className="text-content-subtle hover:text-content-error"
                            >
                                <Trash className="size-4" aria-hidden="true" />
                            </button>
                        </div>
                    ) : null),
                    meta: { mobileCard: { slot: 'actions' } },
                },
            ]),
        // eslint-disable-next-line react-hooks/exhaustive-deps -- read 2026-10-17 for #1730: `error` matches in this body only as a Tailwind token (`text-content-error`), not as the state variable. No state value is omitted (#2033)
        [t, tc, tl, num, unit, permissions.canWrite],
    );

    // Gear-toggleable columns — documentRef (Договор №) is off by default;
    // most operators scan by owner/parcel, not contract number.
    const { columnVisibility, setColumnVisibility, orderColumns, dropdown: columnsDropdown } =
        useColumnsDropdown({
            storageKey: 'inflect:col-vis:rent',
            columns: [
                { id: 'lessorName', label: t('colLessor') },
                { id: 'parcel', label: t('colParcel') },
                { id: 'kind', label: tl('kind') },
                { id: 'rent', label: tl('rent') },
                { id: 'term', label: t('colTerm') },
                { id: 'documentRef', label: tl('documentRef'), defaultVisible: false },
                { id: 'officeRegistered', label: t('colOffice'), defaultVisible: false },
                { id: 'status', label: t('colStatus') },
            ],
        });

    return (
        <ListPageShell className="gap-section">
            <ListPageShell.Header>
                <div className="flex items-center justify-between">
                    <div>
                        <PageBreadcrumbs
                            items={[
                                { label: t('bcDashboard'), href: `/t/${tenantSlug}/dashboard` },
                                { label: t('title') },
                            ]}
                            className="mb-1"
                        />
                        <Explained title={<Heading level={1}>{t('title')}</Heading>} name={t('title')}>
                            {t('description')}
                        </Explained>
                        {rentRollQ.data?.truncated ? (
                            <p className="mt-1 text-sm text-content-warning" id="rent-truncated-hint">
                                {t('truncatedHint', { count: num(rentRollQ.data.leaseCap) })}
                            </p>
                        ) : null}
                        {locationId ? (
                            <p className="mt-1 text-sm text-content-muted">
                                {locationName ? t('filteredTo', { location: locationName }) : null}{' '}
                                <a href={tenantHref('/rent')} className="text-content-link hover:underline">
                                    {t('clearFilter')}
                                </a>
                            </p>
                        ) : null}
                    </div>
                    <div className="flex items-center gap-tight">
                        <Button
                            variant={unpaidOnly ? 'primary' : 'secondary'}
                            size="sm"
                            onClick={() => setUnpaidOnly((v) => !v)}
                            id="rent-unpaid-filter"
                            aria-pressed={unpaidOnly}
                        >
                            {t('unpaidFilter')}
                        </Button>
                        {columnsDropdown}
                        {/* Each owner's rent for a season, from the register (#3636). */}
                        <a
                            href={tenantHref('/rent/year')}
                            className={buttonVariants({ variant: 'secondary', size: 'sm' })}
                            id="rent-year-link"
                        >
                            {t('yearLink')}
                        </a>
                        {art70 ? (
                            <a
                                href={tenantHref('/rent/art70')}
                                className={buttonVariants({ variant: 'secondary', size: 'sm' })}
                                id="rent-art70-link"
                            >
                                {t('art70Link')}
                            </a>
                        ) : null}
                        {/* What the farm has recorded for its yearly registration (#4110). */}
                        {canExport ? (
                            <UpgradeGate feature="PDF_EXPORTS">
                                <a
                                    href={buildUrl('/arenda/registration/pdf')}
                                    onClick={fanfare}
                                    className={buttonVariants({ variant: 'secondary', size: 'sm' })}
                                    id="rent-registration-link"
                                >
                                    {t('registrationLink')}
                                </a>
                            </UpgradeGate>
                        ) : null}
                        {/* The owners and heirs register (#3636). */}
                        <a
                            href={tenantHref('/rent/owners')}
                            className={buttonVariants({ variant: 'secondary', size: 'sm' })}
                            id="rent-owners-link"
                        >
                            {t('ownersLink')}
                        </a>
                        {permissions.canWrite ? (
                            <Button variant="primary" size="sm" icon={<Plus />} onClick={openCreate}>
                                {tl('lease')}
                            </Button>
                        ) : null}
                    </div>
                </div>
            </ListPageShell.Header>

            <ListPageShell.Body>
                <div className="flex h-full min-h-0 flex-col gap-section">
                    {/* Summary stays anchored (shrink-0); the table body scrolls
                        beneath it via fillBody in the bounded flex column. */}
                    <div className="shrink-0">
                        <RentRollCard
                            locationId={locationId}
                            data={rentRollQ.data}
                            hasLeases={leases.length > 0}
                        />
                    </div>
                    <DataTable
                        fillBody
                        mobileFallback="card"
                        data-testid="rent-table"
                        data={visibleLeases}
                        columns={orderColumns(columns)}
                        columnVisibility={columnVisibility}
                        onColumnVisibilityChange={setColumnVisibility}
                        loading={leasesQ.isLoading && !leasesQ.data}
                        getRowId={(l) => l.id}
                        onRowClick={permissions.canWrite ? (row) => openEdit(row.original) : undefined}
                        emptyState={(
                            <EmptyState
                                size="sm"
                                variant="no-records"
                                title={t('emptyTitle')}
                                description={t('emptyDesc')}
                                primaryAction={permissions.canWrite ? { label: tl('lease'), onClick: openCreate } : undefined}
                            />
                        )}
                    />
                </div>
            </ListPageShell.Body>

            {parcelsFor ? (
                <LeaseParcelsModal
                    lease={parcelsFor}
                    // Which парцели a contract lists decides whether it is paid per person.
                    onSaved={() => {
                        void leasesQ.mutate();
                        void rentRollQ.mutate();
                    }}
                    onClose={() => setParcelsFor(null)}
                />
            ) : null}
            <Modal
                showModal={showModal}
                setShowModal={setShowModal}
                size="md"
                title={editingId ? t('modalEditTitle') : t('modalCreateTitle')}
            >
                <Modal.Header
                    title={editingId ? t('modalEditTitle') : t('modalCreateTitle')}
                    description={t('modalDescription')}
                />
                <Modal.Form id="lease-form" onSubmit={save}>
                    <Modal.Body>
                        <FilledByAssistant shown={filled} />
                        {error ? (
                            <div
                                role="alert"
                                className="mb-4 rounded-lg border border-border-error bg-bg-error px-3 py-2 text-sm text-content-error"
                            >
                                {error}
                            </div>
                        ) : null}
                        <div className="space-y-default">
                            <FormField label={t('fieldParcel')} required>
                                {editingId ? (
                                    // Parcel is fixed once a lease exists (a lease belongs
                                    // to its parcel) — show it read-only.
                                    <Input value={selectedParcelName} disabled />
                                ) : (
                                    <Combobox<false, ParcelOption>
                                        selected={selectedParcel}
                                        setSelected={(o) => set('parcelId', o?.value ?? '')}
                                        // undefined while the options are still loading → the
                                        // Combobox shows a spinner instead of a premature "No matches".
                                        options={parcelsQ.data ? parcelComboOptions : undefined}
                                        loading={parcelsQ.isLoading}
                                        placeholder={t('parcelPlaceholder')}
                                        searchPlaceholder={t('parcelSearchPlaceholder')}
                                        optionDescription={(o) => o.meta?.locationName ?? ''}
                                        matchTriggerWidth
                                    />
                                )}
                            </FormField>
                            <LeaseFormFields
                                form={form}
                                setField={(k, v) => set(k, v as FormState[typeof k])}
                            />
                            {/* Settlement log — only for a saved lease (a payment
                                needs something to settle against). Revalidates the
                                roll so paid/outstanding stay live. */}
                            {editingId ? (
                                <LeasePaymentsPanel
                                    key={saidPayment ? 'said' : 'own'}
                                    starting={saidPayment ?? undefined}
                                    leaseId={editingId}
                                    rentUnit={form.rentUnit || null}
                                    canWrite={permissions.canWrite}
                                    paidPerPerson={leases.find((l) => l.id === editingId)?.paidPerPerson}
                                    onChanged={() => { void rentRollQ.mutate(); }}
                                />
                            ) : null}
                            {/* The cost register's view of the same money.
                                A SEPARATE panel from the settlement log
                                above, deliberately: a LeasePayment settles
                                the lease's own obligation (it is what the
                                rent roll reads for paid/outstanding), while
                                a CostEntry(RENT) carries the supplier and
                                the invoice. One list would imply one record
                                and invite someone to sum them, which would
                                double the rent. */}
                            {editingId ? (
                                <DomainCostEntriesPanel
                                    link="leaseId"
                                    id={editingId}
                                    titleKey="leasePanelTitle"
                                    emptyKey="leasePanelEmpty"
                                    noteKey="leasePanelNote"
                                    registerHref="/grain/costs?category=RENT"
                                />
                            ) : null}
                        </div>
                    </Modal.Body>
                    <Modal.Actions>
                        <Button variant="secondary" size="sm" type="button" onClick={() => setShowModal(false)}>
                            {tc('cancel')}
                        </Button>
                        <Button variant="primary" size="sm" type="submit" loading={busy} disabled={busy}>
                            {editingId ? tc('save') : t('createLease')}
                        </Button>
                    </Modal.Actions>
                </Modal.Form>
            </Modal>

            <PullToRefresh onRefresh={() => Promise.all([leasesQ.mutate(), rentRollQ.mutate()])} />
            <ScrollToTop />
            {permissions.canWrite ? (
                <Fab onClick={openCreate} label={tl('lease')} icon={<Plus aria-hidden className="h-6 w-6" />} />
            ) : null}
        </ListPageShell>
    );
}

export default RentClient;
