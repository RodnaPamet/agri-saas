/**
 * Replace a bearer token carried in a URL PATH with `:token`.
 *
 * An invite link and a map-tile URL authenticate by a path segment, and the
 * request path goes into every log line, trace span and error report. Works on
 * a bare path or a full URL, and on a percent-encoded copy inside a query
 * string (`/login?callbackUrl=%2Finvite%2F…`).
 *
 * The prefixes are the PUBLIC token routes. `/admin/invites/{id}` and
 * `/api/org/{slug}/invites/{id}` carry a row id, which authenticates nothing
 * and is what an operator searches the log for, so they stay readable.
 * `/invite` excludes `/invite/org/…`, whose token is one segment further on.
 */
const S = '(?:/|%2F)';
const TOKEN_ROUTES = new RegExp(
    `(${[
        `${S}api${S}invites`,
        `${S}api${S}org${S}invite`,
        `${S}invite${S}org`,
        `${S}invite(?!${S}org${S})`,
        `${S}api${S}public${S}index-tiles`,
    ].join('|')})(${S})(?!:token)(?:(?!%2F|%3F|%23|%26)[^/?#&\\s"'])+`,
    'gi',
);

export function maskPathTokens(value: string): string {
    return value.replace(TOKEN_ROUTES, '$1$2:token');
}

type Bag = Record<string, unknown> | undefined;

function maskStrings(bag: Bag): void {
    if (!bag) return;
    for (const [key, value] of Object.entries(bag)) {
        if (typeof value === 'string') bag[key] = maskPathTokens(value);
    }
}

/** The parts of a Sentry event that carry a page or request path. */
export interface PathBearingEvent {
    transaction?: string;
    request?: { url?: string };
    breadcrumbs?: Array<{ data?: Record<string, unknown>; message?: string }>;
    spans?: Array<{ description?: string; data?: object }>;
    contexts?: { trace?: { data?: object } };
}

/** Mask path tokens across one Sentry event, in place; returns the event. */
export function maskEventPathTokens<E extends PathBearingEvent>(event: E): E {
    if (event.transaction) event.transaction = maskPathTokens(event.transaction);
    if (event.request?.url) event.request.url = maskPathTokens(event.request.url);
    for (const crumb of event.breadcrumbs ?? []) {
        if (crumb.message) crumb.message = maskPathTokens(crumb.message);
        // `url` on a fetch, `from` / `to` on a navigation.
        maskStrings(crumb.data);
    }
    for (const span of event.spans ?? []) {
        if (span.description) span.description = maskPathTokens(span.description);
        maskStrings(span.data as Bag);
    }
    maskStrings(event.contexts?.trace?.data as Bag);
    return event;
}
