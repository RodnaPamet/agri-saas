/**
 * Query-parameter parsing helpers for route handlers.
 *
 * The enterprise filter system (Epic 53) serialises a MULTI-select facet
 * as one comma-joined param — `filterStateToUrlParams` does
 * `values.join(',')`, so two selected statuses arrive as
 * `?status=DRAFT,ACTIVE`. A route that reads such a param with a bare
 * `searchParams.get('status')` gets the literal string `"DRAFT,ACTIVE"`.
 *
 * Handing that string to Prisma as an enum equality filter throws a
 * `PrismaClientValidationError` — a 500 that surfaces in the UI as an
 * empty table ("No results match your filters"), which reads as *zero
 * matches* rather than *the request failed*. Parse multi-value params
 * through `parseCsvEnumParam` instead: it validates every member and
 * fails as a clean 400, so an unknown value can never reach the query
 * layer.
 */

import { z } from 'zod';
import { badRequest, codedBadRequest } from '@/lib/errors/types';

/**
 * Parse a comma-separated multi-select query param into a validated,
 * de-duplicated array of enum members.
 *
 * @param raw    The raw param value (`searchParams.get(key)`).
 * @param schema A zod schema for ONE member — typically
 *               `z.nativeEnum(SomePrismaEnum)`.
 * @param label  Human-readable param name for the 400 message.
 *
 * @returns `undefined` when the param is absent or empty (so callers can
 *          spread it into a Prisma `where` and omit the filter entirely),
 *          otherwise the parsed members in first-seen order.
 *
 * @throws `badRequest` (400) if ANY member fails validation. Rejecting
 *         the whole request beats silently dropping the bad member:
 *         dropping it would quietly widen the result set past what the
 *         operator asked for, and a filter that lies is worse than one
 *         that errors.
 */
export function parseCsvEnumParam<T extends string>(
    raw: string | null | undefined,
    schema: z.ZodType<T>,
    label: string,
): T[] | undefined {
    if (raw == null) return undefined;

    const parts = raw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    if (parts.length === 0) return undefined;

    const out: T[] = [];
    for (const part of parts) {
        const parsed = schema.safeParse(part);
        if (!parsed.success) {
            throw badRequest(`Invalid ${label} filter value: "${part}"`);
        }
        if (!out.includes(parsed.data)) out.push(parsed.data);
    }
    return out;
}

/**
 * The non-enum sibling of `parseCsvEnumParam`, for multi-select facets whose
 * values are opaque IDs (a season, a field, a planting) rather than members
 * of a known set.
 *
 * Same defect, quieter symptom. An enum param handed a comma-joined string
 * throws a `PrismaClientValidationError` — a 500 the operator at least sees
 * as broken. An ID param is a plain `String` column, so Prisma accepts
 * `seasonId = "a,b"` happily and matches NOTHING: the table renders "No
 * records match your filters", which reads as *this farm has no harvest for
 * those two seasons* rather than *your filter never ran*. A wrong answer
 * that looks like an answer is the worse of the two.
 *
 * IDs cannot be validated against a value set the way enum members can, so
 * the checks here are structural: non-empty, bounded length, bounded count.
 * That is enough to keep a malformed param out of the query layer without
 * pretending to know which IDs exist — the tenant-scoped `where` already
 * decides that, and an ID belonging to another tenant simply matches no row.
 *
 * @returns `undefined` when absent/empty so callers can spread it into a
 *          Prisma `where` and omit the filter entirely.
 * @throws  `badRequest` (400) on a member that cannot be an ID, or on more
 *          members than a real multi-select produces.
 */
export function parseCsvIdParam(
    raw: string | null | undefined,
    label: string,
    opts: { maxValues?: number; maxLength?: number } = {},
): string[] | undefined {
    if (raw == null) return undefined;

    const maxValues = opts.maxValues ?? 100;
    const maxLength = opts.maxLength ?? 200;

    const parts = raw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    if (parts.length === 0) return undefined;

    if (parts.length > maxValues) {
        throw badRequest(`Too many ${label} filter values (max ${maxValues})`);
    }

    const out: string[] = [];
    for (const part of parts) {
        if (part.length > maxLength) {
            throw badRequest(`Invalid ${label} filter value: too long`);
        }
        if (!out.includes(part)) out.push(part);
    }
    return out;
}

