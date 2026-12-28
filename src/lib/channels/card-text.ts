/**
 * A channel card's displayed text, composed from its FACTS by the reader
 * (P9.4, #2938).
 *
 * ## Why composition is the client's job
 *
 * `cardPayloadJson` holds facts and nothing else, because one channel is read
 * in both languages: a sentence composed when the card was generated would
 * pick a language for every future reader. That is the same correction
 * `DueItem.reason` took — a value shown to a recipient must not be a
 * pre-rendered sentence when the recipient's language is not knowable where it
 * is built.
 *
 * ## Why a module and not a function inside the feed client
 *
 * The feed is the first surface to render a card and will not be the last —
 * the permalink page reads the same `ChannelPostView`, and P9.8 gives iOS the
 * same payload. A second spelling of "what a NEWS card says" is how two
 * surfaces come to describe one row differently, which is the #1664 class.
 *
 * ## An unknown kind returns null, deliberately
 *
 * Not a thrown error and not an empty string. A client one release behind the
 * server will meet a kind it does not know, and the caller's fallback is the
 * server's plain-text `body` — the headline. That is the `StreamEventKind`
 * rule: an unknown value is visibly ignored rather than silently dropped.
 */

/**
 * The catalogue strings this composer needs, already resolved for a locale.
 *
 * ## RESOLVERS, not just strings, and why they are here
 *
 * `commodityName`, `dayLabel` and `amount` are supplied by the caller because this
 * module must stay free of translation and formatting. A LISTING payload
 * carries `commodity: "wheat"` and a SCHEME payload carries
 * `closesOn: "2026-12-01"` — both correct as facts and both unreadable as
 * text. Resolving them needs `t` and a locale, which is exactly what the
 * payload design keeps out of generation time.
 *
 * So the composer asks the caller for the conversions it cannot perform,
 * and the caller wires them to `commodityLabel(t, slug)` and the shared date
 * formatter. The alternative — importing those here — would put a translator
 * inside the module whose whole point is that it holds none.
 */
export interface CardCopy {
    newsHeading: string;
    newsSource: (vars: { source: string }) => string;
    listingHeading: string;
    listingLine: (vars: { commodity: string; quantity: string }) => string;
    listingLineWithPrice: (
        vars: { commodity: string; quantity: string; price: string },
    ) => string;
    /** «Обявата вече не е налична» — a LISTING card whose listing is gone. */
    listingUnavailable: string;
    schemeHeading: string;
    schemeDeadline: (vars: { date: string }) => string;
    eventHeading: string;
    eventWhen: (vars: { date: string }) => string;
    /** `"wheat"` → «Пшеница». Supplied by the caller — see above. */
    commodityName: (slug: string) => string;
    /** An ISO date or day key → a locale-formatted day. */
    dayLabel: (iso: string) => string;
    /** `"150.500"` → «150,5»: a payload's decimal string, in the reader's language. */
    amount: (decimal: string) => string;
}

export interface CardView {
    kind: string;
    payload: Record<string, unknown> | null;
    /**
     * Set by the server on a LISTING card whose listing is no longer available
     * (owner ruling 2026-12-21). Optional so an older payload without it reads
     * as available, which is what it was.
     */
    unavailable?: boolean;
}

/** A non-empty string from an unknown payload field, or null. */
function text(payload: Record<string, unknown> | null, key: string): string | null {
    const v = payload?.[key];
    return typeof v === 'string' && v.trim().length > 0 ? v.trim() : null;
}

/**
 * A decimal-STRING field, or null.
 *
 * The generators write `quantityTonnes` and `pricePerTonne` as strings
 * because they are `Decimal` columns and this repo's rule is that money and
 * tonnages never pass through a float. So this accepts a string and
 * deliberately does NOT accept a number: a payload carrying `150.5` as a JSON
 * number has already lost the guarantee, and silently rendering it would hide
 * that the writer stopped honouring it.
 */
function decimalText(payload: Record<string, unknown> | null, key: string): string | null {
    const v = payload?.[key];
    return typeof v === 'string' && v.trim().length > 0 ? v.trim() : null;
}

