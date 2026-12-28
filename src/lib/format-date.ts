/**
 * format-date.ts — Canonical Date Formatting Utilities (Epic 58)
 *
 * Every date rendered in the UI, emitted from a server route, or
 * written to a PDF MUST go through these helpers. This is the
 * single-source-of-truth date-formatting surface; there is no
 * second canonical module.
 *
 * WHY THIS EXISTS
 * ───────────────
 * React SSR hydration mismatches occur when the server locale differs
 * from the browser locale. For example, a Windows server configured
 * to Bulgarian renders dates as "16.04.2026 г., 11:04:57 ч." while
 * the browser renders "4/16/2026, 11:04:57 AM" — causing a React
 * hydration warning and a flash of incorrect content. Server-side
 * PDFs suffer the same drift across deploy regions.
 *
 * FIX
 * ───
 * Hardcode locale to `en-GB` and timezone to `UTC` on every
 * Intl.DateTimeFormat instance in this file so server and client
 * always produce identical output regardless of OS or browser
 * settings.
 *
 * PICK-A-HELPER DECISION TREE
 * ───────────────────────────
 *   formatDate         → "16 Apr 2026"                       (default — tables, detail chrome, filter pills)
 *   formatDateTime     → "16 Apr 2026, 08:00"                 (activity rows, audit events, modal detail)
 *   formatDateTimeLong → "Thursday, 16 April 2026 at 08:00:45" (PDF metadata, audit receipts — weekday + seconds)
 *   formatDateShort    → "16/04/2026"                         (compact headers, dense tables)
 *   formatDateLong     → "16 April 2026"                      (formal docs, legal-style layouts)
 *   formatDateCompact  → "16 Apr"                             (chart axes, mini-calendars — year is context)
 *   formatDateRange    → adaptive (see the function's docblock) (all range chrome — pickers, filters, legends)
 *   formatRelativeTime → "2 hours ago" / "in 3 days"           (Epic 63 — the underlying helper for <TimestampTooltip>)
 *
 * RELATIVE-TIME RENDERING (Epic 63)
 * ─────────────────────────────────
 * For "X ago" / "in X" cells in lists and tables, do NOT call
 * `formatRelativeTime` from JSX directly. Use
 * `<TimestampTooltip date={…}>` from `@/components/ui/timestamp-tooltip`
 * instead — it pairs the relative phrasing with an exact-timestamp
 * tooltip and is hydration-safe (the component handles the
 * `useHydratedNow()` dance internally). The structural ratchet at
 * `tests/guards/epic63-timestamp-rollout.test.ts` enforces this on
 * the five primary list pages (Evidence, Policies, Tasks, Vendors,
 * Risks).
 *
 * WHAT YOU MUST NOT DO
 * ────────────────────
 *   - Call `.toLocaleDateString()` / `.toLocaleString()` /
 *     `.toLocaleTimeString()` on a Date in app or component code —
 *     the date-display-consistency ratchet catches this in CI.
 *   - Use `new Date(…).toISOString().split('T')[0]` for YMD — that's
 *     a timezone foot-gun. Use `toYMD(date)` from
 *     `@/components/ui/date-picker/date-utils` instead.
 *   - Build a range string with a literal ` - ` or ` – ` separator —
 *     call `formatDateRange(from, to)` so endpoints adapt to same-
 *     month / same-year / different-years semantics.
 *   - Add a SECOND canonical formatter module. If a new variant is
 *     genuinely needed, extend this file — don't stand up a parallel
 *     surface. The dub-utils-era helpers `formatDateSmart`,
 *     `formatDateTimeSmart`, `timeAgo`, `formatPeriod`, `parseDateTime`,
 *     `getDateTimeLocal`, `getDaysDifference`, `getFirstAndLastDay`
 *     were removed on 2026-04-22; don't resurrect them.
 *
 * USAGE
 * ─────
 *   import {
 *     formatDate,
 *     formatDateTime,
 *     formatDateTimeLong,
 *     formatDateShort,
 *     formatDateLong,
 *     formatDateCompact,
 *     formatDateRange,
 *   } from '@/lib/format-date';
 *
 *   formatDate('2026-04-16T08:00:00Z')     // → "16 Apr 2026"
 *   formatDateTime('2026-04-16T08:00:00Z') // → "16 Apr 2026, 08:00"
 *   formatDateShort('2026-04-16T08:00:00Z') // → "16/04/2026"
 */

