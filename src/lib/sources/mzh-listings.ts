/**
 * The МЗХ pages that LIST each publication series — agri-saas#3146, second
 * slice (agrent-ios#639: "querying the МЗХ for new series content every day").
 *
 * ## Read off a listing page, never constructed
 *
 * #3136 measured that МЗХ document URLs cannot be built: the directory is the
 * publish date, the filename the document's own date, they differ, and some
 * carry a random suffix. So each series is found where МЗХ itself lists it.
 * Located 2026-11-17, each checked to return its documents:
 *
 * | series            | page                                                     |
 * |-------------------|----------------------------------------------------------|
 * | operativen-analiz | /bg/ikonomicheski-analizi/tekushi-operativni-analizi-…/  |
 * | technology-card   | /bg/sektori/rastenievadstvo/tehnologichni-karti/         |
 * | agraren-doklad    | /bg/politiki-i-programi/otcheti-i-dokladi/agraren-doklad/ |
 * | (news)            | /bg/press-center/novini/  — coupled-support rate orders  |
 * |                   |   and integrated-production guides, by TITLE             |
 *
 * The integrated-production guides and the coupled-support orders have no
 * listing page of their own that could be found; МЗХ announces both as news
 * («Определени са ставките за обвързаното подпомагане…»), so the news list is
 * read and a TITLE decides the series. A news item matching no series is not
 * recorded at all — this watches publications, not the press office.
 *
 * ## Added 2026-12-06 (#3399, owner: the «МЗХ» page should approach the
 * last hundred publications)
 *
 * | series         | page                                                   |
 * |----------------|--------------------------------------------------------|
 * | naredba        | /bg/normativni-aktove/naredbi/ — PDF and DOCX files    |
 * | proekt-na-akt  | /bg/normativni-aktove/proekti-na-normativni-aktove/    |
 * |                |   — one page per draft, linked under that path         |
 * | support-news   | /bg/press-center/novini/ again — support and payment   |
 * |                |   news, by TITLE, as its own listing (see `tag`)       |
 *
 * robots.txt disallows nothing (checked 2026-12-06); each run reads each page
 * once, the news list once for both of its listings.
 *
 * ## A listing that parses to NOTHING is a fault, not a quiet day
 *
 * Every listing carries documents (10–12 PDFs each when located), so zero
 * links means the page changed shape. The job reports that loudly rather
 * than recording "nothing new" — the `Agricultural_Land` → `Physical_Blocks`
 * rename (#3165) is what a silent zero from this publisher looks like.
 */

export const MZH_BASE = 'https://www.mzh.government.bg';

export interface MzhListing {
    /**
     * Stable key for the listing; also the series for a `pdf`, `documents`
     * or `pages` listing.
     */
    readonly key: string;
    readonly path: string;
    /**
     * - `pdf`: the PDFs the page links to.
     * - `documents`: its PDF, DOCX and DOC files (the ordinances, #3399).
     * - `pages`: the pages it links to UNDER its own path, one per document
     *   (the draft acts, #3399).
     * - `news`: news items, filed by TITLE (`classify`, else `newsSeries`).
     */
    readonly kind: 'pdf' | 'documents' | 'pages' | 'news';
    /**
     * A second listing over a page another listing already reads (#3399).
     *
     * A listing's FIRST read records its back catalogue as baseline, and
     * "read before" is keyed by the listing's identity. A new title rule added
     * to the news list that has been read for weeks would file every older
     * matching item as NEW, mailing the owner a flood and putting old news
     * on «Начало». A tag gives the rule an identity of its own
     * (`listingId`), so its first read is a first read.
     */
    readonly tag?: string;
    /** For `news`: the series a title announces, or null (not recorded). */
    readonly classify?: (title: string) => string | null;
}

/**
 * A listing's identity: where its reads and its documents are recorded. The
 * page's URL, with the tag as a fragment for a second listing over the same
 * page; never fetched as such (`readListing` fetches `path`).
 */
