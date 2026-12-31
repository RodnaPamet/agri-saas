/**
 * The ONE place an assistant answer reaches a client — #2578.
 *
 * ## Why a choke point and not a rule
 *
 * #2578 records that the egress scan shipped with no caller, and that when it
 * got one it would need a COVERAGE control — because "the stream route calls
 * it, done" is the same reading that left `enforceApiKeyScope` covering 23 of
 * 273 routes. An answer can leave by more than one door: the SSE `answer`
 * event, a non-streaming fallback if one is ever added, a refusal that quotes
 * retrieved content, and the `links` field.
 *
 * A guard that hunts for unscanned emit sites is the obvious answer and the
 * weaker one: it has to enumerate the shapes text can take, and
 * `count-the-routes-a-gate-covers` is about exactly the blind spot that
 * leaves. So the scan is not a step a caller must remember — it is the only
 * way to construct the event. `{ type: 'answer'` is spelled HERE and nowhere
 * else, and `tests/guards/assistant-answer-goes-through-the-scan.test.ts`
 * holds that at one site.
 *
 * The tool loop is why this lands before it rather than with it: every tool
 * result is farm data entering the answer, so the number of ways text can
 * reach a client is about to grow. A control added after that growth would be
 * written against the paths that already exist.
 *
 * ## The answer is DISCARDED, never redacted
 *
 * A partially-redacted credential is a credential with a hint attached. And
 * the verdict carries `ruleIds` only — never the matched text — so the log
 * line below cannot log the secret that caused it.
 */
import { endingEvent } from './endings';
import { sseFormat, type AssistantStreamEvent } from './stream-events';
import { scanEgress } from '../safety/egress-scan';
import type { AssistantLink } from './links';
import type { AssistantProposal, PreparedProposal } from './propose';
import type { DocumentOffer } from './tools';
import type { ScreenTarget } from './open-screen';
import type { AssistantPromotionBlock } from './tools';
import { logger } from '@/lib/observability';

/** What `emitAnswer` decided, so a caller can report it without re-deciding. */
export interface AnswerOutcome {
    readonly sent: boolean;
    readonly ruleIds: readonly string[];
}

/**
 * Scan `text`, then send it — or send the refusal instead.
 *
 * `send` takes an already-formatted SSE chunk, matching `createSseResponse`'s
 * guarded sender. Returns what happened so the caller can decide whether to
 * follow with `done` or stop; it does not emit a terminal event itself,
 * because what terminates a turn is the caller's business and burying that
 * here is how a stream ends twice.
 */
export async function emitAnswer(
    send: (chunk: string) => void,
    text: string,
    meta: {
        tenantId: string;
        links?: readonly AssistantLink[];
        proposal?: AssistantProposal | null;
        /** Every prepared form, for an app that shows several (#3890). */
        proposals?: readonly PreparedProposal[];
        /** The downloads (#3158, #3900). Server-built; nothing is generated until tapped. */
        documents?: readonly DocumentOffer[];
        /** The app shows any file, and several (`offersFiles`). Without it only one ДНЕВНИК is sent. */
        severalDocuments?: boolean;
        /** The screen to open, or the ones to choose between (#3897). Server-built. */
        open?: ScreenTarget | null;
        choices?: readonly ScreenTarget[];
        /** What the person may answer, as buttons (#4123). Server-built. */
        replies?: readonly string[];
        /**
         * The promotions block (#2665), server-built. It was passed here by
         * the route and silently dropped until #3159: this type had no such
         * field, and the route's conditional SPREAD escaped TypeScript's
         * excess-property check. The route now passes it as a plain property,
         * so a field this type lacks is a compile error again.
         */
        promotions?: readonly AssistantPromotionBlock[];
    },
): Promise<AnswerOutcome> {
    const trimmed = text.trim();
    if (trimmed === '') {
        // An empty answer is not a clean answer. Reported as no grounding,
        // which is what it means, rather than sent as an empty bubble.
        send(sseFormat(await endingEvent('ASSISTANT_NO_GROUNDING')));
        return { sent: false, ruleIds: [] };
    }

    // The LABELS are scanned too, and that is not belt-and-braces: a label
    // comes from a farm record's own field (a task title), so it is outgoing
    // text by exactly the same route the answer is. Scanning the answer alone
    // would leave a door the choke point was built to close.
    //
    // A dirty label discards the WHOLE answer rather than dropping the link:
    // if one field of the data is secret-shaped, the prose written from that
    // data is not trustworthy either, and "DISCARD, never redact" is the one
    // decision this module makes.
    const links = meta.links ?? [];
    const proposal = meta.proposal ?? null;
    const proposals = meta.proposals ?? [];
    const documents = meta.documents ?? [];
    // For the builds that know one button and three kinds: the last of those.
    const document = documents.filter((offer) => offer.kind !== 'file').at(-1) ?? null;
    const open = meta.open ?? null;
    const choices = meta.choices ?? [];
    const replies = meta.replies ?? [];
    const promotions = meta.promotions ?? [];
    // The DRAFT is scanned too, and for the label's reason taken one step
    // further: a draft's `title` and `notes` are prose the model wrote FROM
    // farm data, so they are outgoing text by the same route. Serialised
    // whole, so a secret in any field is caught rather than only in the ones
    // this line happened to name.
    const verdict = scanEgress(
        [
            trimmed,
            ...links.map((l) => l.label),
            ...(proposal ? [JSON.stringify(proposal.draft)] : []),
            ...proposals.map((p) => JSON.stringify(p.draft)),
            // The offer's LABEL names a block from the farm's own data, so it
            // is outgoing text by the link label's route.
            ...documents.map((offer) => offer.label),
            // A screen's label names a record of the farm, by the same route.
            ...(open ? [open.label] : []),
            ...choices.map((choice) => choice.label),
            // A crop's name is the farm's own word.
            ...replies,
            // A promotion's words are outgoing text too: company, product and
            // details come from the catalogue's rows, which a supplier wrote.
            ...promotions.map((p) => [p.company, p.product, p.details ?? '', p.safetyWording ?? ''].join('\n')),
        ].join('\n'),
    );
    if (!verdict.clean) {
        logger.warn('assistant.egress_blocked', {
            component: 'assistant',
            tenantId: meta.tenantId,
            // Rule NAMES only. `EgressVerdict` deliberately carries no matched
            // text, so this cannot log the secret.
            ruleIds: verdict.ruleIds.join(','),
        });
        send(sseFormat(await endingEvent('ASSISTANT_EGRESS_BLOCKED')));
        return { sent: false, ruleIds: verdict.ruleIds };
    }

    // The ONLY construction of this event in the codebase. Moving or copying
    // it is what the guard refuses.
    // Absent rather than empty when there are none, so a client need not
    // distinguish "no links" from "links omitted".
    const event: AssistantStreamEvent = {
        type: 'answer',
        text: trimmed,
        // Absent rather than empty/null, so a client need not distinguish
        // "none" from "omitted" for either field.
        ...(links.length > 0 ? { links } : {}),
        ...(proposal ? { proposal } : {}),
        ...(proposals.length > 0 ? { proposals } : {}),
        ...(document ? { document } : {}),
        ...(meta.severalDocuments && documents.length > 0 ? { documents } : {}),
        ...(open ? { open } : {}),
        ...(choices.length > 0 ? { choices } : {}),
        ...(replies.length > 0 ? { replies } : {}),
        // Absent rather than empty, as `links`.
        ...(promotions.length > 0 ? { promotions } : {}),
    };
    send(sseFormat(event));
    return { sent: true, ruleIds: [] };
}
