/**
 * The assistant's SSE event union — #2578.
 *
 * ## Seven events, and each exists because some real state is otherwise
 * indistinguishable from a stalled connection
 *
 * That is the reason to port the set whole rather than trim it:
 *
 *   `thinking`     — the request was accepted and work has started.
 *   `tool_call`    — names the tool BEFORE its result arrives, which is what
 *                    justifies the wait to the person watching. A bare spinner
 *                    does not.
 *   `tool_result`  — whether it worked, and whether it was truncated.
 *   `answer`       — the answer. One event, not a token stream; see below.
 *   `refusal`      — no answer, WITH its cause. An empty stream that just ends
 *                    is indistinguishable from a crash, so the person retries,
 *                    which spends again and teaches them it is unreliable.
 *   `halt`         — the answer above is real but INCOMPLETE, which is the
 *                    whole point of having bounds.
 *   `done`         — separates "finished" from "connection open, nothing yet".
 *
 * ## Both `done` flags are DISCLOSURE, and a client that stops at `halt` loses them
 *
 * `truncatedAny` and `partialAny` are not telemetry. `tool-loop.ts` cites them
 * as the reason one-halt-per-turn is safe: "Truncation is additionally always
 * reported on `done.truncatedAny`, so it is never silent even when a
 * higher-precedence halt wins." That argument holds only if the client reads
 * `done` AFTER a halt.
 *
 * It did not. Measured 2026-11-01 (#2649): iOS stopped reading at the halt, so
 * a `done` after one was dropped unread, and no web consumer exists at all — so
 * from the flag's introduction until agrent-ios#497 a turn that truncated AND
 * hit a higher-precedence halt disclosed nothing to anybody. The emitter was
 * faithful the whole time, which is what made it invisible.
 *
 * So: a client MUST continue to `done` after a `halt`, and a new client is
 * wrong if it treats `halt` as terminal.
 *
 * **This paragraph used to end "said here rather than in a guard, because the
 * web assistant does not exist yet and a guard over absent code would be a
 * gate narrow enough to always pass." That was my own call and it was wrong.**
 * The repo already had the answer: `social-routes-flag-gated` has a population
 * of ZERO until P2 and is deliberately built for it — it prints its
 * denominator, proves its detector against synthetic sources, and defends its
 * own roots, so it becomes a gate the moment a real surface appears rather
 * than a tick over nothing.
 *
 * `tests/guards/assistant-stream-consumers-read-disclosures.test.ts` is that
 * shape, and the objection is answered rather than ignored. The failure this
 * is really about is a web assistant built months from now by somebody who
 * reads the paragraph above, reasonably believes the disclosure is handled,
 * and ships a client that stops at `halt`. A note is read by whoever looks; a
 * guard fires on the diff that creates the problem.
 *
 * Its field list also covers `answer.promotions[].safetyWording` (#2665),
 * which fails in the OTHER direction: rendering that block without the
 * wording shows an advert with no legally required text beside it, where
 * missing `truncatedAny` merely says nothing.
 *
 * **`error` is deliberately NOT a member.** Every terminal state a person
 * should see is `refusal`, `halt` or `done`. An `error` event would be a
 * fourth way to end carrying no actionable reason, and the case it would
 * serve — the provider being unreachable — is already a halt whose notice says
 * the records were not read and nothing was created.
 *
 * ## `answer` is still AUTHORITATIVE, but it is no longer the only text event
 *
 * Both reasons this used to give for one event have been answered rather than
 * argued away — #2670 item 4, owner decision 2026-11-12. The history is kept
 * because the first reason is still the binding constraint on HOW it is done.
 *
 * 1. **The egress scan cannot un-send bytes**, and that remains true. What
 *    changed is the release rule: `createPrefixReleaser` scans ALL text
 *    received so far and releases only complete sentences while that
 *    cumulative scan is clean. The old objection — "a credential can straddle
 *    any chunk boundary, and the earlier chunk has already gone" — was aimed
 *    at a PER-CHUNK scan, and it is correct about one. A cumulative scan sees
 *    both halves of a straddling match, which is measured: the two
 *    named-assignment patterns allow a newline between the name and the
 *    value, so they match whole and MISS line-by-line.
 * 2. **`completeWithRouting` returns a `Promise`**, which is still how the
 *    final answer arrives — but it now also takes `onTextProgress`, fed from
 *    the provider's own event stream. So the buffering is no longer forced.
 *
 * The guarantee is weaker than it was, and precisely so: from "the whole
 * answer was scanned clean" to "every byte sent was part of a cumulative scan
 * that came back clean, and no complete pattern match was ever released". A
 * released sentence CAN carry a partial token, bounded shorter than any key
 * its pattern could match.
 *
 * **`answer` remains the authority.** `answer_delta` is PROVISIONAL: a client
 * renders it for responsiveness and replaces it with `answer.text` on arrival,
 * which is what makes a duplicated or dropped delta recoverable by contract
 * rather than by detection. agrent-ios asked for it that way.
 *
 * ## `code` + `message`, uniformly
 *
 * The ported union gave `refusal` a `reason` and `halt` an `outcome` plus a
 * `notice` — the same two facts under four names. Both now carry `code` (for
 * BRANCHING) and `message` (the sentence, already in the reader's language per
 * #1677's ruling). A client that renders `error.message` renders these with no
 * new path, and the discriminators survive: `type` separates the kinds, `code`
 * names the cause.
 */