/**
 * The card's openable link, or null — `payload.url` if it is one (#3063).
 *
 * EXPORTED and unit-tested rather than inlined in the feed client, because a
 * mutation showed the client's extraction was the one part of this change no
 * test covered — and it is the part I had already got wrong once, reaching for
 * `card.url` when the wire shape is `{ kind, payload }` with the payload
 * untyped.
 *
 * Two checks, covering three cases:
 *
 *   · not a string — the payload is `Record<string, unknown>`, so this is a
 *     real possibility rather than defensive noise;
 *   · not `http(s)` — which also catches EMPTY, since `''` fails it. That
 *     matters as a case: a `url` of `''` would render a link to the CURRENT
 *     page, which is worse than no link because it looks like it worked. It
 *     does not need its own `if`, and a mutation proved so.
 *
 *     The field's purpose is a news article or a scheme's
 *     source. This is a contract narrowing, NOT an XSS remedy: React 19
 *     rewrites a `javascript:` href and the CSP carries no `unsafe-inline`.
 *     Same reasoning as `httpsUrl()` on a payload schema — anything else in
 *     the field is a fact about the data being wrong, not something to render.
 */
export function cardOpenHref(payload: Record<string, unknown> | null | undefined): string | null {
    const raw = payload?.url;
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    // No separate empty check: `''` fails the scheme test below, so one was
    // redundant — a mutation removing it left all thirteen tests green, which
    // is how an unreachable branch announces itself. The empty CASE still
    // matters and is still asserted; it is the extra `if` that did not.
    if (!/^https?:\/\//i.test(trimmed)) return null;
    return trimmed;
}

export function composeCardText(
    card: CardView,
    copy: CardCopy,
): { senderLabel: string; body: string } | null {
    if (card.kind === 'NEWS') {
        const title = text(card.payload, 'title');
        // NO TITLE, NO CARD. A heading with an empty body renders as a label
        // floating over nothing, which reads as a broken post rather than as
        // an absent one — and the caller's fallback is the server's `body`,
        // which carries the headline anyway.
        if (!title) return null;
        const source = text(card.payload, 'source');
        return {
            senderLabel: copy.newsHeading,
            body: source ? `${title}\n\n${copy.newsSource({ source })}` : title,
        };
    }
    if (card.kind === 'LISTING') {
        // A listing withdrawn, expired, removed or frozen since the card was
        // written. The server has already nulled its facts; saying so is
        // better than the null-card fallback, which would show a bare body.
        if (card.unavailable === true) {
            return { senderLabel: copy.listingHeading, body: copy.listingUnavailable };
        }
        const commodity = text(card.payload, 'commodity');
        const quantity = decimalText(card.payload, 'quantityTonnes');
        // NO COMMODITY OR NO QUANTITY, NO CARD — the NEWS arm's rule. A
        // listing line with a blank where the crop goes reads as a broken
        // post, and the caller falls back to the server's `body`, which
        // carries the seller's own description when there is one.
        if (!commodity || !quantity) return null;
        const price = decimalText(card.payload, 'pricePerTonne');
        const currency = text(card.payload, 'priceCurrency');
        const name = copy.commodityName(commodity);
        return {
            senderLabel: copy.listingHeading,
            // A price is OPTIONAL on a listing, so there are two sentences
            // rather than one with an empty slot: `translateFor` and
            // `next-intl`'s interpolator are both plain, so an absent value
            // would render as a dangling separator or a literal placeholder.
            body: price && currency
                ? copy.listingLineWithPrice({
                    commodity: name, quantity: copy.amount(quantity), price: `${copy.amount(price)} ${currency}`,
                })
                : copy.listingLine({ commodity: name, quantity: copy.amount(quantity) }),
        };
    }

    if (card.kind === 'SCHEME') {
        const title = text(card.payload, 'title');
        if (!title) return null;
        const closesOn = text(card.payload, 'closesOn');
        return {
            senderLabel: copy.schemeHeading,
            // The deadline is what a farmer acts on, so it follows the title
            // rather than replacing it. A scheme with no stated deadline is
            // the common case for an announcement and shows the title alone —
            // never an empty «Краен срок:».
            body: closesOn
                ? `${title}\n\n${copy.schemeDeadline({ date: copy.dayLabel(closesOn) })}`
                : title,
        };
    }

    if (card.kind === 'EVENT') {
        const title = text(card.payload, 'title');
        if (!title) return null;
        const startsAt = text(card.payload, 'startsAt');
        return {
            senderLabel: copy.eventHeading,
            body: startsAt
                ? `${title}\n\n${copy.eventWhen({ date: copy.dayLabel(startsAt) })}`
                : title,
        };
    }

    return null;
}
