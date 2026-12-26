/**
 * What a tool that prepares a form answers, and the small steps they share:
 * the finished draft or the question that would finish it, the one record that
 * was meant among several, and a crop's name in Bulgarian.
 *
 * @module app-layer/ai/assistant/prepare-result
 */
import { translateFor } from '@/lib/i18n/server-messages';
import { commodityLabel } from '@/lib/market/commodity-label';

import type { Unresolved } from './place';
import { proposeDraft, type ProposalKind } from './propose';

/** The labels are read by a Bulgarian farmer in the form, whatever the app's language. */
export const LABEL_LOCALE = 'bg';

/** How many candidates are worth reading out. */
export const MAX_CHOICES = 5;

export type PrepareResult =
    | { readonly prepared: true; readonly kind: ProposalKind; readonly draft: unknown }
    | {
        readonly prepared: false;
        readonly missing?: readonly string[];
        readonly unresolved?: readonly Unresolved[];
        readonly understood?: Readonly<Record<string, unknown>>;
        readonly note?: string;
    };

/** The draft of a kind, checked. One that does not fit is a fault of ours: the words were checked before. */
export function prepared(kind: ProposalKind, draft: Record<string, unknown>): PrepareResult {
    const outcome = proposeDraft(kind, draft);
    if (!outcome.ok || !outcome.proposal) throw new Error(outcome.message);
    return { prepared: true, kind: outcome.proposal.kind, draft: outcome.proposal.draft };
}

/** «Пшеница», for a crop's slug. */
export async function cropName(slug: string): Promise<string> {
    const label = await translateFor(LABEL_LOCALE, `trends.commodities.${slug}`);
    return commodityLabel((key) => (key === slug ? label : key), slug);
}

/** One of the things the words could mean. */
export interface OneOf {
    readonly id: string;
    /** Only for what is told apart by choices from a list, never by a person's text. */
    readonly label?: string;
}

/** The one that was meant, or the question that would settle it. */
export function theOne(
    found: readonly OneOf[],
    said: string,
    ask: string,
    nothing: string,
): { id: string } | { refusal: PrepareResult } {
    const [only] = found;
    if (only !== undefined && found.length === 1) return { id: only.id };
    if (only === undefined) return { refusal: { prepared: false, unresolved: [{ said, candidates: [] }], note: nothing } };
    const candidates = found.slice(0, MAX_CHOICES).flatMap((f) => (f.label === undefined ? [] : [f.label]));
    return {
        refusal: {
            prepared: false,
            unresolved: [{ said, candidates }],
            note: `${found.length} fit these words. ${ask}`,
        },
    };
}

/** Why no form is prepared for a reader, for the model to say in its own words. */
export const MAY_ONLY_LOOK =
    'This person may only look at this farm. Nothing is prepared and nothing is missing: say that they can only look, '
    + 'and that an owner or an administrator of the farm can change their role.';
