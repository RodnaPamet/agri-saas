'use client';

/**
 * The number helpers bound to the viewer's locale, for client components.
 *
 * The number half of `use-date-format.ts`, and hydration-safe for the same
 * reason: `useLocale()` is not ambient. next-intl resolves it on the server
 * and hands the same value to the browser, so both sides render one string.
 *
 * DISPLAY ONLY. A form field's text, a request body and an export stay
 * machine-readable and must not go through these.
 */
import { useMemo } from 'react';
import { useLocale } from 'next-intl';
import { formatQuantity } from '@/lib/format-date';
import { formatDecimal, formatFixed } from '@/lib/number-format';
import { DEFAULT_LOCALE, isLocale, type Locale } from '@/lib/i18n/locales';

type NumberLike = string | number | null | undefined;

export interface NumberFormatters {
    formatDecimal: (value: NumberLike, maximumFractionDigits?: number, fallback?: string) => string;
    formatFixed: (value: NumberLike, fractionDigits: number, fallback?: string) => string;
    /**
     * Tonnage with its translated unit: «1 234,5 т». Takes the wire's decimal
     * string and keeps up to THREE decimals, the scale the columns store;
     * `formatQuantity`'s own default of one would round a kilogram away.
     */
    formatTonnes: (value: NumberLike, unit?: string) => string;
}

/**
 * The viewer's locale, narrowed. The cookie behind `useLocale()` is
 * user-controlled, so an unrecognised value falls back instead of reaching
 * Intl as a tag.
 */
export function useAppLocale(): Locale {
    const locale = useLocale();
    return isLocale(locale) ? locale : DEFAULT_LOCALE;
}

export function useNumberFormat(): NumberFormatters {
    const locale = useAppLocale();
    return useMemo(
        () => ({
            formatDecimal: (value, digits, fallback) => formatDecimal(value, locale, digits, fallback),
            formatFixed: (value, digits, fallback) => formatFixed(value, locale, digits, fallback),
            formatTonnes: (value, unit) =>
                formatQuantity(value == null || value === '' ? null : Number(value), unit, locale, {
                    maximumFractionDigits: 3,
                }),
        }),
        [locale],
    );
}
