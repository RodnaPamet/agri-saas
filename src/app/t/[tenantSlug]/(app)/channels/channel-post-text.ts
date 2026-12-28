'use client';

/**
 * What a channel post says and who it is from: a person's words under their
 * author line, or a machine-written card in the reader's language.
 *
 * ONE hook for the feed and the post page (#3857), because the feed links every
 * post to that page: a card that names its kind, its deadline or its source on
 * one screen must not arrive on the other as a bare title.
 */
import { useTranslations } from 'next-intl';
import * as React from 'react';

import { makeAuthorLabel, type ChannelAuthor } from '@/lib/channels/author-label';
import { cardOpenHref, composeCardText, type CardCopy, type CardView } from '@/lib/channels/card-text';
import { useDateFormat } from '@/lib/i18n/use-date-format';
import { useNumberFormat } from '@/lib/i18n/use-number-format';
import { commodityLabel } from '@/lib/market/commodity-label';

export interface ChannelPostWords {
    author: ChannelAuthor | null;
    body: string;
    card?: CardView | null;
}

export function useChannelPostText() {
    const t = useTranslations('channels');
    // The SAME namespace the exchange resolves commodity names from, so a
    // crop is called one thing across the product.
    const tCommodity = useTranslations('trends.commodities');
    // Bound once: `t` is stable for a locale, and rebuilding this inside the
    // mapping would make a new function per render for no reason.
    const authorLabel = React.useMemo(
        () => makeAuthorLabel((vars) => t('authorNameAndFarm', vars)),
        [t],
    );
    // Bound ONCE: `t` is stable for a locale, and rebuilding this inside the
    // mapping would make a new object per render for no reason.
    const { formatDate } = useDateFormat();
    const { formatDecimal } = useNumberFormat();
    const cardCopy: CardCopy = React.useMemo(
        () => ({
            newsHeading: t('card.news.heading'),
            newsSource: (vars) => t('card.news.source', vars),
            listingHeading: t('card.listing.heading'),
            listingLine: (vars) => t('card.listing.line', vars),
            listingLineWithPrice: (vars) => t('card.listing.withPrice', vars),
            listingUnavailable: t('card.listing.unavailable'),
            schemeHeading: t('card.scheme.heading'),
            schemeDeadline: (vars) => t('card.scheme.deadline', vars),
            eventHeading: t('card.event.heading'),
            eventWhen: (vars) => t('card.event.when', vars),
            /*
             * The conversions the composer cannot do itself.
             *
             * A LISTING payload carries `commodity: "wheat"` and a SCHEME
             * payload a day key — facts, deliberately, because a channel is
             * read in both languages and a sentence composed at generation
             * time would pick one for every future reader. Resolving them
             * needs `t` and a locale, which exist HERE and nowhere in
             * `card-text.ts`.
             */
            commodityName: (slug) => commodityLabel(tCommodity, slug),
            dayLabel: (iso) => formatDate(iso),
            amount: (decimal) => formatDecimal(decimal, 3),
        }),
        [t, tCommodity, formatDate, formatDecimal],
    );

    /**
     * A card's label and body, or a person's author line.
     *
     * Composed HERE and not on the server: the server sends facts, the reader
     * picks the language. `composeCardText` is shared with any other surface
     * that renders a card so the two cannot word it differently.
     */
    return React.useCallback(
        (
            p: ChannelPostWords,
        ): {
            senderLabel: string | null;
            body: string;
            action?: { label: string; href: string } | null;
        } => {
            if (!p.card) return { senderLabel: authorLabel(p.author), body: p.body };
            const composed = composeCardText(p.card, cardCopy);
            /*
             * The card's own link, where it has one (#3063).
             *
             * `url` was contract-only on the web until now: returned by the
             * API, consumed by agrent-ios, and not clickable here — so a
             * farmer could read a headline in the feed and had no way to open
             * it, while «За Вас» offered exactly that.
             *
             * Read off `card.payload.url` — the wire shape is
             * `{ kind, payload }` with the payload untyped
             * (`Record<string, unknown>`), so the `typeof` guard below is
             * doing real work rather than defending against a nullable field.
             * The typecheck caught the first version reaching for
             * `card.url`. And
             * guarded on being a non-empty string rather than merely present:
             * a `url` of `''` would render a link to the current page, which
             * is worse than no link because it looks like it failed.
             *
             * Only `http(s)`. The payload is machine-written from a source we
             * publish, so this is not an XSS remedy — React 19 rewrites a
             * `javascript:` href and the CSP carries no `unsafe-inline`. It is
             * a contract narrowing for the same reason `httpsUrl()` exists:
             * the field's purpose is a news article, and anything else in it
             * is a fact about the data being wrong, not something to render.
             */
            const href = cardOpenHref(p.card.payload);
            const action = composed && href ? { label: t('card.open'), href } : null;
            // An UNKNOWN card kind falls back to the body the server sent,
            // which is the headline as plain text. A client one release behind
            // the server must render something a person can read rather than
            // an empty bubble — the `StreamEventKind` rule, where an unknown
            // value is visibly ignored instead of silently dropped.
            //
            // The action rides the composed branch only: a fallback body is a
            // kind this client does not understand, so it does not know that
            // the payload's `url` is the thing to open.
            return composed ? { ...composed, action } : { senderLabel: null, body: p.body };
        },
        [authorLabel, cardCopy, t],
    );
}
