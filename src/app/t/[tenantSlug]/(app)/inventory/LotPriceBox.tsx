'use client';

/**
 * What a lot cost, and the way to add or correct it.
 *
 * A lot received before prices were asked for has none, and neither has a
 * delivery whose invoice comes later. The price is per unit OF THE LOT, which
 * the label says, because a delivery bought by the tonne is often counted in
 * kilograms.
 *
 * An emptied field takes the price away («без цена»). It is not the same as 0,
 * which says the goods were free.
 */
import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import { parseTypedNumber } from '@/lib/inventory/typed-number';

export function LotPriceBox({
    unitSymbol,
    price,
    supplier,
    onSave,
}: {
    unitSymbol: string;
    /** Euro per unit; null when the lot has no price. */
    price: number | null;
    supplier: string | null;
    /** Resolves true once the price is stored. */
    onSave: (price: number | null) => Promise<boolean>;
}) {
    const t = useTranslations('inventory');
    // `null` = not touched, so the field follows the lot when it is re-read.
    const [typed, setTyped] = useState<string | null>(null);
    const [saving, setSaving] = useState(false);

    const next = typed === null ? price : parseTypedNumber(typed);
    const unreadable = Number.isNaN(next);

    const save = async () => {
        setSaving(true);
        if (await onSave(next)) setTyped(null);
        setSaving(false);
    };

    return (
        <div className="mb-default space-y-tight rounded-lg border border-border-subtle p-3">
            {/* The button sits beside the field, not inside it: FormField
                labels its one child, and that has to be the input. */}
            <div className="flex items-end gap-compact">
                <FormField
                    label={t('lotPrice', { unit: unitSymbol })}
                    error={unreadable ? t('numberInvalid') : undefined}
                    className="flex-1"
                >
                    <Input
                        inputMode="decimal"
                        value={typed ?? (price === null ? '' : String(price))}
                        onChange={(e) => setTyped(e.target.value)}
                        placeholder={t('noPrice')}
                    />
                </FormField>
                <Button
                    variant="secondary"
                    size="sm"
                    type="button"
                    loading={saving}
                    disabled={saving || unreadable || next === price}
                    onClick={() => void save()}
                >
                    {price === null ? t('addPrice') : t('savePrice')}
                </Button>
            </div>
            {supplier && (
                <p className="text-sm text-content-muted">{t('lotSupplier', { supplier })}</p>
            )}
        </div>
    );
}
