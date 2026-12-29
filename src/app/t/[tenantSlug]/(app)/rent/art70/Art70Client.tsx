'use client';

/**
 * «Заявление по чл. 70» (#3636; owner, 2026-12-28): the approved form for one
 * землище and one farming year, filled from the «Аренда» register.
 *
 * Everything the paper leaves empty is said here BEFORE the download, so those
 * lists are plain text and never folded behind «ⓘ». Taking part is the
 * farmer's own statement under чл. 313 НК: no парцел is marked for them, and
 * there is no download until each one is.
 *
 * Not on the SWR disk cache: the lessors' names are third parties'.
 */
import { useMemo, useState } from 'react';
import { useTranslations } from 'next-intl';
import { PageBreadcrumbs } from '@/components/layout/PageBreadcrumbs';
import { Explained } from '@/components/ui/explained';
import { DataTable, createColumns } from '@/components/ui/table';
import { Button } from '@/components/ui/button';
import { cardVariants } from '@/components/ui/card-variants';
import { Combobox, type ComboboxOption } from '@/components/ui/combobox';
import { EmptyState } from '@/components/ui/empty-state';
import { FormField } from '@/components/ui/form-field';
import { FileContent, Lock } from '@/components/ui/icons/nucleo';
import { InlineNotice } from '@/components/ui/inline-notice';
import { ToggleGroup } from '@/components/ui/toggle-group';
import { useDownloadFanfare } from '@/components/ui/hooks';
import { Heading } from '@/components/ui/typography';
import { useRentFormat } from '@/lib/agro/use-rent-format';
import { parseApiError } from '@/lib/api-client';
import {
    ART70_CHOICES, farmingYearLabel, upcomingFarmingYear,
    type Art70Choice, type Art70Contract, type Art70Data, type Art70Gap, type Art70GapReason, type Art70Property,
} from '@/lib/arenda/art70';
import { farmToday } from '@/lib/calendar-day-key';
import { cn } from '@/lib/cn';
import { hasFeature } from '@/lib/entitlements';
import { useTenantSWR } from '@/lib/hooks/use-tenant-swr';
import { parseContentDispositionFilename } from '@/lib/http/content-disposition';
import { useDateFormat } from '@/lib/i18n/use-date-format';
import { usePermissions, useTenantApiUrl, useTenantContext, useTenantHref } from '@/lib/tenant-context-provider';

const UNLINKED_SHOWN = 20;
const UNCONTRACTED_SHOWN = 60;

const CHOICE_KEY = { WISH: 'choiceWish', NOT_WISH: 'choiceNotWish', LEAVE_OUT: 'choiceLeaveOut' } as const satisfies Record<Art70Choice, string>;
const GAP_KEY = {
    NO_AREA: 'gapNoArea',
    NO_CONTRACT_NUMBER: 'gapNoContractNumber',
    NO_START: 'gapNoStart',
    NO_END: 'gapNoEnd',
    PART_OF_YEAR: 'gapPartOfYear',
    SEVERAL_CONTRACTS: 'gapSeveral',
    NOT_REGISTERED: 'gapNotRegistered',
    NO_ENTRY: 'gapNoEntry',
    NO_LAND_USE: 'gapNoLandUse',
    PASTURE: 'gapPasture',
} as const satisfies Record<Art70GapReason, string>;

