/**
 * Find NEW documents on МЗХ's listing pages and email the owner about them —
 * agri-saas#3146, second slice (the server half of agrent-ios#639: "a cron job
 * for querying the МЗХ for new series content every day").
 *
 * In `jobs/` for `source-document-watch`'s reason: there is no farm, no
 * `RequestContext` and no policy to check — a publication is a global fact.
 *
 * ## Baseline first, then only what is new
 *
 * The first time a listing is read, everything already on it is recorded as
 * `baseline` and NOT announced: switching discovery on must not mail the owner
 * every bulletin back to 2017. From the second read on, a URL not yet recorded
 * is new. A listing is "first read" when it has no rows at all — so a listing
 * added to `MZH_LISTINGS` later baselines on its own first run too.
 *
 * ## The email is sent before anything is stamped
 *
 * `notifiedAt` is written only after `sendEmail` resolved, for
 * `notice-triage-alert`'s reason: a row marked notified on a failed send
 * removes the news from the only place it was waiting. With no address
 * configured nothing is sent and nothing is stamped, so setting the address
 * later announces what was found meanwhile.
 *
 * ## Zero must never be ambiguous
 *
 * A listing that cannot be fetched, or that parses to NO links, is reported
 * by name: every listing carried 10–12 documents when located, so a zero is a
 * changed page, not a quiet day. "Nothing new" is said only beside the count
 * of listings that were actually read.
 *
 * ## The summary is kept; the rest of the analysis is not (#3308)
 *
 * Every analysis that succeeds writes its `summary` — what the document IS —
 * onto the row, because farmers read these rows on «Начало»
 * (`GET /api/t/{slug}/mzh/documents`). `whatsNew` and `suggestions` stay in
 * the owner's email and nowhere else: they are advice about the PRODUCT, and
 * the table is a farmer-facing feed. The write happens as soon as the analysis
 * returns, before the email — the summary describes the document, not the
 * email — and it is best-effort, for the email's own reason: a failed write
 * is logged and the email still goes out. A summary that names the app is
 * owner advice in the wrong field, and is refused (`storeSummary`).
 *
 * Every document one run finds carries that run's instant as `firstSeenAt`,
 * and the rows go in listing by listing, each in МЗХ's page order — which is
 * the order the feed shows a run's finds in (see `listMzhDocuments`).
 */
import {
    analyseMzhDocument,
    type MzhDocumentAnalysis,
    type MzhDocumentToAnalyse,
} from '@/app-layer/ai/mzh-document-analyst';
import { env } from '@/env';
import { extractPdfText } from '@/lib/market/mzh-client';
import { translateFor } from '@/lib/i18n/server-messages';
import { RECIPIENT_FALLBACK_LOCALE } from '@/lib/email/recipient-locale';
import { sendEmail } from '@/lib/mailer';
import { logger } from '@/lib/observability/logger';
import { prisma } from '@/lib/prisma';
import { fetchPublicUrl } from '@/lib/security/safe-fetch';
import { sanitizePlainText } from '@/lib/security/sanitize';
import {
    MZH_BASE,
    MZH_LISTINGS,
    listDocumentLinks,
    listNewsItems,
    listPageLinks,
    listPdfLinks,
    listingId,
    newsSeries,
    type ListedDocument,
    type MzhListing,
} from '@/lib/sources/mzh-listings';
import { mzhSeriesLabel } from '@/lib/sources/mzh-series-label';

/** News pages read per run: МЗХ posts several items a day, ten to a page. */
export const NEWS_PAGES = 3;
const FETCH_TIMEOUT_MS = 30_000;
/** Rows named in one email; the rest are counted. */
const NAMED_LIMIT = 40;
/** Bound on the per-listing read of known URLs (`take:`, D2). */
const KNOWN_URLS_TAKE = 5_000;
/**
 * Documents ANALYSED per email (owner, 2026-11-26: "analyze the content and
 * ping me with suggested integrations"). МЗХ publishes a handful a week, so
 * this binds only on a burst; the rest are still named, without analysis.
 */
export const MZH_ANALYSE_PER_RUN = 5;
/**
 * Documents SUMMARISED per run that have no summary yet (#3396, owner
 * 2026-12-06: "all at once"). The email's analysis reaches only a NEW
 * document, so the back catalogue, and the documents analysed before
 * summaries were stored (#3312 landed after them), never got one. A run
 * catches up on every document still without one; after the first, that is
 * only what the email path could not read. Bounded so a burst of new
 * listings cannot turn one run into an unbounded spend.
 */
