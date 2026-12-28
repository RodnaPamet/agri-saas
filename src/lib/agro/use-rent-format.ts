'use client';

/**
 * How rent figures and rent units READ, in the viewer's language.
 *
 * The rent screens each had their own `Intl.NumberFormat('bg-BG')` and printed
 * the stored unit as it is stored, so somebody who chose English read
 * «1 200,5 €/дка» (#3879). The STORED unit stays the Cyrillic canonical form:
 * the roll groups by it, and the CSV and PDF are Bulgarian documents. Only the
 * label on the screen is translated.
 */
import { useMemo } from 'react';
import { useTranslations } from 'next-intl';
import {
    RENT_UNIT_EUR,
    RENT_UNIT_KG,
    RENT_UNIT_LEVA,
    canonicalRentUnit,
    rentTotalSuffix,
} from '@/lib/agro/rent-units';
import { useNumberFormat } from '@/lib/i18n/use-number-format';

const UNIT_KEY: Readonly<Record<string, 'eur' | 'leva' | 'kg'>> = {
    [RENT_UNIT_EUR]: 'eur',
    [RENT_UNIT_LEVA]: 'leva',
    [RENT_UNIT_KG]: 'kg',
};

export interface RentFormatters {
    /** A figure with at most two decimals. */
    num: (value: string | number) => string;
    /** A parcel's area in decares, with every decimal the register holds. */
    area: (value: string | number) => string;
    /** The rate's unit: «€/дка» / "€/dca". A unit we do not know is shown as typed. */
    unit: (stored: string | null | undefined) => string;
    /** The unit a season TOTAL carries: «кг» / "kg". '' when there is none. */
    totalUnit: (stored: string | null | undefined) => string;
    /** EUR and kg side by side, never blended: «1 200 EUR · 450 кг». An empty side is left out. */
    moneyAndKg: (eur: number, kg: number) => string;
}

export function useRentFormat(): RentFormatters {
    const t = useTranslations('ag.rentUnits');
    const { formatDecimal } = useNumberFormat();
    return useMemo(() => {
        const num = (value: string | number) => formatDecimal(value, 2);
        const keyOf = (stored: string | null | undefined) => UNIT_KEY[canonicalRentUnit(stored) ?? ''];
        return {
            num,
            area: (value) => formatDecimal(value, 4),
            unit: (stored) => {
                const key = keyOf(stored);
                return key ? t(`perDca.${key}`) : (stored ?? '');
            },
            totalUnit: (stored) => {
                const key = keyOf(stored);
                return key ? t(`total.${key}`) : rentTotalSuffix(stored);
            },
            moneyAndKg: (eur, kg) => {
                const parts: string[] = [];
                if (eur !== 0 || kg === 0) parts.push(`${num(eur)} EUR`);
                if (kg !== 0) parts.push(`${num(kg)} ${t('total.kg')}`);
                return parts.join(' · ');
            },
        };
    }, [t, formatDecimal]);
}