export function Art70Client() {
    const t = useTranslations('ag.art70');
    const tr = useTranslations('ag.rent');
    const tl = useTranslations('ag.lease');
    const { area } = useRentFormat();
    const { formatDate } = useDateFormat();
    const tenantHref = useTenantHref();
    const apiUrl = useTenantApiUrl();
    const { plan } = useTenantContext();
    const canExport = usePermissions().reports.export;
    const fanfare = useDownloadFanfare();

    const upcoming = upcomingFarmingYear(farmToday());
    const [year, setYear] = useState(upcoming);
    const [chosenEkatte, setChosenEkatte] = useState<string | null>(null);
    const [choices, setChoices] = useState<Readonly<Record<string, Art70Choice>>>({});
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const { data: loaded, error: loadError, mutate } = useTenantSWR<Art70Data>(`/arenda/art70?year=${year}`);
    // The previous answer stays while the next loads: another year's contracts are not this one's.
    const data = loaded?.farmingYear === year ? loaded : undefined;
    const settlement = data?.settlements.find((s) => s.ekatte === chosenEkatte) ?? data?.settlements[0];
    const properties = useMemo(() => settlement?.properties ?? [], [settlement]);

    const unsaid = properties.filter((p) => !choices[p.propertyId]).length;
    const nothing = properties.length > 0 && properties.every((p) => choices[p.propertyId] === 'LEAVE_OUT');

    const yearOptions: ComboboxOption[] = useMemo(
        () => [upcoming, upcoming - 1, upcoming - 2].map((y) => ({ value: String(y), label: farmingYearLabel(y) })),
        [upcoming],
    );
    const settlementOptions: ComboboxOption[] = useMemo(
        () => (data?.settlements ?? []).map((s) => ({
            value: s.ekatte,
            label: t('settlementOption', { name: s.name ?? t('settlementUnknown', { ekatte: s.ekatte }), count: s.properties.length }),
        })),
        [data?.settlements, t],
    );

    const columns = useMemo(() => {
        const contractText = (c: Art70Contract) => {
            const kind = c.kind === 'ARENDA' ? tl('kindArenda') : tl('kindNaem');
            return c.number
                ? t('contractLine', { kind, number: c.number, lessor: c.lessorName })
                : t('contractLineNoNumber', { kind, lessor: c.lessorName });
        };
        const day = (d: string | null) => (d ? formatDate(d) : t('unknownDay'));
        const gapText = (g: Art70Gap, several: boolean) => {
            const gap = t(GAP_KEY[g.reason]);
            return several && g.lessorName ? t('gapOf', { gap, lessor: g.lessorName }) : gap;
        };
        return createColumns<Art70Property>([
            {
                id: 'parcel',
                header: t('colParcel'),
                cell: ({ row }) => <span className="font-medium tabular-nums">{row.original.cadastralId}</span>,
                meta: { mobileCard: { slot: 'title' } },
            },
            {
                id: 'area',
                header: t('colArea'),
                cell: ({ row }) => (
                    <span className="tabular-nums">{row.original.areaDca == null ? t('noGaps') : area(row.original.areaDca)}</span>
                ),
                meta: { mobileCard: { slot: 'meta', label: t('colArea') } },
            },
            {
                id: 'landUse',
                header: t('colLandUse'),
                cell: ({ row }) => row.original.landUse ?? t('noGaps'),
                meta: { mobileCard: { slot: 'meta', label: t('colLandUse') } },
            },
            {
                id: 'contract',
                header: t('colContract'),
                cell: ({ row }) => (
                    <span className="block space-y-tight">
                        {row.original.contracts.map((c) => (
                            <span key={c.leaseId} className="block">
                                {contractText(c)}
                                <span className="block text-xs text-content-muted tabular-nums">
                                    {t('term', { from: day(c.startsOn), to: day(c.endsOn) })}
                                </span>
                            </span>
                        ))}
                    </span>
                ),
                meta: { mobileCard: { slot: 'meta', label: t('colContract') } },
            },
            {
                id: 'gaps',
                header: t('colGaps'),
                cell: ({ row }) =>
                    row.original.gaps.length === 0 ? (
                        <span className="text-content-muted">{t('noGaps')}</span>
                    ) : (
                        <span className="block text-content-warning">
                            {row.original.gaps.map((g, i) => (
                                <span key={`${g.reason}-${i}`} className="block">{gapText(g, row.original.contracts.length > 1)}</span>
                            ))}
                        </span>
                    ),
                meta: { mobileCard: { slot: 'meta', label: t('colGaps') } },
            },
            {
                id: 'choice',
                header: t('colChoice'),
                cell: ({ row }) => (
                    <ToggleGroup
                        size="sm"
                        layout={false}
                        className="flex-wrap"
                        optionClassName="normal-case whitespace-nowrap"
                        ariaLabel={t('choiceFor', { parcel: row.original.cadastralId })}
                        options={ART70_CHOICES.map((c) => ({ value: c, label: t(CHOICE_KEY[c]) }))}
                        selected={choices[row.original.propertyId] ?? null}
                        selectAction={(c) => setChoices((s) => ({ ...s, [row.original.propertyId]: c as Art70Choice }))}
                    />
                ),
                meta: { mobileCard: { slot: 'meta', label: t('colChoice') } },
            },
        ]);
    }, [t, tl, area, formatDate, choices]);

    const markAll = (choice: Art70Choice) =>
        setChoices((s) => ({ ...s, ...Object.fromEntries(properties.map((p) => [p.propertyId, choice])) }));

    // The same rule as <UpgradeGate>: no plan means nothing is gated.
    const pdfAllowed = !plan || hasFeature(plan, 'PDF_EXPORTS');

    const download = async () => {
        if (!settlement) return;
        setBusy(true);
        setError(null);
        try {
            const res = await fetch(apiUrl('/arenda/art70/pdf'), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    farmingYear: year,
                    ekatte: settlement.ekatte,
                    choices: properties.map((p) => ({ propertyId: p.propertyId, choice: choices[p.propertyId] })),
                }),
            });
            if (!res.ok) {
                const refusal = await parseApiError(res);
                setError(refusal.message ?? t('downloadFailed'));
                if (refusal.code === 'ART70_REGISTER_CHANGED') void mutate();
                return;
            }
            const url = URL.createObjectURL(await res.blob());
            const link = document.createElement('a');
            link.href = url;
            link.download = parseContentDispositionFilename(res.headers.get('Content-Disposition')) ?? 'zaiavlenie-chl70.pdf';
            document.body.appendChild(link);
            link.click();
            link.remove();
            URL.revokeObjectURL(url);
            fanfare();
        } catch {
            setError(t('downloadFailed'));
        } finally {
            setBusy(false);
        }
    };

    return (
        <div className="space-y-section">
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
                </div>
            </div>

            <div className="grid gap-default sm:grid-cols-2">
                <FormField label={t('year')}>
                    <Combobox
                        id="art70-year"
                        options={yearOptions}
                        selected={yearOptions.find((o) => o.value === String(year)) ?? null}
                        setSelected={(o) => {
                            if (!o || Number(o.value) === year) return;
                            // A choice is about one year's contracts.
                            setYear(Number(o.value));
                            setChoices({});
                            setError(null);
                        }}
                    />
                </FormField>
                <FormField label={t('settlement')}>
                    <Combobox
                        id="art70-settlement"
                        options={settlementOptions}
                        selected={settlementOptions.find((o) => o.value === settlement?.ekatte) ?? null}
                        setSelected={(o) => {
                            setChosenEkatte(o?.value ?? null);
                            setError(null);
                        }}
                    />
                </FormField>
            </div>

            {loadError ? <InlineNotice variant="error">{t('loadFailed')}</InlineNotice> : null}
            {data?.truncated ? (
                <InlineNotice variant="warning">{t('truncated', { count: data.leaseCap })}</InlineNotice>
            ) : null}

            <section className={cn(cardVariants(), 'space-y-tight')} id="art70-before">
                <Heading level={2}>{t('beforeTitle')}</Heading>
                <ul className="list-disc space-y-tight pl-5 text-sm">
                    <li>{t('beforeDeadline', { year })}</li>
                    <li>{t('beforeRegistered', { year })}</li>
                    <li>{t('beforeDebtors')}</li>
                    <li>{t('beforePasture')}</li>
                    <li>{t('beforeOwned')}</li>
                </ul>
            </section>

            {data && settlement ? <LeftEmpty applicant={data.applicant} settlement={settlement} /> : null}

            {data && data.contractsWithoutProperties.length > 0 ? (
                <section className={cn(cardVariants(), 'space-y-tight')} id="art70-unlinked">
                    <Heading level={2}>{t('unlinkedTitle')}</Heading>
                    <p className="text-sm">{t('unlinkedBody')}</p>
                    <ul className="list-disc space-y-tight pl-5 text-sm">
                        {data.contractsWithoutProperties.slice(0, UNLINKED_SHOWN).map((c) => (
                            <li key={c.leaseId}>{t('unlinkedItem', { lessor: c.lessorName, parcel: c.parcelName })}</li>
                        ))}
                        {data.contractsWithoutProperties.length > UNLINKED_SHOWN ? (
                            <li>{t('unlinkedMore', { count: data.contractsWithoutProperties.length - UNLINKED_SHOWN })}</li>
                        ) : null}
                    </ul>
                </section>
            ) : null}

            {data && data.propertiesWithoutContract.length > 0 ? (
                <section className={cn(cardVariants(), 'space-y-tight')} id="art70-uncontracted">
                    <Heading level={2}>{t('uncontractedTitle')}</Heading>
                    <p className="text-sm">{t('uncontractedBody')}</p>
                    <p className="text-sm tabular-nums">
                        {data.propertiesWithoutContract.slice(0, UNCONTRACTED_SHOWN).join(', ')}
                        {data.propertiesWithoutContract.length > UNCONTRACTED_SHOWN
                            ? ` ${t('unlinkedMore', { count: data.propertiesWithoutContract.length - UNCONTRACTED_SHOWN })}`
                            : null}
                    </p>
                </section>
            ) : null}

            <section className="space-y-default">
                {properties.length > 0 ? (
                    <div className="flex flex-wrap items-center justify-between gap-compact">
                        <p className="min-w-0 grow basis-64 text-sm">{t('choiceHint')}</p>
                        <div className="flex flex-wrap gap-tight">
                            <Button variant="secondary" size="sm" id="art70-all-wish" onClick={() => markAll('WISH')}>{t('allWish')}</Button>
                            <Button variant="secondary" size="sm" id="art70-all-not-wish" onClick={() => markAll('NOT_WISH')}>{t('allNotWish')}</Button>
                        </div>
                    </div>
                ) : null}
                {settlement?.landUsePending ? (
                    <InlineNotice variant="info" id="art70-land-use-pending">
                        <div className="flex flex-wrap items-center justify-between gap-compact">
                            <span>{t('landUsePending')}</span>
                            <Button variant="secondary" size="sm" onClick={() => void mutate()}>{t('landUseRetry')}</Button>
                        </div>
                    </InlineNotice>
                ) : null}
                <DataTable
                    mobileFallback="card"
                    data-testid="art70-table"
                    data={properties}
                    columns={columns}
                    getRowId={(p) => p.propertyId}
                    selectionEnabled={false}
                    loading={!data && !loadError}
                    error={loadError && !data ? t('loadFailed') : undefined}
                    emptyState={<EmptyState size="sm" variant="no-records" title={t('emptyTitle')} description={t('emptyBody')} />}
                />
            </section>

            {canExport && properties.length > 0 ? (
                <div className="space-y-tight">
                    {error ? <InlineNotice variant="error">{error}</InlineNotice> : null}
                    <div className="flex flex-wrap items-center gap-compact">
                        <Button
                            variant="primary"
                            id="art70-download"
                            icon={pdfAllowed ? <FileContent /> : <Lock />}
                            loading={busy}
                            disabled={busy || (pdfAllowed && (unsaid > 0 || nothing))}
                            onClick={() => (pdfAllowed ? void download() : window.location.assign(tenantHref('/admin/billing')))}
                        >
                            {t('download')}
                        </Button>
                        {unsaid > 0 ? (
                            <p className="text-sm text-content-muted" id="art70-unsaid">{t('unsaid', { count: unsaid })}</p>
                        ) : nothing ? (
                            <p className="text-sm text-content-muted">{t('nothingChosen')}</p>
                        ) : null}
                    </div>
                </div>
            ) : null}
        </div>
    );
}

/** What the paper leaves empty for this farm and землище; a парцел's own gaps are on its row. */
function LeftEmpty({ applicant, settlement }: { applicant: Art70Data['applicant']; settlement: Art70Data['settlements'][number] }) {
    const t = useTranslations('ag.art70');
    const { name, eik, street, settlement: town, municipality, oblast, egnWithheld } = applicant;
    return (
        <section className={cn(cardVariants(), 'space-y-tight')} id="art70-by-hand">
            <Heading level={2}>{t('handTitle')}</Heading>
            <ul className="list-disc space-y-tight pl-5 text-sm">
                <li>{t('handEgn')}</li>
                {eik ? <li>{t('handSigner')}</li> : <li>{t('handEik')}</li>}
                {egnWithheld ? <li>{t('handEgnWithheld')}</li> : null}
                {!name && !egnWithheld ? <li>{t('handName')}</li> : null}
                {(!street || !town || !municipality || !oblast) ? <li>{t('handAddress')}</li> : null}
                {settlement.name ? null : <li>{t('handSettlement', { ekatte: settlement.ekatte })}</li>}
                <li>{t('handAlways')}</li>
                <li>{t('handColumns')}</li>
            </ul>
        </section>
    );
}
