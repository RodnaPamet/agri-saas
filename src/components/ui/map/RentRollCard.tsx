'use client';

/**
 * RentRollCard — the land-obligation summary (roadmap 3/3): leased area, rent
 * per season, and contracts expiring soon, with CSV/PDF export. Tenant-wide by
 * default (the Rent page); pass a `locationId` to scope it to one location.
 *
 * Presentational: the parent (RentClient) owns the `/reports/rent-roll` SWR and
 * passes `data` down, so a create/edit/delete/pull-to-refresh revalidation on
 * the parent refreshes these KPIs too. `hasLeases` distinguishes the true
 * no-data case (tenant has no leases → render nothing) from "leases exist but
 * none are active" (→ a zero-state, so the card doesn't vanish once the first
 * lease lapses).
 */
import { useTranslations } from 'next-intl';
import { useDownloadFanfare } from '@/components/ui/hooks';
import { usePermissions, useTenantApiUrl } from '@/lib/tenant-context-provider';
import { StatusBadge } from '@/components/ui/status-badge';
import { Heading } from '@/components/ui/typography';
import { leaseExpiryTier, LEASE_EXPIRY_TONE } from '@/lib/agro/lease-expiry';
import { rentTotalSuffix } from '@/lib/agro/rent-units';
import { UpgradeGate } from '@/components/UpgradeGate';

export interface RentRollData {
    totalLeasedDca: number;
    /** Season totals PER UNIT — money and produce are never summed together. */
    totals: Array<{ unit: string | null; total: number; paid: number; outstanding: number }>;
    activeLeaseCount: number;
    lessorCount: number;
    seasonYear: number;
    /** True when the roll hit its lease cap — totals cover the first N only. */
    truncated: boolean;
    leaseCap: number;
    /** Per (lessor × unit) rows — drives the Rent page's „Неплатени" filter. */
    byLessor: Array<{
        lessorName: string;
        lessorEik: string | null;
        rentUnit: string | null;
        leaseCount: number;
        leasedDca: number;
        rentTotal: number | null;
        paid: number;
        outstanding: number;
        /** Paid in a unit the contract is not in; not part of `paid`. */
        paidOther: Array<{ unit: string; amount: number }>;
    }>;
    expiringSoon: Array<{
        leaseId: string;
        parcelName: string;
        lessorName: string;
        kind: 'ARENDA' | 'NAEM';
        endDate: string;
        daysLeft: number;
    }>;
}

const num = (n: number) => new Intl.NumberFormat('bg-BG', { maximumFractionDigits: 2 }).format(n);

export function RentRollCard({
    locationId,
    data,
    hasLeases,
}: {
    locationId?: string;
    data: RentRollData | undefined;
    hasLeases: boolean;
}) {
    const t = useTranslations('ag.rentRoll');
    // The first download of the day plays the fanfare (owner, 2026-12-19).
    const fanfare = useDownloadFanfare();
    const buildUrl = useTenantApiUrl();
    const canExport = usePermissions().reports.export;
    const scope = locationId ? `?locationId=${locationId}` : '';

    // Loading / not fetched yet → nothing.
    if (!data) return null;

    // Zero-state: leases exist but none are active (all expired). Reserve `null`
    // for the genuine no-data case (no leases at all).
    if (data.activeLeaseCount === 0) {
        if (!hasLeases) return null;
        return (
            <div className="space-y-default rounded-lg border border-border-subtle bg-bg-default p-4">
                <Heading level={3}>{t('title')}</Heading>
                <p className="text-sm text-content-muted">{t('noActive')}</p>
            </div>
        );
    }

    const exportUrl = (fmt: 'csv' | 'pdf') =>
        buildUrl(`/reports/rent-roll${scope}${scope ? '&' : '?'}format=${fmt}`);

    return (
        <div className="space-y-default rounded-lg border border-border-subtle bg-bg-default p-4">
            <div className="flex items-center justify-between gap-default">
                <Heading level={3}>{t('title')}</Heading>
                {canExport ? (
                    <div className="flex items-center gap-default text-sm">
                        {/* CSV needs no paid plan; PDF is a
                            PDF_EXPORTS feature and the route enforces it too. */}
                        <a href={exportUrl('csv')} className="text-content-link hover:underline">CSV</a>
                        <UpgradeGate feature="PDF_EXPORTS">
                            <a href={exportUrl('pdf')} onClick={fanfare} className="text-content-link hover:underline">PDF</a>
                        </UpgradeGate>
                    </div>
                ) : null}
            </div>

            <dl className="grid grid-cols-2 gap-default text-sm sm:grid-cols-5">
                <div>
                    <dt className="text-content-muted">{t('leasedArea')}</dt>
                    <dd className="font-medium tabular-nums">{num(data.totalLeasedDca)} {t('areaUnit')}</dd>
                </div>
                <div>
                    <dt className="text-content-muted">{t('lessors')}</dt>
                    <dd className="font-medium tabular-nums">{data.lessorCount}</dd>
                </div>
                <div>
                    <dt className="text-content-muted">{t('leases')}</dt>
                    <dd className="font-medium tabular-nums">{data.activeLeaseCount}</dd>
                </div>
                <div>
                    <dt className="text-content-muted">{t('rentSeason')}</dt>
                    {/* One figure PER UNIT — „12 300 лв · 4 200 кг", never blended. */}
                    <dd className="font-medium tabular-nums">
                        {data.totals.length > 0
                            ? data.totals
                                  .map((s) => `${num(s.total)} ${rentTotalSuffix(s.unit)}`.trim())
                                  .join(' · ')
                            : '—'}
                    </dd>
                </div>
                <div>
                    <dt className="text-content-muted">{t('outstanding')}</dt>
                    <dd className="font-medium tabular-nums">
                        {data.totals.length > 0
                            ? data.totals
                                  .map((s) => `${num(s.outstanding)} ${rentTotalSuffix(s.unit)}`.trim())
                                  .join(' · ')
                            : '—'}
                    </dd>
                </div>
            </dl>

            {data.byLessor.some((l) => l.paidOther.length > 0) ? (
                <ul className="space-y-tight text-sm text-content-warning" id="rent-roll-paid-other">
                    {data.byLessor.flatMap((l) =>
                        l.paidOther.map((o) => (
                            <li key={`${l.lessorName}-${l.lessorEik ?? ''}-${l.rentUnit ?? ''}-${o.unit}`}>
                                {t('paidOther', {
                                    lessor: l.lessorName,
                                    amount: `${num(o.amount)} ${rentTotalSuffix(o.unit)}`,
                                })}
                            </li>
                        )),
                    )}
                </ul>
            ) : null}

            {data.expiringSoon.length > 0 ? (
                <div>
                    <p className="mb-1 text-sm font-medium text-content-emphasis">{t('expiring')}</p>
                    <ul className="space-y-tight">
                        {data.expiringSoon.slice(0, 5).map((e) => (
                            <li key={e.leaseId} className="flex items-center justify-between gap-default text-sm">
                                <span className="min-w-0 truncate">
                                    {e.parcelName} · {e.lessorName}
                                </span>
                                <StatusBadge variant={LEASE_EXPIRY_TONE[leaseExpiryTier(e.daysLeft)]}>
                                    {t('daysLeft', { days: e.daysLeft })}
                                </StatusBadge>
                            </li>
                        ))}
                    </ul>
                </div>
            ) : null}
        </div>
    );
}

export default RentRollCard;
