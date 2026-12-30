/**
 * Link cards in a direct conversation — P8.6 (#2800).
 *
 * A card is a SNAPSHOT of a third-party page at a moment, taken when the
 * message is sent and never refreshed. Re-fetching later would silently
 * rewrite what two people discussed, which is why `linkFetchedAt` is stored
 * beside it.
 *
 * ## Fetched SYNCHRONOUSLY, and best-effort
 *
 * The house pattern for an external fetch is a job — soil goes to SoilGrids on
 * BullMQ, `notice-score` is scheduled. This one is in the request path instead,
 * and the reason is that the card is OPTIONAL: if the fetch fails, times out,
 * or the page has no metadata, the message sends with `linkUrl` set and no
 * title. There is no state to design for "the card arrives later", no second
 * realtime publish, and no job that can silently stop running.
 *
 * What makes that safe is the bound. `fetchPublicUrl` carries a timeout, the
 * response is read under a byte cap, and every failure path returns a card
 * with nothing in it rather than throwing — so the worst case for a sender is
 * the timeout, not a refused send.
 *
 * ## The host policy runs at EVERY HOP, which is the whole point
 *
 * `fetch` follows redirects by default, so a check before the call validates
 * the URL the CALLER chose while the RESPONDER chooses where the request
 * lands — measured in this repo: a `302` to `http://127.0.0.1:9/` is followed.
 * `fetchPublicUrl` takes the redirect loop back (`redirect: 'manual'`) and
 * re-runs BOTH layers per hop: `checkWebhookUrl` (scheme plus literal host)
 * and `assertPublicAddress` (resolves DNS with `{ all: true }`, refuses if ANY
 * address is private, bounded, fails CLOSED on a resolve error).
 *
 * A scheme pin is NOT an SSRF guard — `https://169.254.169.254/` passes it —
 * which is why the payload schema's `httpsUrl()` is a contract narrowing and
 * this is the control.
 *
 * ## Whatever comes back is UNTRUSTED TEXT
 *
 * Sanitised ONCE, by the CALLER at the write — not here (#2874). The reason
 * is now C.5 placement alone; the *harm* that motivated it is gone, and
 * `clean` below records what changed. `sanitizePlainText` TRIMS
 * since #1825, and a zero-width space survives it and is still truthy — so a
 * title of nothing but U+200B is possible and renders as an empty card rather
 * than as absent. Accepted rather than fixed, because widening past
 * `String.trim` means deciding which characters count as blank.
 */
import { codedBadRequest } from '@/lib/errors/types';
import { logger } from '@/lib/observability/logger';
import { sanitizePlainText } from '@/lib/security/sanitize';
import { fetchPublicUrl } from '@/lib/security/safe-fetch';

/**
 * How long the sender waits. Short on purpose: the card is optional and the
 * message is not, so a slow third-party server costs a missing preview rather
 * than a visibly stuck send.
 */
export const LINK_CARD_TIMEOUT_MS = 3_000;

/**
 * How much of the page is read. Metadata lives in `<head>`, so the first
 * 128 KB is generous — and a cap is what stops a hostile server streaming
 * forever inside the timeout.
 */
export const LINK_CARD_MAX_BYTES = 128 * 1024;

/** Stored lengths, so a hostile page cannot write a novel into a column. */
export const LINK_TITLE_MAX = 200;
export const LINK_DESCRIPTION_MAX = 500;

export interface LinkCard {
    readonly url: string;
    /**
     * UNSANITISED third-party text, trimmed and capped. The caller sanitises
     * at the write — see `clean` below and #2874. Never render one of these
     * without `sanitizePlainText`.
     */
    readonly title: string | null;
    readonly description: string | null;
    readonly fetchedAt: Date | null;
}

/** An `https:` URL, or a refusal. The payload schema narrows this too. */
export function requireHttpsUrl(raw: string): string {
    let parsed: URL;
    try {
        parsed = new URL(raw);
    } catch {
        throw codedBadRequest('DM_LINK_URL_INVALID', 'That is not a link we can read.');
    }
    // `https:` only, checked here as well as in the schema. The schema is the
    // contract; this is the function that actually fetches, and a second
    // caller arriving without the schema is the case this covers.
    if (parsed.protocol !== 'https:') {
        throw codedBadRequest('DM_LINK_URL_INVALID', 'That is not a link we can read.');
    }
    return parsed.toString();
}

