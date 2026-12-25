'use client';

import { useTranslations } from 'next-intl';
import { Eyebrow } from '@/components/ui/typography';
import type { RecordStock } from '@/lib/inventory/record-stock';

/** What the record took from the store, and why when it took nothing. */
export function RecordStockLines({ stock }: { stock: RecordStock | null | undefined }) {
    const t = useTranslations('journal.detail');
    // A farm that does not deduct has nothing to read here.
    if (!stock || stock.status === 'DIARY_OFF' || stock.status === 'MODULE_OFF') return null;

    return (
        <div data-testid="journal-stock">
            <Eyebrow>{t('stock')}</Eyebrow>
            {stock.lots.map((lot) => (
                <p key={lot.lotId} className="text-sm tabular-nums">
                    {t('stockUsed', { quantity: lot.quantity, unit: lot.unit.symbol, lot: lot.lotCode })}
                </p>
            ))}
            {stock.status !== 'DEDUCTED' && (
                <p className="text-sm text-content-muted">
                    {t(`stockStatus.${stock.status}`, {
                        quantity: stock.shortBy ?? 0,
                        unit: stock.used?.unit.symbol ?? '',
                    })}
                </p>
            )}
        </div>
    );
}
