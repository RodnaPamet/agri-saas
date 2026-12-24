/**
 * A stock price on screen: «0,80 €», «0,8125 €».
 *
 * Not one of the farm's money formatters, for two reasons. A price per unit is
 * stored to four decimals and rounding it to cents changes it (0,8125 €/кг of a
 * 25 t delivery is 12,50 € off). And stock is priced in euro only, whatever
 * symbol a farm's older figures carry, so the symbol is not the farm's.
 */
import { currencySymbol, EXCHANGE_CURRENCY } from '@/lib/exchange/currency';
import type { Locale } from '@/lib/i18n/locales';
import { formatDecimal, formatFixed, withCurrencySymbol } from '@/lib/number-format';

export function formatEuroPrice(amount: number, locale: Locale): string {
    // Cents always, so 0.8 reads as money; more only when they are there.
    const wholeCents = Math.abs(amount * 100 - Math.round(amount * 100)) < 1e-6;
    const digits = wholeCents ? formatFixed(amount, locale, 2) : formatDecimal(amount, locale, 4);
    return withCurrencySymbol(digits, currencySymbol(EXCHANGE_CURRENCY), locale);
}