export function listingId(listing: MzhListing): string {
    return `${MZH_BASE}${listing.path}${listing.tag ? `#${listing.tag}` : ''}`;
}

/**
 * Support and payment news (#3399): payments, schemes, de minimis, state
 * aid, application windows. NOT a title the main news rules already file —
 * coupled-support orders keep their own series, and the same URL is
 * recorded once.
 */
export function supportNewsSeries(title: string): string | null {
    if (newsSeries(title) !== null) return null;
    return /плащан|подпомаган|де\s+минимис|de\s+minimis|държавн\S*\s+помощ|прием\S*\s+на\s+заявлени|схем\S*\s+за\s+(подпомагане|плащане)|интервенци/i.test(
        title,
    )
        ? 'support-news'
        : null;
}

export const MZH_LISTINGS: readonly MzhListing[] = [
    {
        key: 'operativen-analiz',
        path: '/bg/ikonomicheski-analizi/tekushi-operativni-analizi-za-osnovni-zemedelski-kulturi/',
        kind: 'pdf',
    },
    { key: 'technology-card', path: '/bg/sektori/rastenievadstvo/tehnologichni-karti/', kind: 'pdf' },
    { key: 'agraren-doklad', path: '/bg/politiki-i-programi/otcheti-i-dokladi/agraren-doklad/', kind: 'pdf' },
    { key: 'news', path: '/bg/press-center/novini/', kind: 'news' },
    { key: 'naredba', path: '/bg/normativni-aktove/naredbi/', kind: 'documents' },
    { key: 'proekt-na-akt', path: '/bg/normativni-aktove/proekti-na-normativni-aktove/', kind: 'pages' },
    {
        key: 'support-news',
        path: '/bg/press-center/novini/',
        kind: 'news',
        tag: 'support',
        classify: (title) => supportNewsSeries(title),
    },
];

/**
 * A news TITLE to the series it announces, or null. Both words must be there:
 * «ставк…» alone matches the transitional national aid for sheep, which is
 * not a coupled-support order.
 */
export const NEWS_SERIES: ReadonlyArray<{ series: string; test: (title: string) => boolean }> = [
    { series: 'coupled-support', test: (t) => /ставк/i.test(t) && /обвърза/i.test(t) },
    { series: 'integrated-production', test: (t) => /интегрирано\s+производство/i.test(t) },
    { series: 'technology-card', test: (t) => /технологичн\S*\s+карт/i.test(t) },
    { series: 'agraren-doklad', test: (t) => /аграрен\s+доклад/i.test(t) },
];

export function newsSeries(title: string): string | null {
    return NEWS_SERIES.find((s) => s.test(title))?.series ?? null;
}

/**
 * Every series a discovered document can be filed under, derived from the two
 * tables above rather than restated: a PDF listing files under its own key,
 * and a news item under the series its title matched. `news` itself is a
 * LISTING, never a series — a news item matching nothing is not recorded.
 *
 * Each one needs a Bulgarian name under `mzhDiscovery.series.*`, which the
 * owner's email and the farmers' feed (#3308) both show; a unit test holds
 * that, so a series added here without a name fails before it ships a slug.
 * Removing one does not remove its documents: see `RETIRED_MZH_SERIES`.
 */
export const MZH_SERIES: readonly string[] = [
    ...new Set([
        ...MZH_LISTINGS.filter((l) => l.kind !== 'news').map((l) => l.key),
        ...NEWS_SERIES.map((s) => s.series),
        // The support listing files under its own key (#3399).
        ...MZH_LISTINGS.filter((l) => l.kind === 'news' && l.classify).map((l) => l.key),
    ]),
];

/**
 * Series discovery NO LONGER files under, whose documents may still be in the
 * table. The farmers' feed (#3308) serves every non-baseline row whatever its
 * series, so a retired series keeps its catalogue name, or its old documents
 * reach «Начало» labelled with the raw slug.
 *
 * Retiring a series is therefore two edits: remove its listing or news rule
 * above, and add its key here. Never delete its name — the unit test that
 * checks the catalogue against the registry counts this list as registered.
 * Empty: nothing has been retired.
 */