import { formatDistance } from 'date-fns';
import { bg as bgDistance, enUS as enDistance } from 'date-fns/locale';
import { FARM_TIME_ZONE } from '@/lib/calendar-day-key';
import type { Locale } from '@/lib/i18n/locales';

const LOCALE = 'en-GB';

/**
 * The zone every helper here renders in.
 *
 * ── why this is Europe/Sofia and not UTC ──
 *
 * It was UTC, and the reasoning in the header above is still right about the
 * HAZARD and was wrong about the FIX. The hazard is an AMBIENT zone: one
 * resolved from the host or browser, which differs between server and client
 * and produces a hydration mismatch. UTC avoided that by being explicit — and
 * so does any other named zone. "Explicit" is the property that matters;
 * "UTC" was one way to get it.
 *
 * Meanwhile UTC was wrong about the DATA. Every user of this product is a
 * Bulgarian farm, and a spray logged at 18:00 local rendered as 16:00. For a
 * journal entry that feeds re-entry intervals and pre-harvest windows, a
 * two-hour error in the displayed time is not cosmetic.
 *
 * Measured before changing it: a `@db.Date` column arrives from Postgres as
 * UTC midnight, and UTC midnight renders as the SAME calendar day in Sofia
 * (02:00 or 03:00) — including on both 2026 DST transition dates. So date-only
 * fields do not shift a day. A real `timestamptz` near midnight does shift,
 * which is correct: 23:30Z IS 01:30 the next day in Sofia.
 */
const DISPLAY_TIME_ZONE = FARM_TIME_ZONE;

/**
 * The Intl tag to use for each of the app's locales.
 *
 * ── why `en` is not passed through ──
 *
 * `Locale` is `'en' | 'bg'` — bare language tags, because that is what the
 * `NEXT_LOCALE` cookie and `User.uiLanguage` hold. Handing `'en'` to Intl is
 * NOT a neutral choice: bare `en` resolves to en-US, which renders
 * "Apr 16, 2026" and — far worse — a short form of `04/16/2026`. Every
 * English date in the product would silently flip month-first, and
 * `formatDateShort` would become ambiguous for exactly the readers most
 * likely to misread it. Measured, not assumed; pinned in
 * `tests/unit/format-date-locale.test.ts`.
 *
 * `bg` and `bg-BG` are byte-identical for every format here, so the mapping
 * is spelled out anyway rather than special-casing one entry.
 */
const INTL_TAG: Record<Locale, string> = {
    en: 'en-GB',
    bg: 'bg-BG',
};

/**
 * Bulgarian dates carry a trailing «г.» (година) — "16.04.2026 г.".
 *
 * Owner's decision: keep it in the FORMAL forms (`formatDateLong`,
 * `formatDateTimeLong`) which carry PDFs, the БАБХ ДНЕВНИК and audit
 * receipts, and strip it from the COMPACT forms (`formatDate`,
 * `formatDateTime`, `formatDateShort`, `formatDateCompact`) which fill table
 * cells and chart axes. That is how Bulgarian typography actually works, and
 * it keeps three characters out of every date cell in the product.
 *
 * Anchored at the END of the string only, so it cannot eat a «г.» that is
 * part of something else, and tolerant of the no-break space CLDR may put
 * before it.
 */
const TRAILING_YEAR_MARKER = /[\s\u00A0]*г\.$/;

function stripYearMarker(formatted: string): string {
    return formatted.replace(TRAILING_YEAR_MARKER, '');
}

