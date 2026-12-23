/**
 * First-party number / currency formatting helpers.
 *
 * Replaces the `nFormatter` / `currencyFormatter` utilities formerly
 * pulled from the `Dub utils` shim. Same input→output contract so the
 * chart/tooltip call sites render identically.
 */

import type { Locale } from '@/lib/i18n/locales';

/** Currencies that have no minor (cents) unit — values are whole. */
const ZERO_DECIMAL_CURRENCIES = new Set([
    'BIF', 'CLP', 'DJF', 'GNF', 'JPY', 'KMF', 'KRW', 'MGA', 'PYG',
    'RWF', 'UGX', 'VND', 'VUV', 'XAF', 'XOF', 'XPF',
]);

function isZeroDecimalCurrency(currency: string): boolean {
    return ZERO_DECIMAL_CURRENCIES.has(currency.toUpperCase());
}

const SI_UNITS = [
    { value: 1e18, symbol: 'E' },
    { value: 1e15, symbol: 'P' },
    { value: 1e12, symbol: 'T' },
    { value: 1e9, symbol: 'G' },
    { value: 1e6, symbol: 'M' },
    { value: 1e3, symbol: 'K' },
    { value: 1, symbol: '' },
] as const;

// Strips a trailing `.0`, `.00`, … (and trailing zeros after a real
// decimal) from a fixed-precision string: "1.0" → "1", "1.50" → "1.5".
const TRAILING_ZEROS = /\.0+$|(\.[0-9]*[1-9])0+$/;

/**
 * Compact human number formatter: `1500 → "1.5K"`, `2_000_000 → "2M"`.
 * `opts.full` formats with grouping separators instead (`"2,000,000"`).
 * `opts.digits` practices fractional precision (default 1).
 */
export function nFormatter(
    value?: number | bigint,
    opts: { digits?: number; full?: boolean } = {},
): string {
    const num = value !== undefined ? Number(value) : undefined;
    const digits = opts.digits ?? 1;

    if (!num) return '0';
    if (opts.full) return new Intl.NumberFormat('en-US').format(num);

    if (num < 1) return num.toFixed(digits).replace(TRAILING_ZEROS, '$1');

    const unit = SI_UNITS.find((u) => num >= u.value);
    if (!unit) return '0';
    return (
        (num / unit.value).toFixed(digits).replace(TRAILING_ZEROS, '$1') +
        unit.symbol
    );
}

interface CurrencyFormatterOptions extends Intl.NumberFormatOptions {
    trailingZeroDisplay?: 'auto' | 'stripIfInteger';
}

/**
 * Format a value given in the currency's minor unit (cents) as a
 * localized currency string. Zero-decimal currencies (e.g. JPY) are
 * treated as whole units; everything else is divided by 100.
 */
export function currencyFormatter(
    valueInCents: number | bigint | null | undefined,
    options?: CurrencyFormatterOptions,
): string {
    const cents =
        valueInCents == null
            ? 0
            : typeof valueInCents === 'bigint'
              ? Number(valueInCents)
              : valueInCents;
    const currency = options?.currency ?? 'USD';
    const zeroDecimal = isZeroDecimalCurrency(currency);

    return new Intl.NumberFormat('en-US', {
        style: 'currency',
        currency,
        trailingZeroDisplay: zeroDecimal ? 'stripIfInteger' : 'auto',
        ...options,
    } as CurrencyFormatterOptions).format(zeroDecimal ? cents : cents / 100);
}

/**
 * The Intl tag for each of the app's locales, for NUMBERS.
 *
 * The caller always passes the viewer's `Locale`; there is deliberately no
 * default. `toLocaleString()` resolves to the *host* locale, which differs
 * between the Node process that server-renders a page and the browser that
 * hydrates it, so an unpinned separator is a hydration mismatch. A default
 * would be the other failure: until #3854 every number was pinned to en-US,
 * and a Bulgarian reads "12,500 t" as twelve and a half.
 *
 * In a client component use `useNumberFormat()` from
 * `@/lib/i18n/use-number-format`, which binds the locale.
 */
const NUMBER_TAG: Record<Locale, string> = {
    en: 'en-US',
    bg: 'bg-BG',
};

/**
 * `useGrouping: 'always'` because `bg` sets `minimumGroupingDigits: 2`: by
 * default 1234.5 renders "1234,5" next to "12 345,6". Same choice as
 * `formatQuantity`.
 */
function format(n: number, locale: Locale, min: number, max: number): string {
    return new Intl.NumberFormat(NUMBER_TAG[locale], {
        useGrouping: 'always',
        minimumFractionDigits: min,
        maximumFractionDigits: max,
    }).format(n);
}

/** Decimal columns cross the wire as exact strings; this is where they parse. */
function toFinite(value: string | number | null | undefined): number | null {
    if (value == null || value === '') return null;
    const n = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(n) ? n : null;
}

/**
 * Grouped decimal for DISPLAY: `"1234.5"` → "1,234.5" (en) / «1 234,5» (bg).
 *
 * Never feed the result back into an input, a request body or an export.
 */
export function formatDecimal(
    value: string | number | null | undefined,
    locale: Locale,
    maximumFractionDigits = 2,
    fallback = '—',
): string {
    const n = toFinite(value);
    return n == null ? fallback : format(n, locale, 0, maximumFractionDigits);
}

/** Like {@link formatDecimal}, with the fraction digits ALWAYS shown. */
export function formatFixed(
    value: string | number | null | undefined,
    locale: Locale,
    fractionDigits: number,
    fallback = '—',
): string {
    const n = toFinite(value);
    return n == null ? fallback : format(n, locale, fractionDigits, fractionDigits);
}

/**
 * Put a currency symbol where the locale puts it: "€1,200" in English,
 * «1 200 €» in Bulgarian (no-break space, so the symbol never wraps away).
 */
export function withCurrencySymbol(amount: string, symbol: string, locale: Locale): string {
    return locale === 'bg' ? `${amount}\u00A0${symbol.trim()}` : `${symbol}${amount}`;
}