export const MZH_SUMMARISE_PER_RUN = 100;
const MAX_DOC_BYTES = 20 * 1024 * 1024;

export interface DiscoveryOptions {
    fetchImpl?: typeof fetchPublicUrl;
    now?: Date;
    /** Injected in tests; defaults to `pdftotext` and the model. */
    extractText?: (pdf: Buffer) => Promise<string>;
    analyse?: (doc: MzhDocumentToAnalyse) => Promise<MzhDocumentAnalysis | null>;
}

export interface ListingOutcome {
    readonly listing: string;
    readonly status: 'read' | 'unreachable' | 'empty';
    readonly listed: number;
    readonly baselined: number;
    readonly found: number;
    readonly detail?: string;
}

export interface DiscoveryResult {
    readonly listings: ListingOutcome[];
    readonly found: number;
    readonly notified: number;
    readonly mail: 'sent' | 'nothing-new' | 'no-address' | 'failed';
    /** Analyses that succeeded AND whose summary was stored for the feed. */
    readonly summarised: number;
    /** Back-catalogue summaries written this run (#3396). */
    readonly caughtUp: number;
}

async function fetchHtml(url: string, opts: DiscoveryOptions): Promise<string | { failure: string }> {
    try {
        const res = await (opts.fetchImpl ?? fetchPublicUrl)(url, {
            method: 'GET',
            timeoutMs: FETCH_TIMEOUT_MS,
            headers: { Accept: 'text/html' },
        });
        if (!res.ok) return { failure: `HTTP ${res.status}` };
        return await res.text();
    } catch (err) {
        return { failure: err instanceof Error ? err.message : String(err) };
    }
}

/**
 * One run's page reads, by URL: two listings over the news list (#3399) read
 * it once. A failure is remembered too, so the second listing reports the
 * same unreachable page rather than asking МЗХ again.
 */
type PageCache = Map<string, Promise<string | { failure: string }>>;

function fetchOnce(url: string, opts: DiscoveryOptions, cache: PageCache): Promise<string | { failure: string }> {
    let pending = cache.get(url);
    if (!pending) {
        pending = fetchHtml(url, opts);
        cache.set(url, pending);
    }
    return pending;
}

/** A listing's documents with the series each belongs to; null when unreadable. */
async function readListing(
    listing: MzhListing,
    opts: DiscoveryOptions,
    cache: PageCache = new Map(),
): Promise<{ docs: Array<ListedDocument & { series: string }>; listed: number } | { failure: string }> {
    const base = `${MZH_BASE}${listing.path}`;
    if (listing.kind !== 'news') {
        const html = await fetchOnce(base, opts, cache);
        if (typeof html !== 'string') return html;
        const docs =
            listing.kind === 'pdf'
                ? listPdfLinks(html, base)
                : listing.kind === 'documents'
                  ? listDocumentLinks(html, base)
                  : listPageLinks(html, base, listing.path);
        return { docs: docs.map((d) => ({ ...d, series: listing.key })), listed: docs.length };
    }
    const classify = listing.classify ?? newsSeries;
    const all: ListedDocument[] = [];
    for (let page = 1; page <= NEWS_PAGES; page += 1) {
        const url = page === 1 ? base : `${base}?page=${page}`;
        const html = await fetchOnce(url, opts, cache);
        if (typeof html !== 'string') {
            // The first page is the listing; a later page failing costs only
            // the older items, which earlier runs have already seen.
            if (page === 1) return html;
            break;
        }
        all.push(...listNewsItems(html, base));
    }
    const docs = all.flatMap((d) => {
        const series = classify(d.title ?? '');
        return series ? [{ ...d, series }] : [];
    });
    // `listed` counts every news item read, matched or not: it is the
    // positive control that the page still parses.
    return { docs, listed: all.length };
}