/** Shared Intl.DateTimeFormat instances (created once, reused — fast). */
const DATE_FMT = new Intl.DateTimeFormat(LOCALE, {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: DISPLAY_TIME_ZONE,
});

const DATETIME_FMT = new Intl.DateTimeFormat(LOCALE, {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: DISPLAY_TIME_ZONE,
});

const DATE_SHORT_FMT = new Intl.DateTimeFormat(LOCALE, {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    timeZone: DISPLAY_TIME_ZONE,
});

const DATE_LONG_FMT = new Intl.DateTimeFormat(LOCALE, {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: DISPLAY_TIME_ZONE,
});

// ─── Helpers ─────────────────────────────────────────────────────────────────

function toDate(value: string | Date | null | undefined): Date | null {
    if (!value) return null;
    const d = value instanceof Date ? value : new Date(value);
    return isNaN(d.getTime()) ? null : d;
}

// ─── Public API ──────────────────────────────────────────────────────────────

/**
 * Format a date as "16 Apr 2026".
 * Returns the fallback string (default `'—'`) for null/invalid inputs.
 */
export function formatDate(
    value: string | Date | null | undefined,
    fallback = '—',
): string {
    const d = toDate(value);
    return d ? DATE_FMT.format(d) : fallback;
}

/**
 * Format a date + time as "16 Apr 2026, 08:00".
 * Returns the fallback string (default `'—'`) for null/invalid inputs.
 */
export function formatDateTime(
    value: string | Date | null | undefined,
    fallback = '—',
): string {
    const d = toDate(value);
    return d ? DATETIME_FMT.format(d) : fallback;
}

// Richer form for audit-quality timestamps (PDF metadata page,
// evidence-pack receipts): weekday + long month + seconds so the
// exact moment is preserved for downstream forensics. Locked to the
// same `en-GB` + `UTC` calendar as every other helper here so server
// and client produce identical strings regardless of host timezone.
const DATETIME_LONG_FMT = new Intl.DateTimeFormat(LOCALE, {
    weekday: 'long',
    day: '2-digit',
    month: 'long',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    timeZone: DISPLAY_TIME_ZONE,
});

/**
 * Format a date + time in long, audit-quality form —
 * "Thursday, 16 April 2026, 08:00:45". Use for PDF metadata pages,
 * evidence receipts, or any surface where the exact moment is
 * legally / operationally load-bearing. Returns the fallback string
 * (default `'—'`) for null/invalid inputs.
 */
export function formatDateTimeLong(
    value: string | Date | null | undefined,
    fallback = '—',
): string {
    const d = toDate(value);
    return d ? DATETIME_LONG_FMT.format(d) : fallback;
}

// ─── Relative time (Epic 63) ─────────────────────────────────────────────────
//
// Centralised so every "2 hours ago" / "in 3 days" string in the UI
// goes through one helper. Wraps date-fns's `formatDistance` rather
// than `formatDistanceToNow` so the caller can pin "now" — this is
// what makes `<TimestampTooltip>` hydration-safe (the component
// passes the `useHydratedNow()` value as `now`).
//
// Both past and future dates supported via `addSuffix: true` —
// past becomes "X ago", future becomes "in X".
//
// Returns the fallback string (default `'—'`) when EITHER `value`
// or `now` is null / invalid; the visible text on a card with a
// missing date should not flash "less than a minute ago".


export interface FormatRelativeTimeOptions {
    /** Show "less than a minute ago" instead of "less than a minute". Defaults to true. */
    addSuffix?: boolean;
    /** Round to seconds for sub-minute deltas. Defaults to true. */
    includeSeconds?: boolean;
    /**
     * The reader's language. Without it date-fns says «4 months ago» on a
     * Bulgarian screen — measured on «База знания», 2026-12-20, and true of
     * every `<TimestampTooltip>` in the app until then. Defaults to English
     * so a caller that names no locale keeps today's output.
     */
    locale?: Locale;
}

