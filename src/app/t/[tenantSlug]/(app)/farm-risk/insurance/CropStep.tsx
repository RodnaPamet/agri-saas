'use client';

/** Step 1: the crop, and when it is sown. The insurer insures a crop, never a danger by itself. */
import { useTranslations } from 'next-intl';
import { Combobox, type ComboboxOption } from '@/components/ui/combobox';
import { FormField } from '@/components/ui/form-field';
import { ToggleGroup } from '@/components/ui/toggle-group';
import {
    INSURANCE_GROUPS,
    INSURED_CROPS,
    type InsuranceProduct,
    type InsuranceProductKey,
    type InsuranceSeason,
} from '@/lib/insurance';
import { AboutInsurance } from './AboutInsurance';

export function CropStep({
    product,
    season,
    onProduct,
    onSeason,
}: {
    product: InsuranceProduct | null;
    season: InsuranceSeason | null;
    onProduct: (key: InsuranceProductKey) => void;
    onSeason: (season: InsuranceSeason) => void;
}) {
    const t = useTranslations('ag.risk.quote');
    const ti = useTranslations('insurance');

    const options: ComboboxOption[] = INSURANCE_GROUPS.flatMap((group) => {
        const crops = INSURED_CROPS.filter((p) => p.group === group);
        return crops.map((p, i) => ({
            value: p.key,
            label: ti(`products.${p.key}.name`),
            separatorAfter: i === crops.length - 1,
        }));
    });
    const seasons = product?.seasons ?? [];

    return (
        <div className="space-y-default">
            <FormField label={t('cropLabel')} required>
                <Combobox
                    id="insurance-quote-product"
                    options={options}
                    selected={options.find((o) => o.value === product?.key) ?? null}
                    setSelected={(option) => {
                        if (option) onProduct(option.value as InsuranceProductKey);
                    }}
                    placeholder={t('cropPlaceholder')}
                    searchPlaceholder={t('cropSearch')}
                    caret
                    buttonProps={{ className: 'w-full justify-start' }}
                    matchTriggerWidth
                    forceDropdown
                />
            </FormField>
            {seasons.length > 1 && season ? (
                <div id="insurance-quote-season" className="space-y-tight">
                    <p className="text-sm text-content-default">{t('seasonLabel')}</p>
                    <ToggleGroup
                        ariaLabel={t('seasonLabel')}
                        options={seasons.map((key) => ({
                            value: key,
                            label: ti(`seasons.${key}`),
                            id: `insurance-quote-season-${key}`,
                        }))}
                        selected={season}
                        selectAction={(v) => onSeason(v as InsuranceSeason)}
                    />
                </div>
            ) : null}
            {product ? <p className="text-sm text-content-muted">{ti(`products.${product.key}.blurb`)}</p> : null}
            <p className="text-sm text-content-default">{t('wholeCropNote')}</p>
            <AboutInsurance />
        </div>
    );
}