/** Read at most `LINK_CARD_MAX_BYTES` of a response body as text. */
async function readCapped(res: Response): Promise<string> {
    const reader = res.body?.getReader();
    if (!reader) return '';
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        chunks.push(value);
        total += value.byteLength;
        if (total >= LINK_CARD_MAX_BYTES) {
            // Cancelled rather than drained: a hostile server streaming
            // forever is bounded by the timeout, but there is no reason to
            // keep reading bytes already past the cap.
            await reader.cancel().catch(() => undefined);
            break;
        }
    }
    return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
}

/**
 * The longest opening tag that is read. A description can run to a few
 * thousand characters; past this the tag is given up on and the reading goes
 * on AFTER what was read of it, so no part of the page is read twice.
 */
const TAG_MAX_CHARS = 16 * 1024;

const SPACE = /\s/;

/**
 * The attributes of the opening tag whose name ends at `from`, and where the
 * reading stopped. `closed` is false when no `>` outside a quoted value came
 * within `TAG_MAX_CHARS`.
 *
 * Read by hand and aware of quotes, because a value may hold a `>`.
 */
function readTag(html: string, from: number): { end: number; closed: boolean; attributes: Map<string, string> } {
    const attributes = new Map<string, string>();
    const limit = Math.min(html.length, from + TAG_MAX_CHARS);
    let i = from;
    while (i < limit) {
        const c = html[i];
        if (c === '>') return { end: i, closed: true, attributes };
        if (c === '/' || SPACE.test(c)) {
            i += 1;
            continue;
        }
        const nameStart = i;
        while (i < limit && !'=>/'.includes(html[i]) && !SPACE.test(html[i])) i += 1;
        const name = html.slice(nameStart, i).toLowerCase();
        while (i < limit && SPACE.test(html[i])) i += 1;
        if (html[i] !== '=') {
            if (i === nameStart) i += 1;
            continue;
        }
        i += 1;
        while (i < limit && SPACE.test(html[i])) i += 1;
        let value: string;
        if (html[i] === '"' || html[i] === "'") {
            const close = html.indexOf(html[i], i + 1);
            if (close === -1 || close >= limit) break;
            value = html.slice(i + 1, close);
            i = close + 1;
        } else {
            const valueStart = i;
            while (i < limit && html[i] !== '>' && !SPACE.test(html[i])) i += 1;
            value = html.slice(valueStart, i);
        }
        if (name && !attributes.has(name)) attributes.set(name, value);
    }
    return { end: limit, closed: false, attributes };
}

/**
 * Every `<meta>` of the page, by its `property` or `name`: the first value
 * each one gives.
 *
 * ONE PASS over the page, and each tag is read on its own. This used to be a
 * regular expression per name over the whole page, and those took time that
 * grew with the square of the page's size on a page with no match: the page
 * is somebody else's, and the search runs in the web process, where nothing
 * else is answered meanwhile. `tests/unit/dm-link-card-extract.test.ts` times
 * it on such pages.
 *
 * Still no HTML parser: the value goes straight to `sanitizePlainText` at the
 * write, so a malformed tag costs a wrong title and nothing else.
 */
function metaValues(html: string): Map<string, string> {
    const found = new Map<string, string>();
    const opening = /<meta\b/gi;
    while (opening.exec(html)) {
        const tag = readTag(html, opening.lastIndex);
        opening.lastIndex = tag.end;
        if (!tag.closed) continue;
        const key = (tag.attributes.get('property') ?? tag.attributes.get('name'))?.toLowerCase();
        const content = tag.attributes.get('content');
        if (key && content && !found.has(key)) found.set(key, content);
    }
    return found;
}

/** The first `<title>` that holds plain text. */
function titleText(html: string): string | null {
    const opening = /<title\b/gi;
    while (opening.exec(html)) {
        const tag = readTag(html, opening.lastIndex);
        opening.lastIndex = tag.end;
        if (!tag.closed) continue;
        const end = tag.end;
        // Each search for the next `<` stops at or before the next `<title`,
        // so together they read the page once.
        const close = html.indexOf('<', end + 1);
        if (close === -1) return null;
        opening.lastIndex = close;
        if (html.slice(close, close + 8).toLowerCase() === '</title>') return html.slice(end + 1, close);
    }
    return null;
}

/**
 * The title and description a page gives for itself, Open Graph preferred.
 * UNSANITISED, as `LinkCard` says.
 *
 * Exported with an `_` prefix as a test seam, as `_fetchCardAt` is.
 */
export function _extractCardText(html: string): { title: string | null; description: string | null } {
    const meta = metaValues(html);
    const first = (names: readonly string[]) => names.map((n) => meta.get(n)).find((v) => v) ?? null;
    return {
        title: first(['og:title', 'twitter:title']) ?? titleText(html),
        description: first(['og:description', 'twitter:description', 'description']),
    };
}