const DISTANCE_LOCALE = { bg: bgDistance, en: enDistance } as const;

export function formatRelativeTime(
    value: string | Date | null | undefined,
    now: Date | null | undefined,
    options: FormatRelativeTimeOptions = {},
    fallback = '—',
): string {
    const d = toDate(value);
    if (!d || !now) return fallback;
    return formatDistance(d, now, {
        addSuffix: options.addSuffix ?? true,
        includeSeconds: options.includeSeconds ?? true,
        locale: DISTANCE_LOCALE[options.locale ?? 'en'],
    });
}

/**
 * Format a date as "16/04/2026".
 * Returns the fallback string (default `'—'`) for null/invalid inputs.
 */
export function formatDateShort(
    value: string | Date | null | undefined,
    fallback = '—',
): string {
    const d = toDate(value);
    return d ? DATE_SHORT_FMT.format(d) : fallback;
}

/**
 * Format a date as "16 April 2026".
 * Returns the fallback string (default `'—'`) for null/invalid inputs.
 */
export function formatDateLong(
    value: string | Date | null | undefined,
    fallback = '—',
): string {
    const d = toDate(value);
    return d ? DATE_LONG_FMT.format(d) : fallback;
}

// ─── Compact + range formatters (Epic 58) ────────────────────────────────────

const DATE_COMPACT_FMT = new Intl.DateTimeFormat(LOCALE, {
    day: 'numeric',
    month: 'short',
    timeZone: DISPLAY_TIME_ZONE,
});

const MONTH_FMT = new Intl.DateTimeFormat(LOCALE, {
    month: 'short',
    timeZone: DISPLAY_TIME_ZONE,
});

/**
 * Compact day + month, no year — "16 Apr". Use for chart axes,
 * mini-calendars, and anywhere the calendar context already implies
 * the year. Returns the fallback (default `'—'`) for nullish input.
 */
export function formatDateCompact(
    value: string | Date | null | undefined,
    fallback = '—',
): string {
    const d = toDate(value);
    return d ? DATE_COMPACT_FMT.format(d) : fallback;
}

/**
 * Canonical date-range formatter. Adapts to the kind of range:
 *
 *   { from: 16 Apr, to: 16 Apr }       →  "16 Apr 2026"           (single day)
 *   { from: 16 Apr, to: 30 Apr }       →  "16 – 30 Apr 2026"      (same month)
 *   { from: 16 Apr, to: 30 Jun }       →  "16 Apr – 30 Jun 2026"  (same year)
 *   { from: 16 Apr 2025, to: 30 Jun }  →  "16 Apr 2025 – 30 Jun 2026"
 *   { from: 16 Apr, to: null }          →  "From 16 Apr 2026"
 *   { from: null, to: 30 Apr }          →  "Until 30 Apr 2026"
 *   { from: null, to: null }            →  fallback (default '—')
 *
 * The em-dash (U+2013) separator and the UTC calendar fields match the
 * rest of the date helpers. Use everywhere a range is surfaced in chrome
 * — picker triggers, filter pills, audit-cycle detail, reports legends.
 */
export interface DateRangeLabels {
    /** Prefix for an open-ended start, e.g. "From" / «От». */
    from: string;
    /** Prefix for an open-ended end, e.g. "Until" / «До». */
    until: string;
}

/** The en-GB defaults, kept so existing callers need no change. */
const DEFAULT_RANGE_LABELS: DateRangeLabels = { from: 'From', until: 'Until' };

/** What `useDateFormat().formatDateRange` says for a range open at one end. */
const RANGE_LABELS: Record<Locale, DateRangeLabels> = {
    en: DEFAULT_RANGE_LABELS,
    bg: { from: 'От', until: 'До' },
};