// ─── Composable schema fields ───────────────────────────────────────
//
// The two parsers above are called imperatively, after `schema.parse(sp)`.
// That works, but it leaves the multi-select contract OUTSIDE the query
// schema — which is exactly where it went wrong across the app.
//
// `filterStateToUrlParams` comma-joins every `multiple: true` facet into ONE
// param (`?status=DRAFT,APPROVED`). A route whose schema declares that param
// as `z.enum([...])` rejects the comma-joined value and returns 400. A route
// that declares it `z.string()` is worse: the literal `"DRAFT,APPROVED"`
// reaches Prisma as an equality and matches nothing, so the list page renders
// its EMPTY state — a confident "no evidence matches" in response to a filter
// that never ran. A wrong answer that looks like an answer.
//
// The helpers below put the contract in the schema, where the facet's shape is
// declared and where the next person writing a route will see it.

/**
 * A multi-select enum facet, as one comma-joined query param.
 *
 * ```ts
 * const QuerySchema = z.object({
 *     status: csvEnumField(z.nativeEnum(EvidenceStatus)),   // → EvidenceStatus[] | undefined
 * });
 * ```
 *
 * Yields `undefined` for an absent or empty param — the caller must then OMIT
 * the filter rather than emitting `{ in: [] }`, which matches nothing and
 * turns a CLEARED facet into an empty table.
 */
export function csvEnumField<T extends string>(member: z.ZodType<T>) {
    return z.string().optional().transform((raw, ctx): T[] | undefined => {
        if (raw == null || raw.trim() === '') return undefined;
        const out: T[] = [];
        for (const part of raw.split(',').map((s) => s.trim()).filter(Boolean)) {
            const parsed = member.safeParse(part);
            if (!parsed.success) {
                ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Invalid filter value: "${part}"` });
                return z.NEVER;
            }
            if (!out.includes(parsed.data)) out.push(parsed.data);
        }
        return out.length > 0 ? out : undefined;
    });
}

/**
 * The opaque-ID sibling of {@link csvEnumField} — a season, a field, a user.
 *
 * IDs cannot be checked against a known value set, so the validation is
 * structural: non-empty, bounded length, bounded count. That is enough to keep
 * a malformed param out of the query layer without pretending to know which
 * ids exist; the tenant-scoped `where` already stops one tenant reading
 * another's rows by guessing.
 */
export function csvIdField(opts: { maxValues?: number; maxLength?: number } = {}) {
    const maxValues = opts.maxValues ?? 100;
    const maxLength = opts.maxLength ?? 200;
    return z.string().optional().transform((raw, ctx): string[] | undefined => {
        if (raw == null || raw.trim() === '') return undefined;
        const parts = raw.split(',').map((s) => s.trim()).filter(Boolean);
        if (parts.length === 0) return undefined;
        if (parts.length > maxValues) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Too many filter values (max ${maxValues})` });
            return z.NEVER;
        }
        const out: string[] = [];
        for (const part of parts) {
            if (part.length > maxLength) {
                ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Invalid filter value: too long' });
                return z.NEVER;
            }
            if (!out.includes(part)) out.push(part);
        }
        return out;
    });
}

