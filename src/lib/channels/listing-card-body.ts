/**
 * The plain-text `body` of a LISTING channel card — composed, never copied.
 *
 * ## Why this module exists (owner ruling 2026-12-21)
 *
 * A LISTING card used to carry the seller's own description as its `body`,
 * written once by `channel-cards` and never touched again. A listing that was
 * later withdrawn, expired, removed by a moderator or frozen by a deletion
 * request (#1655) therefore kept its seller's words visible in an oblast
 * channel — and findable by channel search — long after every other surface
 * had stopped showing it.
 *
 * So the body is now ALWAYS composed from listing FACTS, by the generator
 * when it writes the card and by the channel read paths every time a card is
 * read (from the listing's LIVE row). A card whose listing is no longer
 * available reads as «no longer available». The stored body of a LISTING card
 * is never served, which is what covers rows written before this change
 * without a backfill.
 *
 * ## Why `RECIPIENT_FALLBACK_LOCALE`
 *
 * The body is only the FALLBACK for a client that does not compose cards;
 * `composeCardText` builds the reader's own sentence from the payload. A
 * fallback has to pick a language before the reader is known, and this
 * product already made that decision for every outbound email. The keys are
 * the client's own `channels.card.*` keys, so the two cannot word a listing
 * differently.
 */
import { translateFor } from '@/lib/i18n/server-messages';
import { RECIPIENT_FALLBACK_LOCALE } from '@/lib/email/recipient-locale';

/** A listing's displayable facts, decimals as STRINGS (never floats). */
export interface ListingCardFacts {
    readonly commodity: string;
    readonly quantityTonnes: string;
    readonly pricePerTonne: string | null;
    readonly priceCurrency: string | null;
}

/** The facts as a sentence, at the fallback locale. */
export async function composeListingCardBody(facts: ListingCardFacts): Promise<string> {
    const loc = RECIPIENT_FALLBACK_LOCALE;
    // The slug's own catalogue entry, falling back to the slug: a missing
    // commodity is a thin card, never a failed run.
    const key = `trends.commodities.${facts.commodity}`;
    const named = await translateFor(loc, key);
    const commodity = named === key ? facts.commodity : named;
    if (facts.pricePerTonne !== null && facts.priceCurrency) {
        return translateFor(loc, 'channels.card.listing.withPrice', {
            commodity,
            quantity: facts.quantityTonnes,
            price: `${facts.pricePerTonne} ${facts.priceCurrency}`,
        });
    }
    return translateFor(loc, 'channels.card.listing.line', {
        commodity,
        quantity: facts.quantityTonnes,
    });
}

/** «Обявата вече не е налична» — for a card whose listing is gone. */
export async function unavailableListingCardBody(): Promise<string> {
    return translateFor(RECIPIENT_FALLBACK_LOCALE, 'channels.card.listing.unavailable');
}
