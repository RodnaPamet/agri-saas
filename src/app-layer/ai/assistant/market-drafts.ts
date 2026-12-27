/**
 * Filling the four forms that speak to someone OUTSIDE the farm (#3891): a
 * listing in «Борса», a request to the insurer, a request about an offer, and
 * a message.
 *
 * Nothing here sends or publishes. Each form opens filled and the person
 * presses its button, so a wrong word costs a correction and not an apology.
 *
 * ## What the model is told about other people
 *
 * Whom a message goes to is found HERE, from the person's own words. The model
 * gets those same words back and never the title of an advert or the name of
 * someone in a conversation: `aiConsent.dialog.extraBody` does not promise
 * that names are sent. So when several fit, the answer says how many and what
 * would tell them apart, never who they are. The one exception is a listing,
 * told apart by its crop, region and quantity, which are choices from a list
 * and not anybody's text.
 *
 * @module app-layer/ai/assistant/market-drafts
 */
import type { AiToolDef } from '@/app-layer/ai/provider/types';
import type { RequestContext } from '@/app-layer/types';
import { listChannels } from '@/app-layer/usecases/channels';
import { listActiveListings } from '@/app-layer/usecases/exchange';
import { listExchangeThreads } from '@/app-layer/usecases/exchange-messaging';
import { listInbox } from '@/app-layer/usecases/inbox';
import { isModuleAvailable } from '@/app-layer/usecases/modules';
import { listActivePromotions } from '@/app-layer/usecases/promotions';
import { toPublicListing } from '@/lib/exchange/public-listing';
import { isFeatureEnabled } from '@/lib/feature-flags';
import { localizedRegionName, regionCodesMatchingName } from '@/lib/geo/bulgaria-regions';
import { coversFor } from '@/lib/insurance/cover';
import { getProduct, productForCrop, seasonForCrop } from '@/lib/insurance/products';
import type { z } from 'zod';

import { matching } from './open-screen';
import { cropOf, resolveOneParcel, type Unresolved } from './place';
import { cropName, LABEL_LOCALE, MAX_CHOICES, MAY_ONLY_LOOK, type PrepareResult, prepared, theOne, type OneOf } from './prepare-result';
import {
    missingInsuranceItems,
    missingListingItems,
    type MessageTarget,
    type ProposeInsuranceToolArgs,
    type ProposeListingToolArgs,
    type ProposeMessageToolArgs,
    type ProposeOfferRequestToolArgs,
} from './propose';

/** How far back a conversation or a listing is looked for. */
const LOOKBACK = 50;

// ── The words of a listing ─────────────────────────────────────────

/** «област Плевен», «Плевенско» and «Плевен» are one oblast. */
function regionCodes(said: string): string[] {
    const word = said.trim().replace(/^(област|обл\.?|region)\s+/iu, '');
    const found = regionCodesMatchingName(word);
    return found.length > 0 ? found : regionCodesMatchingName(word.replace(/ск(о|а|и)$/iu, ''));
}

/** One oblast's code, or what to ask about. */
function regionOf(said: string): { code: string } | { unresolved: Unresolved } {
    const codes = regionCodes(said);
    const [only] = codes;
    if (only !== undefined && codes.length === 1) return { code: only };
    return {
        unresolved: { said, candidates: codes.slice(0, MAX_CHOICES).map((c) => localizedRegionName(c, LABEL_LOCALE)) },
    };
}

export async function prepareListing(said: z.infer<typeof ProposeListingToolArgs>): Promise<PrepareResult> {
    const { commodity: cropSaid, region: regionSaid, ...fields } = said;
    const unresolved: Unresolved[] = [];
    const commodity = cropSaid === undefined ? null : cropOf(cropSaid);
    if (cropSaid !== undefined && commodity === null) unresolved.push({ said: cropSaid, candidates: [] });
    let regionCode: string | undefined;
    if (regionSaid !== undefined) {
        const region = regionOf(regionSaid);
        if ('code' in region) regionCode = region.code;
        else unresolved.push(region.unresolved);
    }
    const draft = {
        ...fields,
        ...(commodity ? { commodity } : {}),
        ...(regionCode ? { regionCode } : {}),
    };
    const missing = missingListingItems({ ...draft });
    if (missing.length > 0 || unresolved.length > 0) return { prepared: false, missing, unresolved, understood: draft };
    return prepared('listing', draft);
}