/**
 * Parse a `dateRange` facet param into an inclusive UTC window.
 *
 * The Epic 53 `dateRange` facet serialises as ONE param holding a
 * `"YYYY-MM-DD|YYYY-MM-DD"` token (either side may be blank; `"|"` is the
 * empty sentinel). A route reading it with a bare `searchParams.get(key)`
 * receives that whole string, and passing it to Prisma as a DateTime
 * comparison throws — the same failure shape `parseCsvEnumParam` exists to
 * prevent, and with the same consequence: a 500 the list page renders as
 * its empty state, which reads as "no costs in that window" rather than
 * "the request failed".
 *
 * ── Why `to` is widened to end-of-day ───────────────────────────────
 *
 * The column is a `DateTime`, and a farmer picking "12 August" on both ends
 * means the whole of the 12th. A literal `lte: 2026-08-12T00:00:00Z` would
 * match only entries stamped exactly midnight — in practice, nothing. So
 * the upper bound becomes `23:59:59.999Z` of the chosen day. The lower
 * bound needs no such treatment: UTC midnight already includes the day.
 *
 * Both bounds are UTC because `parseYMD` is — the same anchoring the date
 * picker uses when it writes the token, so the day the farmer clicked is
 * the day the query filters on regardless of their timezone.
 *
 * @returns `undefined` when the param is absent, empty, or the `"|"`
 *          sentinel — so a cleared facet omits the filter rather than
 *          sending an unsatisfiable window.
 * @throws  `badRequest` (400) when either side is present but not a valid
 *          `YYYY-MM-DD` date. Rejecting beats silently dropping the bad
 *          bound, which would quietly widen the window past what was asked.
 */
export function parseDateRangeParam(
    raw: string | null | undefined,
    label: string,
): { from?: Date; to?: Date } | undefined {
    if (raw == null) return undefined;
    const token = raw.trim();
    if (token === '' || token === '|') return undefined;

    const [rawFrom = '', rawTo = ''] = token.split('|');
    const parseSide = (side: string, which: 'from' | 'to'): Date | undefined => {
        const s = side.trim();
        if (s === '') return undefined;
        // Shape first: `new Date('2026')` is a valid Date, and accepting it
        // would turn a typo into a silently different window.
        if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) {
            throw badRequest(`Invalid ${which} date in ${label}: expected YYYY-MM-DD`);
        }
        const d = new Date(`${s}T00:00:00.000Z`);
        // Round-trip, not just `isNaN`: JS ROLLS OVER an impossible day
        // (`2026-02-30` becomes 2 March) rather than rejecting it, so a
        // NaN check alone would silently filter on a date nobody asked for.
        if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) {
            throw badRequest(`Invalid ${which} date in ${label}`);
        }
        return d;
    };

    let from = parseSide(rawFrom, 'from');
    let to = parseSide(rawTo, 'to');
    if (from == null && to == null) return undefined;

    // An inverted window is a slip, not a request for zero rows — the
    // calendar orders its own output, but a hand-edited or shared URL need
    // not. Swap rather than return nothing.
    if (from && to && from.getTime() > to.getTime()) {
        [from, to] = [to, from];
    }
    if (to) {
        to = new Date(to.getTime() + 86_399_999);
    }
    return { ...(from ? { from } : {}), ...(to ? { to } : {}) };
}

