import type { Locale } from '@/lib/i18n/locales';
import { formatFixed, withCurrencySymbol } from '@/lib/number-format';

/**
 * Format integer cents with the cents ALWAYS shown.
 *
 * Why this exists beside the app's existing money formatters: both
 * `formatExactCurrency` and `useExactMoneyFormatter` go through
 * `formatDecimal`, which sets only `maximumFractionDigits`. They therefore
 * render 1_000_000 as "€10,000" and 333_330 as "€3,333.3". A premium schedule
 * must always show its cents — an instalment line reading "€3,333.3" looks
 * like a typo and invites the reader to distrust the whole figure.
 *
 * `formatDecimal` is deliberately NOT changed: other screens depend on its
 * current output.
 *
 * `locale` is required: the viewer's on a screen, the RECIPIENT's in an email.
 */
export function formatCents(cents: number, symbol: string, locale: Locale): string {
    return withCurrencySymbol(formatFixed(cents / 100, locale, 2), symbol, locale);
}
