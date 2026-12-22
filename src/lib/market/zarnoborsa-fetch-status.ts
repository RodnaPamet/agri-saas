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
 * So the fetch also writes `fetch-status.json` on every run, and the pull
 * reads it when the handoff is stale or absent: a refusal newer than the
 * handoff becomes `reason: "login_refused"`.
 *
 * PURE and dependency-free on purpose: the fetch BUNDLE imports this, and its
 * image provides `playwright` and nothing else
 * (`zarnoborsa-fetch-bundle-externals`).
 */

/** The status file's name, in the handoff's directory. */
export const ZARNOBORSA_FETCH_STATUS_FILE = 'fetch-status.json';

export type ZarnoBorsaFetchOutcome = 'ok' | 'login_refused';

export interface ZarnoBorsaFetchStatus {
    /** ISO instant the run ended. */
    readonly at: string;
    readonly outcome: ZarnoBorsaFetchOutcome;
    /** The SiteLogin HTTP status, on a refusal. */
    readonly loginStatus?: number;
    /**
     * What the site said, bounded and sanitised by {@link sanitiseSiteMessage}.
     * Null when it said nothing readable. Never the email, the password or a
     * cookie.
     */
    readonly siteMessage?: string | null;
}

/** The longest site message kept. Enough for a sentence, not a page. */
export const SITE_MESSAGE_MAX = 160;

/**
 * Reduce whatever the site answered to one short, safe line.
 *
 * The input is UNTRUSTED (a third party's response) and may echo what was
 * submitted, so, in order:
 *   1. markup, scripts and styles are dropped and entities decoded once;
 *   2. every occurrence of each `secrets` value (the submitted email and
 *      password) is replaced, case-insensitively — a site that answers
 *      "no account for ivan@…" must not write the address into a log;
 *   3. anything shaped like an email address is replaced, for a secret that
 *      arrived re-encoded;
 *   4. any run of 24+ token characters is replaced — a session id, a CSRF
 *      token or a cookie value is that shape, and a human sentence is not;
 *   5. whitespace collapses and the result is cut to {@link SITE_MESSAGE_MAX}.
 *
 * Returns null for an empty result, so "the site said nothing" is not
 * reported as an empty string that reads like a cut-off message.
 */
const ENTITIES: Readonly<Record<string, string>> = {
    nbsp: ' ',
    amp: '&',
    lt: ' ',
    gt: ' ',
    quot: '"',
    '#39': "'",
};

export function sanitiseSiteMessage(
    raw: string | null | undefined,
    secrets: readonly (string | null | undefined)[] = [],
): string | null {
    if (!raw) return null;
    let text = raw
        // `[^>]*` before the `>`: an end tag may carry whitespace or junk
        // (`</script >`), and missing it would keep the script's body.
        .replace(/<script\b[\s\S]*?<\/script[^>]*>/gi, ' ')
        .replace(/<style\b[\s\S]*?<\/style[^>]*>/gi, ' ')
        .replace(/<[^>]*>/g, ' ')
        // ONE pass over the entities, so `&amp;lt;` decodes to `&lt;` and
        // stops there — decoding `&amp;` first and then `&lt;` would turn it
        // into `<`, which is double-unescaping.
        .replace(/&(nbsp|amp|lt|gt|quot|#39);/gi, (_m, name: string) => ENTITIES[name.toLowerCase()] ?? ' ')
        // And no angle bracket survives: a decoded `&lt;b&gt;` must not come
        // back as markup. This text goes to a log, not a page, but the rule is
        // cheap and makes the output plain text whatever it is shown in.
        .replace(/[<>]/g, ' ');
    for (const secret of secrets) {
        if (!secret) continue;
        const escaped = secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        text = text.replace(new RegExp(escaped, 'gi'), '[redacted]');
    }
    text = text
        .replace(/[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+/g, '[redacted]')
        .replace(/[A-Za-z0-9_\-+/=%]{24,}/g, '[redacted]')
        .replace(/\s+/g, ' ')
        .trim();
    if (!text) return null;
    return text.length > SITE_MESSAGE_MAX ? `${text.slice(0, SITE_MESSAGE_MAX - 1)}…` : text;
}

/**
 * Read a status document defensively. Anything malformed is `null`: the pull
 * then falls back to its own verdict (`stale`), which is what it said before
 * this file existed — never a guess about why the fetch failed.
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
    if (d.outcome !== 'ok' && d.outcome !== 'login_refused') return null;
    return {
        at: d.at,
        outcome: d.outcome,
        ...(typeof d.loginStatus === 'number' ? { loginStatus: d.loginStatus } : {}),
        ...(typeof d.siteMessage === 'string' || d.siteMessage === null
            ? { siteMessage: d.siteMessage as string | null }
            : {}),
    };
}