/**
 * A `?limit=` value: a positive integer, or `undefined` when absent.
 *
 * ## The defect this exists for
 *
 * Four routes read the param as `limitRaw ? Number(limitRaw) : undefined`.
 * `Number('abc')` is `NaN`, and NaN then survives everything that looks like
 * it would stop it:
 *
 *     NaN ?? DEFAULT_PAGE_SIZE   -> NaN   (`??` catches null/undefined, NOT NaN)
 *     Math.max(NaN, 1)           -> NaN
 *     Math.min(NaN, 100)         -> NaN
 *     take: NaN + 1              -> NaN   -> Prisma validation error -> 500
 *
 * So `?limit=abc` returned 500 on a list read. The clamp in the usecase LOOKS
 * like the defence and is inert for exactly the input that needs it — the
 * whole chain is NaN-transparent.
 *
 * ## Why this REJECTS rather than falling back
 *
 * A silent default hides a client bug: the caller asked for something the
 * server cannot interpret and gets a normal-looking page back, so the mistake
 * surfaces as "why is my page size wrong" much later, if ever. `limit=abc` is
 * not a preference, it is a malformed request, and `parseCsvEnumParam` above
 * already sets the house precedent of 400 on an invalid member.
 *
 * TOO LARGE is different and is clamped, not rejected: a caller asking for
 * more than the ceiling has made a reasonable request the server declines to
 * serve in full, which is not the same as one it cannot read.
 *
 * ## …unless the route's contract says otherwise: `aboveMax: 'refuse'`
 *
 * Clamping is the default and stays the default. A route whose published
 * contract states a RANGE — `GET /mzh/documents` (#3308) documents
 * `limit` as 1..30 and an out-of-range value as a 400, because the phone was
 * built against exactly that — opts in to `aboveMax: 'refuse'`, and a value
 * over `max` is then the same coded `INVALID_LIMIT` with
 * `reason: 'out_of_range'` and the ceiling in `params.max`. Opt-in rather than
 * a new default because the clamping routes' callers are already in the wild,
 * and a page that used to be shortened would start failing.
 *
 * ## Why digits-only rather than parseInt
 *
 * `Number.parseInt('12abc', 10)` is 12 and `Number('0x10')` is 16, so both
 * accept values whose meaning the caller did not intend. `Number('')` and
 * `Number(' ')` are 0. A page size is digits; anything else is a typo worth
 * reporting.
 *
 * @param raw   The raw value (`searchParams.get('limit')`).
 * @param opts  `max` clamps the result (or bounds it, with `aboveMax:
 *              'refuse'`); `label` names the param in the 400.
 * Thrown CODED (`INVALID_LIMIT`): a client can translate a code, and the
 * English sentence is only the fallback for a code it does not recognise —
 * the same contract the coded helpers were added for, and the reason
 * server-authored prose is on a downward ratchet.
 *
 * @throws `codedBadRequest('INVALID_LIMIT')` (400) when present and not a
 *         positive integer, carrying `{ reason, label }` so the sentence is
 *         translated (#2059) — or, under `aboveMax: 'refuse'`, when above
 *         `max`, carrying `{ reason: 'out_of_range', label, max }`.
 *
 * The RECEIVED VALUE is deliberately not a param, though it stays in the
 * English template. `params` must never carry arbitrary client input: this
 * value is whatever a caller put in the query string, it reaches logs through
 * the error payload, and `?limit=` is set by client CODE rather than typed by
 * a person — so a translated sentence quoting it would help nobody while
 * widening what the product echoes back.
 */
export function parseLimitParam(
    raw: string | null,
    opts: { max?: number; label?: string; aboveMax?: 'clamp' | 'refuse' } = {},
): number | undefined {
    const label = opts.label ?? 'limit';
    const { max } = opts;
    if (raw === null) return undefined;
    const trimmed = raw.trim();
    if (trimmed === '') {
        throw codedBadRequest(
            'INVALID_LIMIT',
            `Invalid ${label}: it was empty. Omit it for the default, or send a positive integer.`,
            // `reason` is already a DISCRIMINATOR in `localizeErrorPayload`, so
            // this selects `errors.INVALID_LIMIT.empty` and the sentence is
            // translated rather than served as English prose (#2059).
            //
            // `label` is a WIRE PARAMETER NAME, not prose — the entry quotes it
            // as an identifier, so «параметъра „radius“» reads correctly
            // without the catalogue needing a sentence per caller.
            { reason: 'empty', label },
        );
    }
    if (!/^\d+$/.test(trimmed)) {
        throw codedBadRequest(
            'INVALID_LIMIT',
            `Invalid ${label}: must be a positive integer; received ${JSON.stringify(raw)}.`,
            { reason: 'not_an_integer', label },
        );
    }
    const n = Number(trimmed);
    // Checked BEFORE the safe-integer test, so a run of digits too long to be
    // exact reads as what it is — far above the ceiling — rather than as "not
    // an integer". `n >= 1` leaves `0` to the sentence below, which is true
    // of it.
    if (opts.aboveMax === 'refuse' && max !== undefined && n >= 1 && (!Number.isSafeInteger(n) || n > max)) {
        throw codedBadRequest(
            'INVALID_LIMIT',
            `Invalid ${label}: must be an integer from 1 to ${max}; received ${JSON.stringify(raw)}.`,
            // `max` is a NUMBER, which `localize.ts`'s rule admits into a
            // sentence; the received value stays out, for the docblock's reason.
            { reason: 'out_of_range', label, max },
        );
    }
    if (!Number.isSafeInteger(n) || n < 1) {
        throw codedBadRequest(
            'INVALID_LIMIT',
            `Invalid ${label}: must be a positive integer; received ${JSON.stringify(raw)}.`,
            { reason: 'not_an_integer', label },
        );
    }
    return max === undefined ? n : Math.min(n, max);
}