/**
 * TRIM AND CAP ONLY. The sanitising happens ONCE, at the write (#2874).
 *
 * This used to call `sanitizePlainText` here as well, and `sendDirectMessage`
 * called it again by name at the write — two passes over one value, defended
 * as free because the function is "idempotent". It was not, and #2874 measured
 * the harm: each pass stripped tags and THEN decoded one level of HTML
 * entities, so a second pass walked an encoded payload one step CLOSER to
 * markup.
 *
 *     `&amp;lt;script&amp;gt;a&amp;lt;/script&amp;gt;`
 *        pass 1 → `&lt;script&gt;a&lt;/script&gt;`   (inert text)
 *        pass 2 → `<script>a</script>`               (STORED markup)
 *
 * **#2854 made the function idempotent** — it decodes to a FIXED POINT before
 * stripping — so a second pass is now harmless and that measurement no longer
 * reproduces. The conclusion is unchanged and the reason is narrower: one pass,
 * because a second buys nothing, not because it corrupts. The history stays
 * because it is why the call sits where it does.
 *
 * One pass it is, and it lives at the WRITE rather than here: C.5 puts
 * sanitising at the usecase, and `sanitize-rich-text-coverage` verifies the
 * field BY NAME there — which is a check that the boundary form cannot get
 * (it would need a `SEAM_COVERED` entry, and an exemption describing a seam
 * can outlive the seam).
 *
 * So a `LinkCard` carries UNSANITISED text, and its one consumer writes it
 * through `sanitizePlainText`. The type says so; any second consumer owes the
 * same call.
 *
 * Capping BEFORE sanitising is safe in the one direction that matters:
 * sanitising only ever shortens, so the stored value is still within `max`.
 */
function clean(raw: string | null, max: number): string | null {
    if (raw === null) return null;
    const text = raw.trim();
    if (!text) return null;
    return text.length > max ? text.slice(0, max) : text;
}

/**
 * Fetch one link card. NEVER throws for a fetch failure.
 *
 * The URL itself is validated and can throw — a caller passing something that
 * is not `https:` is a bad request. Everything after that is best-effort: a
 * refused host, a timeout, a non-2xx, a page with no metadata and a body that
 * is not HTML all produce a card carrying the URL and nothing else.
 */
export async function fetchLinkCard(rawUrl: string): Promise<LinkCard> {
    return _fetchCardAt(requireHttpsUrl(rawUrl));
}

/**
 * The bounded fetch, given an ALREADY-VALIDATED URL. Callers use
 * `fetchLinkCard`.
 *
 * Exported with an `_` prefix as a TEST SEAM — the `_resetDnsVerdictCache`
 * precedent one module over. The suite that proves the per-hop refusal has to
 * drive a real `http.Server` on loopback, because the subject is what undici
 * does with a `Location` header and a mocked fetch would assert my
 * understanding of undici back to me. `requireHttpsUrl` correctly refuses
 * that URL, so the scheme contract and the fetch are separate functions:
 * each is then testable WITHOUT an env-conditional hole in either, which is
 * what a `NODE_ENV`-gated loopback exemption inside the scheme pin would be.
 */
export async function _fetchCardAt(url: string): Promise<LinkCard> {
    try {
        const res = await fetchPublicUrl(url, {
            timeoutMs: LINK_CARD_TIMEOUT_MS,
            // A browser-ish accept header, so a server that negotiates sends
            // HTML rather than its API representation.
            headers: { accept: 'text/html,application/xhtml+xml' },
        });

        if (!res.ok) return { url, title: null, description: null, fetchedAt: new Date() };

        const type = res.headers.get('content-type') ?? '';
        if (!/^text\/html|^application\/xhtml\+xml/i.test(type)) {
            // Not a page. Reading an image or a PDF looking for `<meta>` would
            // be pointless and would pull its bytes through the request path.
            return { url, title: null, description: null, fetchedAt: new Date() };
        }

        const found = _extractCardText(await readCapped(res));
        return {
            url,
            title: clean(found.title, LINK_TITLE_MAX),
            description: clean(found.description, LINK_DESCRIPTION_MAX),
            fetchedAt: new Date(),
        };
    } catch (err) {
        // Includes `BlockedRequestError` — a URL that resolved to a private
        // address, at the FIRST hop or any later one. Logged without the host,
        // because a refusal naming what it refused is a probe's answer.
        logger.info('dm.link_card_unavailable', {
            component: 'direct-message-link-cards',
            reason: err instanceof Error ? err.name : 'unknown',
        });
        return { url, title: null, description: null, fetchedAt: null };
    }
}