export const RETIRED_MZH_SERIES: readonly string[] = [];

export interface ListedDocument {
    readonly url: string;
    readonly title: string | null;
}

const decode = (s: string): string =>
    s
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/g, ' ')
        .replace(/&quot;/g, '"')
        .replace(/&#39;|&#x27;/g, "'")
        .replace(/&laquo;/g, '«')
        .replace(/&raquo;/g, '»')
        .replace(/&amp;/g, '&')
        .replace(/\s+/g, ' ')
        .trim();

/**
 * МЗХ's own hostnames — the only ones a discovered document may live on. One
 * spelling for the parser below, which records nothing else, and for the
 * farmers' feed (#3308), which serves nothing else.
 */
export function isMzhHost(hostname: string): boolean {
    return hostname === new URL(MZH_BASE).hostname || hostname === 'mzh.government.bg';
}

function absolute(href: string, pageUrl: string): string | null {
    try {
        const u = new URL(href, pageUrl);
        // МЗХ's own documents only: a link to another site is not its series.
        if (!isMzhHost(u.hostname)) return null;
        u.hash = '';
        return u.toString();
    } catch {
        return null;
    }
}

/** Every PDF the page links to, once each, with its link text. */
export function listPdfLinks(html: string, pageUrl: string): ListedDocument[] {
    const out = new Map<string, ListedDocument>();
    for (const m of html.matchAll(/<a\b[^>]*\bhref\s*=\s*"([^"]+\.pdf)"[^>]*>([\s\S]*?)<\/a>/gi)) {
        const url = absolute(m[1] as string, pageUrl);
        if (!url || out.has(url)) continue;
        const text = decode(m[2] as string);
        out.set(url, { url, title: text === '' ? null : text });
    }
    return [...out.values()];
}

/**
 * Every PDF, DOCX and DOC the page links to, once each, with its link text
 * (#3399: the ordinances are published as Word files as often as PDFs).
 */
export function listDocumentLinks(html: string, pageUrl: string): ListedDocument[] {
    const out = new Map<string, ListedDocument>();
    for (const m of html.matchAll(/<a\b[^>]*\bhref\s*=\s*"([^"]+\.(?:pdf|docx?))"[^>]*>([\s\S]*?)<\/a>/gi)) {
        const url = absolute(m[1] as string, pageUrl);
        if (!url || out.has(url)) continue;
        const text = decode(m[2] as string);
        out.set(url, { url, title: text === '' ? null : text });
    }
    return [...out.values()];
}

/**
 * Every page the listing links to UNDER its own path, once each, with its
 * title (#3399: one page per draft act). The listing itself, its query
 * strings and anything elsewhere on the site are not documents.
 */
export function listPageLinks(html: string, pageUrl: string, path: string): ListedDocument[] {
    const out = new Map<string, ListedDocument>();
    const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(`<a\\b[^>]*\\bhref\\s*=\\s*"(${escaped}[^"?#/]+/)"[^>]*>([\\s\\S]*?)<\\/a>`, 'gi');
    for (const m of html.matchAll(pattern)) {
        const url = absolute(m[1] as string, pageUrl);
        const text = decode(m[2] as string);
        if (!url || text === '') continue;
        if (!out.has(url)) out.set(url, { url, title: text });
    }
    return [...out.values()];
}

/** Every news item on a news-list page, once each, with its title. */
export function listNewsItems(html: string, pageUrl: string): ListedDocument[] {
    const out = new Map<string, ListedDocument>();
    for (const m of html.matchAll(/<a\b[^>]*\bhref\s*=\s*"(\/bg\/press-center\/novini\/[^"?#]+\/)"[^>]*>([\s\S]*?)<\/a>/gi)) {
        const url = absolute(m[1] as string, pageUrl);
        const text = decode(m[2] as string);
        if (!url || text === '') continue;
        // The same item is linked twice (image and title); keep the titled one.
        if (!out.has(url)) out.set(url, { url, title: text });
    }
    return [...out.values()];
}