export async function runSourceDocumentDiscovery(opts: DiscoveryOptions = {}): Promise<DiscoveryResult> {
    const listings: ListingOutcome[] = [];
    // A listing's IDENTITY, not only its page (#3399): two listings over the
    // news list are read, and baselined, apart.
    const listingUrls = MZH_LISTINGS.map(listingId);
    const pages: PageCache = new Map();
    // ONE instant for every document this run finds, whichever listing it is
    // on: the feed's contract says documents found in one run share
    // `firstSeenAt` (#3308). The column default cannot give that — Prisma
    // stamps `@default(now())` itself, once per QUERY, and each listing is its
    // own `createMany`, an HTTP fetch or three after the last.
    const foundAt = opts.now ?? new Date();

    // Both reads hoisted out of the per-listing loop (D1): which listings have
    // been read before, and every URL already recorded for them.
    //
    // "First read" is a fact about the LISTING (`SourceListingRead`), not about
    // its rows: a news list read with no matching item leaves no row, and
    // judging by rows would baseline the next real order silently.
    const readBefore = new Set(
        (await prisma.sourceListingRead.findMany({
            where: { listingUrl: { in: listingUrls } },
            select: { listingUrl: true },
            take: listingUrls.length,
        })).map((r) => r.listingUrl),
    );
    const knownByListing = new Map<string, Set<string>>();
    for (const row of await prisma.sourceDocumentDiscovery.findMany({
        where: { listingUrl: { in: listingUrls } },
        select: { url: true, listingUrl: true },
        take: KNOWN_URLS_TAKE,
    })) {
        const set = knownByListing.get(row.listingUrl) ?? new Set<string>();
        set.add(row.url);
        knownByListing.set(row.listingUrl, set);
    }

    for (const listing of MZH_LISTINGS) {
        const listingUrl = listingId(listing);
        const read = await readListing(listing, opts, pages);
        if ('failure' in read) {
            listings.push({ listing: listing.key, status: 'unreachable', listed: 0, baselined: 0, found: 0, detail: read.failure });
            continue;
        }
        if (read.listed === 0) {
            listings.push({ listing: listing.key, status: 'empty', listed: 0, baselined: 0, found: 0 });
            continue;
        }

        const firstRead = !readBefore.has(listingUrl);
        const seen = knownByListing.get(listingUrl) ?? new Set<string>();
        const fresh = read.docs.filter((d) => !seen.has(d.url));
        if (fresh.length > 0) {
            await prisma.sourceDocumentDiscovery.createMany({
                // In page order: the feed breaks `firstSeenAt` ties by `id`
                // ascending, and Prisma's cuids grow with insertion order, so
                // this order is the one a farmer sees.
                data: fresh.map((d) => ({
                    url: d.url,
                    series: d.series,
                    listingUrl,
                    title: d.title,
                    baseline: firstRead,
                    firstSeenAt: foundAt,
                })),
                // The same PDF can sit on two listings; the first one keeps it.
                skipDuplicates: true,
            });
        }
        await prisma.sourceListingRead.upsert({
            where: { listingUrl },
            create: { listingUrl },
            update: { lastReadAt: opts.now ?? new Date() },
        });
        listings.push({
            listing: listing.key,
            status: 'read',
            listed: read.listed,
            baselined: firstRead ? fresh.length : 0,
            found: firstRead ? 0 : fresh.length,
        });
    }

    const found = listings.reduce((n, l) => n + l.found, 0);
    const pending = await prisma.sourceDocumentDiscovery.findMany({
        where: { baseline: false, notifiedAt: null },
        // Oldest run first, and inside a run in the order it read them — a
        // run's finds all tie on `firstSeenAt`, so without `id` the five that
        // get analysed would be whichever the sort happened to hand back.
        orderBy: [{ firstSeenAt: 'asc' }, { id: 'asc' }],
        take: KNOWN_URLS_TAKE,
        select: { id: true, url: true, series: true, title: true },
    });

    let mail: DiscoveryResult['mail'] = 'nothing-new';
    let notified = 0;
    let analysedCount = 0;
    let summarised = 0;
    const to = env.MZH_WATCH_NOTIFY_EMAIL;
    if (pending.length > 0 && !to) {
        mail = 'no-address';
        logger.warn('mzh-discovery.no_contact_address', {
            component: 'mzh-discovery',
            pending: pending.length,
            hint: 'Set MZH_WATCH_NOTIFY_EMAIL on the VM; nothing is stamped until it is set.',
        });
    } else if (pending.length > 0 && to) {
        const locale = RECIPIENT_FALLBACK_LOCALE;
        const subject = await translateFor(locale, 'mzhDiscovery.subject', { count: pending.length });
        const intro = await translateFor(locale, 'mzhDiscovery.intro', { count: pending.length });
        const lines: string[] = [];
        let analysed = 0;
        for (const [i, row] of pending.slice(0, NAMED_LIMIT).entries()) {
            const series = await mzhSeriesLabel(row.series, locale);
            lines.push(`• ${series}: ${row.title ?? row.url}`, `  ${row.url}`);
            if (i < MZH_ANALYSE_PER_RUN) {
                const analysis = await analyseDocument(row, opts);
                if (analysis) {
                    analysed += 1;
                    if (await storeSummary(row.id, analysis.summary, opts.now ?? new Date())) summarised += 1;
                    lines.push(...(await analysisLines(locale, analysis)));
                }
                lines.push('');
            }
        }
        analysedCount = analysed;
        const more = pending.length > NAMED_LIMIT
            ? [await translateFor(locale, 'mzhDiscovery.more', { count: pending.length - NAMED_LIMIT })]
            : [];
        try {
            await sendEmail({
                to,
                subject,
                text: [intro, '', ...lines, ...more].join('\n'),
                purpose: 'mzh-discovery',
            });
            const stamped = await prisma.sourceDocumentDiscovery.updateMany({
                where: { id: { in: pending.map((p) => p.id) } },
                data: { notifiedAt: opts.now ?? new Date() },
            });
            notified = stamped.count;
            mail = 'sent';
        } catch (err) {
            mail = 'failed';
            logger.error('mzh-discovery.send_failed', {
                component: 'mzh-discovery',
                pending: pending.length,
                error: err instanceof Error ? err.message : String(err),
            });
        }
    }

    const caughtUp = await summariseTheRest(opts);

    // One line with every denominator: which listings were read, which were
    // not and why, what was baselined, found and announced.
    const broken = listings.filter((l) => l.status !== 'read');
    const log = broken.length > 0 ? logger.warn.bind(logger) : logger.info.bind(logger);
    log('mzh-discovery.run', {
        component: 'mzh-discovery',
        listingsRead: listings.length - broken.length,
        listingsTotal: listings.length,
        broken: broken.map((l) => `${l.listing}:${l.status}${l.detail ? `(${l.detail})` : ''}`).join(',') || 'none',
        baselined: listings.reduce((n, l) => n + l.baselined, 0),
        found,
        notified,
        analysed: analysedCount,
        // Beside `analysed`, so a summary that failed to STORE reads as the
        // gap between the two rather than as a quiet feed.
        summarised,
        caughtUp,
        mail,
    });

    return { listings, found, notified, mail, summarised, caughtUp };
}