/**
 * The calendar parts of an instant IN THE DISPLAY ZONE.
 *
 * ── why not `getUTCDate()` ──
 *
 * This function used `getUTCFullYear/Month/Date` to decide whether two
 * endpoints share a day, month or year, and then interpolated
 * `a.getUTCDate()` directly into a string whose other half came from a
 * Sofia-formatted formatter. Two bugs in one expression once the display zone
 * stopped being UTC:
 *
 *   · the COMPARISON asked the wrong zone. A range from 20:00Z to 22:00Z on
 *     16 April is 23:00 on the 16th and 01:00 on the 17th in Sofia — two
 *     different days — but UTC says one, so it rendered the single date
 *     "16 Apr" while the right endpoint was actually the 17th for the reader.
 *   · the DAY NUMBER was UTC while the month and year beside it were Sofia,
 *     so the two halves of one string could disagree.
 *
 * Both are invisible while the display zone IS UTC, which is why they
 * survived until now.
 */
const RANGE_PARTS_FMT = new Intl.DateTimeFormat('en-CA', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    timeZone: DISPLAY_TIME_ZONE,
});

function zonedParts(d: Date): { year: string; month: string; day: number } {
    // en-CA yields YYYY-MM-DD, which splits unambiguously.
    const [year, month, day] = RANGE_PARTS_FMT.format(d).split('-');
    return { year, month, day: Number(day) };
}

export interface FormatDateRangeOptions {
    fallback?: string;
    /** Translated prefixes for the open-ended cases. */
    labels?: DateRangeLabels;
}

function formatDateRangeIn(
    locale: Locale,
    from: string | Date | null | undefined,
    to: string | Date | null | undefined,
    options: FormatDateRangeOptions = {},
): string {
    const fallback = options.fallback ?? '—';
    const labels = options.labels ?? DEFAULT_RANGE_LABELS;
    const f = createDateFormatters(locale);
    const monthFmt = new Intl.DateTimeFormat(INTL_TAG[locale], {
        month: 'short',
        timeZone: DISPLAY_TIME_ZONE,
    });

    const fromD = toDate(from);
    const toD = toDate(to);

    if (!fromD && !toD) return fallback;
    if (fromD && !toD) return `${labels.from} ${f.formatDate(fromD)}`;
    if (!fromD && toD) return `${labels.until} ${f.formatDate(toD)}`;

    const a = fromD as Date;
    const b = toD as Date;
    const pa = zonedParts(a);
    const pb = zonedParts(b);

    const sameYear = pa.year === pb.year;
    const sameMonth = sameYear && pa.month === pb.month;
    const sameDay = sameMonth && pa.day === pb.day;

    if (sameDay) return f.formatDate(a);
    // "16 – 30 Apr 2026" — the left endpoint keeps only its day number.
    if (sameMonth) return `${pa.day} – ${f.formatDate(b)}`;
    // "16 Apr – 30 Jun 2026" — drop the year on the left endpoint only.
    if (sameYear) return `${pa.day} ${monthFmt.format(a)} – ${f.formatDate(b)}`;
    return `${f.formatDate(a)} – ${f.formatDate(b)}`;
}

/**
 * Adaptive range string. Defaults to en-GB labels and the app's display zone.
 *
 * Pass `options.labels` with translated prefixes for a localised surface —
 * the open-ended cases are the only prose here, and «От»/«До» cannot come
 * from Intl.
 */
export function formatDateRange(
    from: string | Date | null | undefined,
    to: string | Date | null | undefined,
    fallbackOrOptions: string | FormatDateRangeOptions = '—',
): string {
    const options: FormatDateRangeOptions =
        typeof fallbackOrOptions === 'string'
            ? { fallback: fallbackOrOptions }
            : fallbackOrOptions;
    return formatDateRangeIn('en', from, to, options);
}

// ─── Locale-bound formatters (P2.1b) ────────────────────────────────────────

