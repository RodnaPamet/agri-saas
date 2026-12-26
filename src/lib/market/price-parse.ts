/**
 * Shared price-string parser for the EC AGRI-food feeds.
 *
 * The two EC endpoints report prices with DIFFERENT decimal conventions:
 *   • Cereals   — `"€178,00"`  (European: dot = thousands, COMMA = decimal)
 *   • Oilseeds  — `"€512.00"`  (DOT decimal)
 *
 * `parseEuroPrice` handles both by inspecting the LAST separator: if it is a
 * comma the string is European (strip dots, comma→dot); if it is a dot the
 * string is dot-decimal (strip commas). A non-numeric value (e.g. `":"`,
 * `""`, `"n/a"`) yields `null` so the caller skips the row rather than
 * fabricating a zero.
 *
 * @module lib/market/price-parse
 */

/** Parse a EUR-glyph price string ("€178,00" | "€512.00") → number | null. */
export function parseEuroPrice(raw: string | number | null | undefined): number | null {
    if (raw == null) return null;
    if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;

    // Strip everything except digits, separators, and a leading minus.
    const cleaned = raw.replace(/[^0-9.,-]/g, '').trim();
    if (!cleaned || cleaned === '-' || cleaned === '.' || cleaned === ',') return null;

    const lastComma = cleaned.lastIndexOf(',');
    const lastDot = cleaned.lastIndexOf('.');

    let normalized: string;
    if (lastComma === -1 && lastDot === -1) {
        // Pure integer.
        normalized = cleaned;
    } else if (lastComma > lastDot) {
        // Comma is the decimal separator (European): dots are thousands.
        normalized = cleaned.replace(/\./g, '').replace(',', '.');
    } else {
        // Dot is the decimal separator: commas are thousands.
        normalized = cleaned.replace(/,/g, '');
    }

    const n = Number.parseFloat(normalized);
    return Number.isFinite(n) ? n : null;
}

/**
 * Resolve the ISO currency of an EC OILSEEDS series from its member-state
 * region: EUR, for every region this product pulls.
 *
 * The endpoint labels its unit `"national currency/ton"`, and until 2026-12-26
 * that label was believed for Romania. The numbers say otherwise. Over 265
 * stored weeks (Aug 2021 to Dec 2026) Romanian sunflower averages between 85%
 * and 100% of the Bulgarian EUR price in every single year; in lei it would be
 * about five times higher. So the `€` in front of the price is the truth and
 * the unit label is not. Cereals are always EUR and never go through here.
 *
 * It stays a function of the region so that a member state which does report in
 * its own currency has one place to be named, on a measurement like that one.
 */
export function oilseedCurrencyForRegion(_region: string): string {
    return 'EUR';
}