/**
 * Summaries for every document the model has never answered for (#3396):
 * the back catalogue, and anything the email path did not reach. Newest
 * first, so the page fills from the top. Summary only — nothing is emailed,
 * and the analysis's suggestions are dropped as `storeSummary` drops them.
 *
 * "Never answered for" is `analysedAt` NULL, which `storeSummary` stamps
 * whenever the model answered — a refused summary included — so a document
 * is paid for once. One with no readable text (a Word file, a page that will
 * not load) never reaches the model and is tried again next run, at the cost
 * of a fetch.
 */
async function summariseTheRest(opts: DiscoveryOptions): Promise<number> {
    const rows = await prisma.sourceDocumentDiscovery.findMany({
        where: { summary: null, analysedAt: null },
        orderBy: [{ firstSeenAt: 'desc' }, { id: 'asc' }],
        take: MZH_SUMMARISE_PER_RUN,
        select: { id: true, url: true, series: true, title: true },
    });
    let written = 0;
    for (const row of rows) {
        const analysis = await analyseDocument(row, opts);
        if (!analysis) continue;
        if (await storeSummary(row.id, analysis.summary, opts.now ?? new Date())) written += 1;
    }
    return written;
}

/**
 * The app's name, in either script: the model writes Bulgarian and may
 * transliterate it. Deliberately NOT «приложение» — in an МЗХ document that
 * word is usually an annex («Приложение № 1»), so matching it would refuse
 * honest summaries of orders that have one.
 */
const NAMES_THE_APP = /agrent|агрент/i;

/**
 * Keep a document's summary for the farmers' feed (#3308). Returns whether it
 * was stored.
 *
 * The summary ONLY — the caller holds the whole analysis, and this signature
 * is what keeps `whatsNew` and `suggestions` out: they are advice to the
 * Agrent owner and must never reach a farmer's screen.
 *
 * Stored as plain text. The model wrote it after reading a document we do not
 * control, so markup in it is either noise or somebody's attempt; the feed is
 * rendered as text and stays text. An answer that is nothing BUT markup
 * stores nothing rather than an empty string, which a client would render as a
 * blank line.
 *
 * A summary that names the app is REFUSED (`NAMES_THE_APP`). The model is
 * asked to describe the document for farmers, but the rest of its brief is
 * advice to the owner about Agrent, and nothing else checks which of the two
 * it wrote here. A summary that says what Agrent already uses or should add
 * is that advice, and it would reach every farm's «Начало». Refused, it is
 * logged and still goes to the owner in the email.
 *
 * Best-effort: a failed write is logged and the email still goes out.
 */