import type { HaltCode, RefusalCode } from '../safety/refusal-codes';
import type { ScreenTarget } from './open-screen';

export type AssistantStreamEvent =
    /**
     * FIRST event of every stream — #2671 (a). Carries the conversation this
     * question was filed under, which the client sends back on the next
     * question so «го» resolves.
     *
     * Emitted BEFORE any work, including before `thinking`, so a client that
     * loses the stream mid-answer still holds the id and its next question
     * continues the thread rather than silently starting a new one.
     *
     * It is an id, not a credential: the server re-verifies on every use that
     * the conversation belongs to this person in this farm.
     */
    | { readonly type: 'conversation'; readonly conversationId: string }
    | {
          /**
           * Incremental answer text — #2670 item 4. PROVISIONAL.
           *
           * Carries only what is NEW since the last one, already cleared by
           * the cumulative egress scan. A client may render it immediately and
           * MUST replace it with `answer.text` when that arrives.
           *
           * It is a `type` on the existing union rather than a named SSE
           * `event:` line, which is what makes it safe to add: an older client
           * reaches its single `onmessage`, does not recognise the value, and
           * ignores it — then renders from `answer` exactly as before. That is
           * the property #2085 chose this shape for.
           */
          readonly type: 'answer_delta';
          readonly text: string;
          /**
           * Monotonic within a response, starting at 0. A gap means a delta
           * was lost, and the right response is to wait for `answer` rather
           * than render a hole.
           */
          readonly seq: number;
          /**
           * Set when the server restarted its answer — `completeWithRouting`
           * retries up to twice on a target before failing over, and a retry
           * begins the text again.
           *
           * Present rather than left to a `seq` jump because the two are
           * different events: a gap means something was LOST, a restart means
           * what you have is now WRONG. A client should discard the deltas it
           * has rendered and start again from this one.
           */
          readonly restarted?: true;
      }
    | { readonly type: 'thinking' }
    | { readonly type: 'tool_call'; readonly name: string }
    | {
          readonly type: 'tool_result';
          readonly name: string;
          readonly ok: boolean;
          readonly truncated: boolean;
      }
    | {
          readonly type: 'answer';
          readonly text: string;
          /**
           * Server-BUILT, never model-emitted — see `links.ts`. Concrete and
           * tenant-relative. Absent rather than empty when there are none,
           * so a client need not distinguish the two.
           */
          readonly links?: readonly { readonly route: string; readonly label: string }[];
          /**
           * A PREPARED draft for the person to confirm — phase 2. No id,
           * nothing written. The client prefills the real form with it and the
           * person submits that form, so every policy and audit write on the
           * normal create path applies unchanged.
           */
          readonly proposal?: { readonly kind: string; readonly draft: Record<string, unknown> };
          /**
           * EVERY prepared draft of the answer, in order (#3890), and only for
           * an app that names `several` in `X-Agrent-Proposals`. `proposal`
           * above is still sent and repeats the last one. Each is confirmed and
           * saved on its own, under its own `id`.
           */
          readonly proposals?: readonly {
              readonly id: string;
              readonly kind: string;
              readonly draft: Record<string, unknown>;
          }[];
          /**
           * A ДНЕВНИК PDF the person may download — agri-saas#3158, owner
           * ruling 2026-11-17. Nothing was generated: the client calls the
           * document's own route under the person's session when they tap,
           * and that route answers `REGISTER_EMPTY_FOR_PERIOD` for an empty
           * period exactly as it does from the client's own screens.
           *
           * `farm-campaign` → `POST /reports/campaign-diary?campaign=`;
           * `block-register` → `POST /locations/{locationId}/farm-record`
           * with `{ from, to }`; `treatment` →
           * `GET /journal/treatments/{treatmentGroupId}/farm-record`.
           * `label` is Bulgarian and server-built. Absent when none was offered.
           */
          readonly document?:
              | { readonly kind: 'farm-campaign'; readonly label: string; readonly campaign: string }
              | {
                    readonly kind: 'block-register';
                    readonly label: string;
                    readonly locationId: string;
                    readonly from: string;
                    readonly to: string;
                }
              | { readonly kind: 'treatment'; readonly label: string; readonly treatmentGroupId: string };
          /**
           * EVERY download of the answer, in order (#3900), only for an app that
           * names `files` in `X-Agrent-Proposals`. `document` above is still
           * sent and repeats the last ДНЕВНИК among them. A `file` is any other:
           * call `path` under `/api/t/{tenantSlug}` with `method` and no body,
           * as the person, when they tap. Its route asks for its own rights and
           * answers with its own refusal.
           */
          readonly documents?: readonly (
              | NonNullable<AssistantAnswerEvent['document']>
              | {
                    readonly kind: 'file';
                    readonly label: string;
                    readonly method: 'GET' | 'POST';
                    readonly path: string;
                    readonly fileType: 'pdf' | 'zip' | 'csv' | 'other';
                }
          )[];
          /**
           * The screen to open — #3897. Server-BUILT: the model names a screen
           * of the action list, never an address. `mode: 'now'` opens it as
           * the answer arrives, `tap` is a button with `label`. Sent only to an
           * app that sent `X-Agrent-Actions`.
           */
          readonly open?: ScreenTarget;
          /** The places to choose between when several records matched. Buttons. */
          readonly choices?: readonly ScreenTarget[];
          /**
           * Answers to the question this one asks (#4123): the crops of the farm,
           * or the growth stages of the crop. Buttons; a tap sends the words as
           * the person's next question. Only for an app that names `replies` in
           * `X-Agrent-Proposals`.
           */
          readonly replies?: readonly string[];
          /**
           * Supplier promotions, as a DISTINCT block the client renders apart
           * from the answer text — #2665, owner ruling 2026-11-05 ("marked as
           * a promotion and kept separate from its advice").
           *
           * Server-BUILT, never model-emitted, exactly like `links`: the model
           * must not author advertising text, and the system prompt forbids it
           * repeating any of these fields in prose. So the separation is
           * structural rather than a request.
           *
           * `safetyWording` carries Reg. (EC) 1107/2009 Art 66's prescribed
           * text for a plant protection product and is `null` otherwise. A
           * client that renders the block MUST render that wording with it —
           * a promotion whose disclosure could not be resolved is dropped
           * server-side rather than sent without one, so a non-null value
           * here is never optional to display.
           *
           * Absent rather than empty when there are none.
           */
          readonly promotions?: readonly {
              readonly id: string;
              readonly company: string;
              readonly product: string;
              readonly details: string | null;
              readonly validTo: string | null;
              readonly safetyWording: string | null;
          }[];
      }
    | { readonly type: 'refusal'; readonly code: RefusalCode; readonly message: string }
    | { readonly type: 'halt'; readonly code: HaltCode; readonly message: string }
    | {
          readonly type: 'done';
          readonly truncatedAny: boolean;
          /**
           * Any tool reported its own result INCOMPLETE — #2639.
           *
           * Here for `truncatedAny`'s reason, which the tool loop states as a
           * principle: a fact that makes the answer partial must not be lost
           * to halt precedence. A turn that was partial AND hit the time
           * budget reports TIME, and without this the partial half would
           * vanish entirely.
           */
          readonly partialAny: boolean;
      };

/**
 * `data: <json>\n\n`, with no `event:` field.
 *
 * The client switches on the payload's own `type`, so adding an event later
 * does not require it to subscribe to a named channel it does not yet know
 * about. Same wire format as `notifications/stream`, which both products
 * already share.
 */
/** The finished answer, as a client keeps it. */
export type AssistantAnswerEvent = Extract<AssistantStreamEvent, { readonly type: 'answer' }>;

export function sseFormat(event: AssistantStreamEvent): string {
    return `data: ${JSON.stringify(event)}\n\n`;
}