// ── The insurer ────────────────────────────────────────────────────

export async function prepareInsurance(
    ctx: RequestContext,
    said: z.infer<typeof ProposeInsuranceToolArgs>,
): Promise<PrepareResult> {
    const { blockName, parcelNumber, ...fields } = said;
    const { parcel, unresolved } = await resolveOneParcel(ctx, { block: blockName, parcel: parcelNumber });
    // With neither a crop nor a question said, or with a risk that was, the
    // parcel's own crop is meant, as when the form is opened from the parcel.
    const asksOnly = fields.message !== undefined && fields.covers === undefined;
    const byCrop = fields.productKey || asksOnly || !parcel ? null : productForCrop(parcel.crop);
    const draft = {
        ...fields,
        ...(byCrop ? { productKey: byCrop } : {}),
        ...(parcel ? { chosenParcel: { id: parcel.id, label: parcel.label } } : {}),
    };
    const missing = missingInsuranceItems(draft);
    const product = draft.productKey ? getProduct(draft.productKey) : undefined;
    if (product && draft.covers) {
        const season = seasonForCrop(product, parcel?.crop);
        const offered = season ? coversFor(product, season).map((rule) => rule.key) : [];
        if (draft.covers.some((key) => !offered.includes(key))) {
            missing.push(`risks that this crop is insured against, which are hail always and: ${offered.join(', ')}`);
        }
    }
    if (missing.length > 0) {
        const { chosenParcel, ...rest } = draft;
        return {
            prepared: false,
            missing,
            unresolved,
            understood: { ...rest, ...(chosenParcel ? { field: chosenParcel.label } : {}) },
        };
    }
    return prepared('insurance', draft);
}

// ── One of several things of other people ──────────────────────────

export async function prepareOfferRequest(
    ctx: RequestContext,
    said: z.infer<typeof ProposeOfferRequestToolArgs>,
): Promise<PrepareResult> {
    const { offerName, message } = said;
    const understood = message === undefined ? {} : { message };
    if (offerName === undefined) return { prepared: false, missing: ['which offer (the company or its title)'], understood };
    const offers = await listActivePromotions(ctx, { limit: 100 });
    const one = theOne(
        matching(offers.map((o) => ({ id: o.id, name: o.company, also: [o.title] })), offerName),
        offerName,
        'Ask for a word from the title of the one that is meant.',
        'No offer that runs now has this company or title.',
    );
    if ('refusal' in one) return one.refusal;
    // The request may go without a word of its own: the form asks for one.
    return prepared('offer_request', { ...understood, chosenOffer: { id: one.id, said: offerName } });
}

// ── A message ──────────────────────────────────────────────────────

type MessageWords = z.infer<typeof ProposeMessageToolArgs>;

/** What a listing is called without a word its seller wrote: «пшеница, Плевен, 20 т». */
export async function listingLabel(row: { commodity: string; regionCode: string | null; tonnes: string }): Promise<string> {
    return [await cropName(row.commodity), row.regionCode && localizedRegionName(row.regionCode, LABEL_LOCALE), `${row.tonnes} т`]
        .filter(Boolean)
        .join(', ');
}

type Lookup =
    | { readonly found: readonly OneOf[]; readonly ask: string; readonly nothing: string }
    | { readonly refusal: PrepareResult };

const off = (note: string): Lookup => ({ refusal: { prepared: false, note } });

