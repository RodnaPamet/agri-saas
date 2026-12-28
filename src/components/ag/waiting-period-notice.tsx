'use client';

import { useTranslations } from 'next-intl';

import { InlineNotice } from '@/components/ui/inline-notice';
import { earliestOf, type WaitingPeriods, type WaitingSpray } from '@/lib/agriculture/waiting-period';
import { dayKeyInTz, FARM_TIME_ZONE } from '@/lib/calendar-day-key';
import { useTenantSWR } from '@/lib/hooks/use-tenant-swr';
import { useDateFormat } from '@/lib/i18n/use-date-format';

/**
 * The sprays that stand in the way of a harvest (#4036), beside the form that
 * records it. A warning: saving is never stopped for it.
 *
 * Nothing is shown while it is not known, without a signal among others: the
 * record is made either way, so it is never waited for.
 */
export function WaitingPeriodNotice({ parcelIds = [], locationIds = [], on }: {
    parcelIds?: readonly string[];
    locationIds?: readonly string[];
    on: Date | null;
}) {
    const t = useTranslations('ag.waitingPeriod');
    const { formatDate } = useDateFormat();
    const query = new URLSearchParams({
        ...(parcelIds.length > 0 ? { parcelIds: [...parcelIds].sort().join(',') } : {}),
        ...(locationIds.length > 0 ? { locationIds: [...locationIds].sort().join(',') } : {}),
        ...(on ? { day: dayKeyInTz(on, FARM_TIME_ZONE) } : {}),
    });
    const { data } = useTenantSWR<WaitingPeriods>(
        on && parcelIds.length + locationIds.length > 0 ? `/journal/waiting-period?${query.toString()}` : null,
    );
    if (!data || data.waiting.length + data.unknown.length === 0) return null;

    const earliest = earliestOf(data.waiting);
    const line = (spray: WaitingSpray) => {
        const words = { product: spray.product, sprayedOn: formatDate(spray.sprayedOn), parcels: spray.parcels.map((p) => p.name).join(', ') };
        return (
            <li key={`${spray.product}|${spray.sprayedOn}|${spray.periodDays}`}>
                {spray.harvestFrom === null
                    ? t('unknown', words)
                    : t('waiting', { ...words, days: spray.periodDays ?? 0, from: formatDate(spray.harvestFrom) })}
            </li>
        );
    };
    return (
        <InlineNotice
            variant="warning"
            title={earliest === null ? t('titleUnknown') : t(data.unknown.length > 0 ? 'titleNotBefore' : 'title', { from: formatDate(earliest) })}
            data-testid="waiting-period-notice"
        >
            <ul className="space-y-tight">
                {data.waiting.map(line)}
                {data.unknown.map(line)}
            </ul>
            <p className="mt-tight">{t('stillSaves')}</p>
        </InlineNotice>
    );
}