/** The eight date helpers, bound to one locale. */
export interface DateFormatters {
    formatDate: (value: string | Date | null | undefined, fallback?: string) => string;
    formatDateTime: (value: string | Date | null | undefined, fallback?: string) => string;
    formatDateTimeLong: (value: string | Date | null | undefined, fallback?: string) => string;
    /** The hour alone, «14:32», where the day is already on the screen. */
    formatTime: (value: string | Date | null | undefined, fallback?: string) => string;
    formatDateShort: (value: string | Date | null | undefined, fallback?: string) => string;
    formatDateLong: (value: string | Date | null | undefined, fallback?: string) => string;
    formatDateCompact: (value: string | Date | null | undefined, fallback?: string) => string;
    formatDateRange: (
        from: string | Date | null | undefined,
        to: string | Date | null | undefined,
        fallback?: string,
    ) => string;
    formatChatTime: (
        value: string | Date | null | undefined,
        now: Date | null | undefined,
        fallback?: string,
    ) => string;
    formatQuantity: (
        value: number | null | undefined,
        unit?: string,
        options?: { maximumFractionDigits?: number },
        fallback?: string,
    ) => string;
    /**
     * A recurring calendar day from `MM-DD`, no year — «1 ноември». For a rule
     * that repeats every year (the nitrate programme's winter ban, #3547).
     * Built at UTC noon so no zone can move it to the day before.
     */
    formatDayMonth: (mmdd: string, fallback?: string) => string;
}

/**
 * One cache entry per locale.
 *
 * Bounded by construction: the key is `Locale`, a two-member union, so this
 * cannot grow past two entries however many requests arrive. A cache keyed on
 * an arbitrary string would be an unbounded-growth hazard on a server; this
 * one is not, and the type is what makes that true rather than a comment.
 */
const FORMATTER_CACHE = new Map<Locale, DateFormatters>();

/**
 * Build the helpers for one locale.
 *
 * ── why a factory and not a `locale` argument on each function ──
 *
 * There are 142 call sites across 73 files. A trailing parameter would mean
 * editing every CALL; a factory means editing each FILE's import once and
 * leaving the call expressions alone — roughly two lines per file instead of
 * a hundred and forty-two edits, each of which is a chance to change a
 * fallback or an argument order by accident.
 *
 * The module-level exports below keep working untouched, so nothing breaks
 * while call sites move over.
 */