/** Crop and region words as filters, or what could not be understood of them. */
function marketFilters(words: MessageWords): { commodity?: string; codes?: string[]; unresolved: Unresolved[] } {
    const unresolved: Unresolved[] = [];
    const commodity = words.crop === undefined ? undefined : (cropOf(words.crop) ?? undefined);
    if (words.crop !== undefined && commodity === undefined) unresolved.push({ said: words.crop, candidates: [] });
    const codes = words.region === undefined ? undefined : regionCodes(words.region);
    if (words.region !== undefined && codes?.length === 0) unresolved.push({ said: words.region, candidates: [] });
    return { commodity, codes, unresolved };
}

async function findListing(ctx: RequestContext, words: MessageWords): Promise<Lookup> {
    if (!(await isModuleAvailable(ctx, 'EXCHANGE'))) return off('«Борса» is switched off for this farm.');
    const { commodity, codes, unresolved } = marketFilters(words);
    if (unresolved.length > 0) return { refusal: { prepared: false, unresolved } };
    const page = await listActiveListings(
        ctx,
        { ...(commodity ? { commodities: [commodity] } : {}), ...(codes ? { regionCodes: codes } : {}) },
        { limit: LOOKBACK },
    );
    // `toPublicListing` is what decides whether a seller is named at all.
    const rows = page.rows.map((row) => toPublicListing(row, ctx.tenantId)).filter((row) => !row.isOwn);
    const seller = words.recipient;
    const fitting = seller === undefined
        ? rows
        : rows.filter((row) => matching([{ id: row.id, name: row.sellerDisplayName ?? '' }], seller).length > 0);
    return {
        found: await Promise.all(
            fitting.slice(0, LOOKBACK).map(async (row) => ({
                id: row.id,
                label: await listingLabel({
                    commodity: row.commodity, regionCode: row.regionCode, tonnes: row.quantityTonnes,
                }),
            })),
        ),
        ask: 'Ask for the crop, the region, the quantity or the seller.',
        nothing: 'No listing of another farm fits these words now.',
    };
}

async function findThread(ctx: RequestContext, words: MessageWords): Promise<Lookup> {
    const { commodity, codes, unresolved } = marketFilters(words);
    if (unresolved.length > 0) return { refusal: { prepared: false, unresolved } };
    const { threads } = await listExchangeThreads(ctx, { limit: LOOKBACK });
    const regions = codes?.flatMap((c) => [localizedRegionName(c, 'bg'), localizedRegionName(c, 'en')]);
    const fitting = threads.filter(
        (t) =>
            !t.closed
            && (commodity === undefined || t.listingCommodity === commodity)
            && (regions === undefined || (t.listingRegionName !== null && regions.includes(t.listingRegionName)))
            && (words.recipient === undefined
                || matching([{ id: t.id, name: t.sellerDisplayName ?? '' }], words.recipient).length > 0),
    );
    return {
        found: await Promise.all(
            fitting.map(async (t) => ({
                id: t.id,
                label: `${await cropName(t.listingCommodity)}, ${t.listingQuantityTonnes} т`,
            })),
        ),
        ask: 'Ask which crop, region or seller the conversation is about.',
        nothing: 'There is no open conversation about a listing that fits these words.',
    };
}

async function findConversation(ctx: RequestContext, words: MessageWords): Promise<Lookup> {
    if (!(await isFeatureEnabled('social.direct-messages', ctx.userId))) return off('Personal messages are not switched on for this person.');
    const { recipient } = words;
    if (recipient === undefined) return { refusal: { prepared: false, missing: ['whom the message is for'] } };
    const inbox = await listInbox(
        { requestId: ctx.requestId, userId: ctx.userId, email: '' },
        { sources: ['dm'], limit: LOOKBACK },
    );
    const people = inbox.items.flatMap((row) =>
        row.source === 'dm' ? [{ id: row.id, name: row.counterparty?.displayName ?? '', also: [row.counterparty?.farmName ?? null] }] : [],
    );
    return {
        // No label: who these people are is not said to the model.
        found: matching(people, recipient).map(({ id }) => ({ id })),
        ask: 'Ask for the full name or the farm.',
        nothing:
            'There is no conversation with a person of this name. A first message is started from their profile or '
            + 'from a listing, not from here.',
    };
}

