/**
 * The ZarnoBorsa fetch's own OUTCOME, beside its price handoff (#3081).
 *
 * `latest.json` is written only when a read succeeds, which is right — a
 * failed login must not replace the last good prices with nothing — and it
 * meant that every failure looked the same from the worker: the handoff
 * simply got old, and `zarnoborsa-pull` reported `stale`. Measured 2026-12-21:
 * the sidecar's login was refused on every run, and `/api/readyz` said
 * `reason: "stale"`, which sends an operator to the site's publishing schedule
 * rather than to the account.
 *
 * So the fetch writes `fetch-status.json` at the end of EVERY run that gets as
 * far as having credentials: `ok`, `login_refused`, or `failed` for anything
 * else (a timeout, a navigation error, a crash). The newest run therefore
 * always overwrites the last word, and a refusal cannot outlive a run that got
 * past the login. The pull reads the file when the handoff is stale or absent:
 * a refusal newer than the handoff, and itself recent, becomes
 * `reason: "login_refused"`.
 *
 * ## No text from the site is kept
 *
 * A refused login is described by the HTTP status and ONE of a small FIXED set
 * of categories, decided in memory by {@link classifyLoginRefusal} from what
 * the page said — and the page's words are then dropped. They are never
 * written to this file or to a log. An earlier version kept a "sanitised" copy
 * of the site's message, and every round of sanitising found another way the
 * submitted email or password could come back encoded (percent-encoding,
 * `\u` escapes, `&amp;#039;`, base64). The defence that cannot leak is not to
 * keep the text at all.
 *
 * PURE and dependency-free on purpose: the fetch BUNDLE imports this, and its
 * image provides `playwright` and nothing else
 * (`zarnoborsa-fetch-bundle-externals`).
 */

/** The status file's name, in the handoff's directory. */
export const ZARNOBORSA_FETCH_STATUS_FILE = 'fetch-status.json';

export type ZarnoBorsaFetchOutcome = 'ok' | 'login_refused' | 'failed';

/**
 * Why a login was refused, as far as the page let us tell — a CLOSED set, so
 * a log or a probe body can only ever carry one of these words.
 */
export const LOGIN_REFUSAL_CATEGORIES = [
    'credentials_rejected',
    'account_or_subscription',
    'blocked_or_captcha',
    'unknown',
] as const;
export type LoginRefusalCategory = (typeof LOGIN_REFUSAL_CATEGORIES)[number];

export interface ZarnoBorsaFetchStatus {
    /** ISO instant the run ended. */
    readonly at: string;
    readonly outcome: ZarnoBorsaFetchOutcome;
    /** The SiteLogin HTTP status, on a refusal. */
    readonly loginStatus?: number;
    /** Which kind of refusal, on a refusal. Never the site's own words. */
    readonly refusalCategory?: LoginRefusalCategory;
}

/**
 * Phrases, lower-cased, that put a refusal in a category. Bulgarian first,
 * because that is the site's language; English for a page served in it.
 * Checked in this ORDER, most specific first: a page that says both "too many
 * attempts" and "wrong password" is being rate-limited, and the password may
 * be fine.
 */
const PHRASES: ReadonlyArray<readonly [LoginRefusalCategory, readonly string[]]> = [
    ['blocked_or_captcha', [
        'captcha', 'робот', 'твърде много', 'прекалено много', 'опитайте по-късно',
        'блокиран', 'too many', 'try again later', 'access denied', 'blocked',
    ]],
    ['account_or_subscription', [
        'абонамент', 'изтекъл', 'изтече', 'неактивен', 'деактивиран', 'не е активиран',
        'потвърдете', 'subscription', 'expired', 'inactive', 'not activated', 'verify your',
    ]],
    // NOT the bare words «парола» / "password": every login FORM carries them
    // as a label, whatever the refusal was. A real message says what was
    // wrong with it, which these words catch.
    ['credentials_rejected', [
        'грешен', 'грешна', 'грешно', 'грешни', 'невалид', 'не съвпада', 'не съществува', 'няма потребител',
        'incorrect', 'invalid', 'wrong', 'does not exist', 'not found',
    ]],
];

/**
 * Put a refused login in ONE fixed category, from the status code and what the
 * page said — and keep nothing else. The texts are read here and discarded by
 * the caller; only the returned word may be written anywhere.
 */
export function classifyLoginRefusal(
    loginStatus: number | null | undefined,
    pageTexts: readonly (string | null | undefined)[],
): LoginRefusalCategory {
    if (loginStatus === 403 || loginStatus === 429) return 'blocked_or_captcha';
    const text = pageTexts
        .filter((t): t is string => typeof t === 'string' && !isWholePage(t))
        .join(' ')
        .toLowerCase();
    if (!text) return 'unknown';
    for (const [category, phrases] of PHRASES) {
        if (phrases.some((p) => text.includes(p))) return category;
    }
    return 'unknown';
}

/** Largest text still read as a MESSAGE rather than a page. */
export const MAX_MESSAGE_TEXT_LENGTH = 2048;

/**
 * Whether a text is a whole PAGE rather than a message. A SiteLogin body
 * that is the login page again says «Парола» in its form and may carry a
 * captcha script whatever the refusal was, so matching phrases in it labels
 * nearly every refusal the same. Such a text is ignored; the alert text, when
 * the page shows one, is what is classified.
 */
function isWholePage(text: string): boolean {
    if (text.length > MAX_MESSAGE_TEXT_LENGTH) return true;
    return /<\s*(form|html|script)\b/i.test(text);
}

/**
 * Read a status document defensively. Anything malformed is `null`: the pull
 * then falls back to its own verdict (`stale`), which is what it said before
 * this file existed — never a guess about why the fetch failed. A category
 * outside the closed set becomes `unknown`, so a hand-edited or future file
 * cannot put arbitrary text into a log line through this field.
 */
export function parseFetchStatus(raw: string): ZarnoBorsaFetchStatus | null {
    let doc: unknown;
    try {
        doc = JSON.parse(raw);
    } catch {
        return null;
    }
    if (!doc || typeof doc !== 'object') return null;
    const d = doc as Record<string, unknown>;
    if (typeof d.at !== 'string' || Number.isNaN(Date.parse(d.at))) return null;
    if (d.outcome !== 'ok' && d.outcome !== 'login_refused' && d.outcome !== 'failed') return null;
    const category = (LOGIN_REFUSAL_CATEGORIES as readonly unknown[]).includes(d.refusalCategory)
        ? (d.refusalCategory as LoginRefusalCategory)
        : 'unknown';
    return {
        at: d.at,
        outcome: d.outcome,
        ...(typeof d.loginStatus === 'number' ? { loginStatus: d.loginStatus } : {}),
        ...(d.outcome === 'login_refused' ? { refusalCategory: category } : {}),
    };
}