export function createDateFormatters(locale: Locale): DateFormatters {
    const cached = FORMATTER_CACHE.get(locale);
    if (cached) return cached;

    const tag = INTL_TAG[locale];
    const compact = (opts: Intl.DateTimeFormatOptions): Intl.DateTimeFormat =>
        new Intl.DateTimeFormat(tag, { ...opts, timeZone: DISPLAY_TIME_ZONE });

    const dateFmt = compact({ day: '2-digit', month: 'short', year: 'numeric' });
    const dateTimeFmt = compact({
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
    });
    const dateTimeLongFmt = compact({
        weekday: 'long',
        day: 'numeric',
        month: 'long',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
    });
    const timeFmt = compact({ hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    const dateShortFmt = compact({ day: '2-digit', month: '2-digit', year: 'numeric' });
    const dateLongFmt = compact({ day: 'numeric', month: 'long', year: 'numeric' });
    const dateCompactFmt = compact({ day: 'numeric', month: 'short' });
    const dayMonthFmt = compact({ day: 'numeric', month: 'long' });

    /** Compact forms drop the Bulgarian «г.»; formal forms keep it. */
    const short = (f: Intl.DateTimeFormat) => (
        value: string | Date | null | undefined,
        fallback = '—',
    ): string => {
        const d = toDate(value);
        return d ? stripYearMarker(f.format(d)) : fallback;
    };
    const formal = (f: Intl.DateTimeFormat) => (
        value: string | Date | null | undefined,
        fallback = '—',
    ): string => {
        const d = toDate(value);
        return d ? f.format(d) : fallback;
    };

    const built: DateFormatters = {
        formatDate: short(dateFmt),
        formatDateTime: short(dateTimeFmt),
        formatTime: short(timeFmt),
        formatDateShort: short(dateShortFmt),
        formatDateCompact: short(dateCompactFmt),
        formatDateTimeLong: formal(dateTimeLongFmt),
        formatDateLong: formal(dateLongFmt),
        formatDateRange: (from, to, fallback = '—') =>
            formatDateRangeIn(locale, from, to, { fallback, labels: RANGE_LABELS[locale] }),
        formatChatTime: (value, now, fallback = '—') =>
            formatChatTime(value, now, locale, fallback),
        formatQuantity: (value, unit, options, fallback = '—') =>
            formatQuantity(value, unit, locale, options, fallback),
        formatDayMonth: (mmdd, fallback = '—') => {
            const m = /^(\d{2})-(\d{2})$/.exec(mmdd);
            if (!m) return fallback;
            const month = Number(m[1]);
            const day = Number(m[2]);
            const d = new Date(Date.UTC(2001, month - 1, day, 12));
            // A non-existent day (02-30) rolls into the next month — refuse it.
            if (d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return fallback;
            return dayMonthFmt.format(d);
        },
    };
    FORMATTER_CACHE.set(locale, built);
    return built;
}

/** Test seam: drop the per-locale cache. */
export function _resetFormatterCache(): void {
    FORMATTER_CACHE.clear();
}

// ─── Bulgarian chat time + quantities (P2.1) ─────────────────────────────────

/**
 * The calendar day an instant falls on, IN THE DISPLAY ZONE.
 *
 * `en-CA` because it yields `YYYY-MM-DD`, which compares as a string. Doing
 * this with `getDate()` would ask the HOST's zone and give the wrong answer on
 * a server running UTC — the same ambient-zone hazard the header describes,
 * one level down.
 */
const DAY_KEY_FMT = new Intl.DateTimeFormat('en-CA', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    timeZone: DISPLAY_TIME_ZONE,
});

/** `HH:mm` in the display zone, 24-hour — the form Bulgarian users expect. */
const TIME_FMT = new Intl.DateTimeFormat('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: DISPLAY_TIME_ZONE,
});

/**
 * Relative phrasing for a chat or feed timestamp.
 *
 * ── why Intl.RelativeTimeFormat and not date-fns ──
 *
 * `formatRelativeTime` above calls date-fns `formatDistance`, which renders
 * ENGLISH regardless of the user's language — "2 hours ago" to a Bulgarian
 * farmer. Fixing that with date-fns means importing and switching locale
 * bundles; `Intl` already ships the data.
 *
 * It also writes the copy for us, which is the part that matters for the
 * `no-hardcoded-ui-strings` ratchet: with `numeric: 'auto'` and
 * `style: 'short'`, `bg` yields «преди 5 мин», «вчера», «преди 3 ч», and even
 * «онзи ден» / «вдругиден». Hand-writing those would have put Cyrillic UI copy
 * in a .ts file, which the ratchet refuses — correctly, because then it could
 * never be translated.
 */
function relative(locale: string, value: number, unit: Intl.RelativeTimeFormatUnit): string {
    return new Intl.RelativeTimeFormat(locale, {
        numeric: 'auto',
        style: 'short',
    }).format(value, unit);
}

/**
 * A chat/feed timestamp: «преди 5 мин», «вчера, 14:20», «15.01.2026, 14:20».
 *
 * `now` is a REQUIRED argument rather than a `new Date()` inside, for the
 * reason `formatRelativeTime` already takes it: a relative string computed on
 * the server and re-computed on the client is a hydration mismatch by
 * construction. The caller owns the clock — on the client that is
 * `useHydratedNow()`, which is why `<TimestampTooltip>` exists.
 */
export function formatChatTime(
    value: string | Date | null | undefined,
    now: Date | null | undefined,
    locale = 'bg',
    fallback = '—',
): string {
    const d = toDate(value);
    if (!d || !now) return fallback;

    const deltaMs = now.getTime() - d.getTime();
    const seconds = Math.round(deltaMs / 1000);

    // Future timestamps are possible (clock skew between a phone and the
    // server) and must not render as a huge "ago". Intl handles the sign.
    if (seconds > -60 && seconds < 60) return relative(locale, -seconds, 'second');
    const minutes = Math.round(seconds / 60);
    if (minutes > -60 && minutes < 60) return relative(locale, -minutes, 'minute');

    const today = DAY_KEY_FMT.format(now);
    const then = DAY_KEY_FMT.format(d);
    // Same calendar day in SOFIA — not "within 24 hours", which would call
    // 23:00 yesterday "today" at 01:00.
    if (today === then) return TIME_FMT.format(d);

    const yesterday = DAY_KEY_FMT.format(new Date(now.getTime() - 86_400_000));
    if (then === yesterday) return `${relative(locale, -1, 'day')}, ${TIME_FMT.format(d)}`;

    // 2–6 days: still relative. Intl gives «преди 3 дни» / "3 days ago", and
    // «онзи ден» for exactly two.
    const days = Math.round(deltaMs / 86_400_000);
    if (days > -7 && days < 7) return relative(locale, -days, 'day');

    // Older than a week: a COMPACT date, not a full date plus a time.
    //
    // This returned `DATE_SHORT_FMT.format(d) + ', ' + TIME_FMT.format(d)` —
    // "30/09/2026, 15:43" — and the notifications-bell suite caught it: these
    // strings land in a 10px chip, and the case it failed exists to keep them
    // short tokens rather than raw dates. Two bugs in one line, in fact, since
    // `DATE_SHORT_FMT` is the MODULE-level en-GB formatter and would have
    // rendered an English date inside a Bulgarian feed.
    // `locale` here is either one of the app's `Locale` values or a raw Intl
    // tag — P2.1a's suite passes 'en-GB' directly — so the mapping is a
    // lookup with passthrough rather than an index that assumes membership.
    const tag = (INTL_TAG as Record<string, string | undefined>)[locale] ?? locale;
    return new Intl.DateTimeFormat(tag, {
        day: 'numeric',
        month: 'short',
        timeZone: DISPLAY_TIME_ZONE,
    }).format(d);
}

/**
 * A quantity with its unit: «1 234,5 т».
 *
 * ── two things Intl will not do, and the reasons they are not bugs ──
 *
 * 1. `useGrouping: 'always'` is REQUIRED. `bg` sets `minimumGroupingDigits: 2`,
 *    so a four-digit number groups only from 10000 by default — 1234.5 renders
 *    `1234,5`. The product shows tonnages in the low thousands constantly, so
 *    the separator is wanted there.
 *
 * 2. The unit is the CALLER's, from `t()`. `Intl.NumberFormat` rejects
 *    `tonne`, `metric-ton` AND `ton` outright (only `kilogram`/`gram` are in
 *    its sanctioned list, and they render Latin "kg"), so there is no way to
 *    get «т» out of Intl. Taking the translated string as an argument keeps
 *    this function pure and keeps the abbreviation in `messages/`, where it
 *    can be translated, instead of as Cyrillic in a .ts file.
 *
 * The separator between number and unit is U+00A0, a NO-BREAK space, so a
 * value never wraps away from its unit. Note bg's own group separator is also
 * U+00A0 — a test asserting a plain ASCII space passes nothing and the diff
 * looks identical, which is why the unit test spells the codepoints out.
 */
export function formatQuantity(
    value: number | null | undefined,
    unit?: string,
    locale = 'bg',
    options: { maximumFractionDigits?: number } = {},
    fallback = '—',
): string {
    if (value == null || !Number.isFinite(value)) return fallback;
    const n = new Intl.NumberFormat(locale, {
        useGrouping: 'always',
        maximumFractionDigits: options.maximumFractionDigits ?? 1,
    }).format(value);
    return unit ? `${n}\u00A0${unit}` : n;
}