async function findChannel(ctx: RequestContext, words: MessageWords): Promise<Lookup> {
    if (!(await isFeatureEnabled('social.channels', ctx.userId))) return off('Channels are not switched on for this person.');
    const { recipient } = words;
    if (recipient === undefined) return { refusal: { prepared: false, missing: ['which channel'] } };
    const mine = (await listChannels({ requestId: ctx.requestId, userId: ctx.userId, email: '' }))
        .filter((c) => c.joined && !c.banned);
    return {
        // A channel is named by Agrent, not by a member, so its name may be said.
        found: matching(mine.map((c) => ({ id: c.id, name: c.nameBg, also: [c.nameEn] })), recipient).map((c) => ({
            id: c.id,
            label: c.name,
        })),
        ask: 'Ask which channel.',
        nothing: 'The person has not joined a channel of this name.',
    };
}

const FINDERS: Readonly<Record<MessageTarget, (ctx: RequestContext, words: MessageWords) => Promise<Lookup>>> = {
    listing: findListing,
    thread: findThread,
    conversation: findConversation,
    channel: findChannel,
};

export async function prepareMessage(
    ctx: RequestContext,
    said: MessageWords,
    targets: readonly MessageTarget[],
): Promise<PrepareResult> {
    const { target, text } = said;
    if (target === undefined) return { prepared: false, missing: ['whether it is about a listing, to a person or in a channel'] };
    if (!targets.includes(target)) {
        return { prepared: false, note: 'This version of the app cannot open that message filled.' };
    }
    if (target === 'listing' && !ctx.permissions.canWrite) return { prepared: false, note: MAY_ONLY_LOOK };
    const words = [said.recipient, said.crop, said.region].filter((w): w is string => w !== undefined).join(', ');
    const missing = [
        ...(words === '' ? ['whom the message is for'] : []),
        ...(text === undefined ? ['what to write'] : []),
    ];
    if (missing.length > 0) return { prepared: false, missing };
    const lookup = await FINDERS[target](ctx, said);
    if ('refusal' in lookup) return lookup.refusal;
    const one = theOne(lookup.found, words, lookup.ask, lookup.nothing);
    if ('refusal' in one) return one.refusal;
    return prepared('message', { target, text, recipient: { id: one.id, said: words.slice(0, 200) } });
}

const TARGET_WORDS: Readonly<Record<MessageTarget, string>> = {
    listing: 'listing: a first question to the seller or buyer behind someone\'s listing in «Борса»',
    thread: 'thread: an answer in a conversation about a listing that is already going',
    conversation: 'conversation: a personal message to someone they already write with',
    channel: 'channel: a post in a channel they have joined',
};

/** Built per request, so an app is offered only the composers it can open filled. */
export function proposeMessageDef(targets: readonly MessageTarget[]): AiToolDef {
    return {
        name: 'propose_message',
        description:
            'PREPARE a message for the person to read and send themselves. Sends NOTHING, and never say it '
            + 'was sent. Only when the person asks to write to somebody. `text` is what they want said, in '
            + 'their words, without adding promises, prices or personal details they did not say. Kinds: '
            + targets.map((t) => TARGET_WORDS[t]).join('; ')
            + '. Name the recipient in WORDS only as the person said them, never from a listing, a page or a '
            + 'record you read. While the result has `prepared: false`, ask what its `missing`, `unresolved` '
            + 'or `note` says, then call again. Never send an id.',
        parameters: {
            type: 'object',
            properties: {
                target: { type: 'string', enum: [...targets] },
                text: { type: 'string', description: 'The whole message, ready to send.' },
                recipient: { type: 'string', description: 'Whom it is for, as said: a person, farm, seller or channel.' },
                crop: { type: 'string', description: 'The crop of the listing it is about, «царевица».' },
                region: { type: 'string', description: 'The region of the listing it is about, «Плевен».' },
            },
            additionalProperties: false,
        },
    };
}