/**
 * The moderation handling-time window, in days — shared by both doors (#2735).
 *
 * Bounded, because an unbounded window is a different question: a lifetime
 * median hides a regression — a service that answered quickly for a year can be
 * failing this month and the all-time figure will not move for a long while.
 * 365 is the ceiling rather than Infinity so the scan stays bounded on a table
 * that only grows.
 *
 * ## It lived in the keyed route, and a second copy would have drifted
 *
 * `moderationHandlingStats` is now read through two doors — the platform-key
 * route for scripts and the session-gated console — and the figure they report
 * must be the same figure. Two local copies of the bound is the #1664 shape:
 * one spelling moves, the two doors answer different questions, and nothing
 * fails.
 *
 * ## It DEFAULTS on bad input rather than throwing, and it now SAYS SO (#3010)
 *
 * The default is preserved exactly as the keyed route behaved — owner ruling
 * 2026-11-16, chosen over narrowing the contract, because a script that has
 * been sending a junk `windowDays` for months keeps working. What changes is
 * that the fallback is no longer silent: the verdict carries
 * `windowDefaulted`, and both doors put it in the response, so a caller can
 * tell a figure they asked for from one they were given.
 *
 * That is the whole of the defect. The window is not *narrowed* on bad input
 * and never was — a supplied value is either honoured in full or replaced by
 * the default outright, which is why the field is `windowDefaulted` rather
 * than anything saying "clamped".
 *
 * **The sentence that stood here illustrated the bug with a case that cannot
 * happen**: "a moderator who asks for 90 days and silently receives 30". 90 is
 * inside `1..365`, so it is honoured, and a reader checking the claim against
 * the code would have found the code correct and the example wrong. The real
 * population is an out-of-range value (`400`), a non-integer (`30.5`), a
 * non-number (`ninety`) and an empty `?windowDays=` — every one of which used
 * to answer 30 with nothing in the payload saying it had.
 */
export const MODERATION_DEFAULT_WINDOW_DAYS = 30;
export const MODERATION_MAX_WINDOW_DAYS = 365;

/** What a door resolved a `windowDays` query parameter to, and whether it obeyed. */
export interface ModerationWindow {
    /** The window the figures are measured over, in days. Always `1..365`. */
    windowDays: number;
    /**
     * True when a `windowDays` was SUPPLIED and not honoured — so `windowDays`
     * above is the default rather than the answer to the question asked.
     *
     * False when the caller supplied nothing: a reader who passed no window
     * cannot misread the result as a window they chose, and reporting a
     * fallback there would make every default-window read look like a refusal.
     */
    windowDefaulted: boolean;
}

export function parseModerationWindow(raw: string | null): ModerationWindow {
    if (raw === null) {
        return { windowDays: MODERATION_DEFAULT_WINDOW_DAYS, windowDefaulted: false };
    }
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1 || n > MODERATION_MAX_WINDOW_DAYS) {
        return { windowDays: MODERATION_DEFAULT_WINDOW_DAYS, windowDefaulted: true };
    }
    return { windowDays: n, windowDefaulted: false };
}

/**
 * Attach the window verdict to a handling-stats payload.
 *
 * ONE spelling of the field name, for the reason the bound itself is shared: a
 * route that reported the fallback and a route that did not would be two doors
 * answering different questions about the same figure, which is the #1664 shape
 * and is exactly what #2735 extracted this parser to prevent. The payload
 * already carries `windowDays`; this is the half that says whether it was
 * asked for.
 */
export function withWindowVerdict<T extends object>(
    payload: T,
    window: ModerationWindow,
): T & { windowDefaulted: boolean } {
    return { ...payload, windowDefaulted: window.windowDefaulted };
}
