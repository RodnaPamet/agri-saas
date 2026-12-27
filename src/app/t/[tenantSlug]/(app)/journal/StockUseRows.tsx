'use client';

import { useLocale, useTranslations } from 'next-intl';
import { useTenantSWR } from '@/lib/hooks/use-tenant-swr';
import type { Locale } from '@/lib/i18n/locales';
import { formatEuroPrice } from '@/lib/inventory/euro-price';
import type { StockUsePreview } from '@/lib/inventory/record-stock';

export interface PlannedUse {
    productItemId: string | null;
    doseValue: number;
    doseUnitKey: string | null;
    /** Null when a parcel has no area: the amount cannot be known then, and is not guessed. */
    areaHa: number | null;
    day: string;
}

/**
 * What saving will take from the store and what it costs (#4007), as two rows
 * of the review. The figures are the server's, asked again whenever the dose,
 * the product, the day or the parcels change.
 *
 * Nothing is shown when they cannot be had: no signal, a farm that does not
 * deduct. The record is saved either way, so it is never waited for.
 */
export function StockUseRows({ use }: { use: PlannedUse }) {
    const t = useTranslations('journal.treatmentForm');
    const words = useTranslations('journal.detail');
    const locale = useLocale() as Locale;
    const { productItemId, doseUnitKey, areaHa } = use;
    const asked =
        productItemId !== null && doseUnitKey !== null && areaHa !== null && areaHa > 0
            ? `/items/${productItemId}/use-preview?${new URLSearchParams({
                  dose: String(use.doseValue), unit: doseUnitKey, areaHa: String(areaHa), day: use.day,
              }).toString()}`
            : null;
    const { data } = useTenantSWR<StockUsePreview>(asked);
    if (!data || data.status === 'DIARY_OFF' || data.status === 'MODULE_OFF') return null;

    const unit = data.unit?.symbol ?? '';
    const taken = data.used !== null && data.before !== null && data.after !== null;
    const row = 'grid grid-cols-[11rem_1fr] gap-compact p-default';
    return (
        <>
            <div className={row} data-testid="treatment-stock-use">
                <dt className="text-content-muted">{t('fromStock')}</dt>
                <dd className="font-medium tabular-nums">
                    {taken && t('stockChange', { before: data.before!, after: data.after!, used: data.used!, unit })}
                    {data.status !== 'DEDUCTED' && (
                        <span className="block text-content-warning">
                            {words(`stockStatus.${data.status}`, { quantity: Math.abs(data.after ?? 0), unit })}
                        </span>
                    )}
                </dd>
            </div>
            {taken && (
                <div className={row} data-testid="treatment-stock-cost">
                    <dt className="text-content-muted">{t('stockCost')}</dt>
                    <dd className="font-medium tabular-nums">
                        {data.cost === null ? t('stockNoPrice') : formatEuroPrice(data.cost, locale)}
                    </dd>
                </div>
            )}
        </>
    );
}