async function storeSummary(id: string, summary: string, at: Date): Promise<boolean> {
    const text = sanitizePlainText(summary);
    const refused = !text ? 'empty' : NAMES_THE_APP.test(text) ? 'names-the-app' : null;
    if (refused) {
        logger.warn('mzh-discovery.summary_refused', { component: 'mzh-discovery', id, reason: refused });
        // The model DID answer: stamped, so the catch-up does not pay for the
        // same document every day (#3396). The summary stays empty.
        await prisma.sourceDocumentDiscovery
            .update({ where: { id }, data: { analysedAt: at } })
            .catch(() => undefined);
        return false;
    }
    try {
        await prisma.sourceDocumentDiscovery.update({
            where: { id },
            data: { summary: text, analysedAt: at },
        });
        return true;
    } catch (err) {
        logger.warn('mzh-discovery.summary_not_stored', {
            component: 'mzh-discovery',
            id,
            error: err instanceof Error ? err.message : String(err),
        });
        return false;
    }
}

/**
 * The document's text for the analysis: a PDF through `pdftotext`, a news
 * item's page stripped to its words. Best-effort — any failure is logged and
 * the email names the document without an analysis.
 */
async function documentText(url: string, opts: DiscoveryOptions): Promise<string | null> {
    try {
        const res = await (opts.fetchImpl ?? fetchPublicUrl)(url, {
            method: 'GET',
            timeoutMs: FETCH_TIMEOUT_MS,
            headers: { Accept: 'application/pdf,text/html' },
        });
        if (!res.ok) return null;
        const bytes = Buffer.from(await res.arrayBuffer());
        if (bytes.byteLength > MAX_DOC_BYTES) return null;
        if (url.toLowerCase().endsWith('.pdf') || bytes.subarray(0, 4).toString('latin1') === '%PDF') {
            return await (opts.extractText ?? extractPdfText)(bytes);
        }
        // A Word file (the ordinances, #3399) is a zip or an OLE container,
        // not a page: read as HTML it is binary noise, and a model handed
        // noise writes a confident summary of nothing. No text, so no
        // analysis — the document is listed with its title alone.
        if (isWordFile(url, bytes)) return null;
        return htmlToText(bytes.toString('utf8'));
    } catch (err) {
        logger.warn('mzh-discovery.document_unreadable', {
            component: 'mzh-discovery',
            url,
            error: err instanceof Error ? err.message : String(err),
        });
        return null;
    }
}

/** A DOCX (zip, `PK`) or DOC (OLE, `D0 CF 11 E0`) by its name or its first bytes. */
export function isWordFile(url: string, bytes: Buffer): boolean {
    const name = url.toLowerCase();
    if (name.endsWith('.docx') || name.endsWith('.doc')) return true;
    const head = bytes.subarray(0, 4);
    return head.toString('latin1').startsWith('PK') || head.equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0]));
}

/** A page's visible words: scripts, styles and tags dropped, entities decoded. */
export function htmlToText(html: string): string {
    return html
        .replace(/<(script|style|nav|header|footer)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
        .replace(/<br\s*\/?>|<\/(p|div|li|h\d|tr)>/gi, '\n')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/g, ' ')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&')
        .replace(/[ \t]+/g, ' ')
        .replace(/\n\s*\n+/g, '\n')
        .trim();
}

async function analyseDocument(
    row: { url: string; series: string; title: string | null },
    opts: DiscoveryOptions,
): Promise<MzhDocumentAnalysis | null> {
    const text = await documentText(row.url, opts);
    if (!text) return null;
    return (opts.analyse ?? analyseMzhDocument)({ series: row.series, title: row.title, url: row.url, text });
}

/** The analysis under its document, in the email's language. */
async function analysisLines(locale: typeof RECIPIENT_FALLBACK_LOCALE, a: MzhDocumentAnalysis): Promise<string[]> {
    const out = [`  ${a.summary}`];
    if (a.whatsNew) out.push(`  ${await translateFor(locale, 'mzhDiscovery.analysis.new')}: ${a.whatsNew}`);
    if (a.suggestions.length === 0) {
        out.push(`  ${await translateFor(locale, 'mzhDiscovery.analysis.none')}`);
    } else {
        out.push(`  ${await translateFor(locale, 'mzhDiscovery.analysis.suggestions')}:`);
        for (const s of a.suggestions) {
            const area = await translateFor(locale, `mzhDiscovery.analysis.area.${s.area}`);
            out.push(`   – [${area}] ${s.title}: ${s.detail}`);
        }
    }
    return out;
}
