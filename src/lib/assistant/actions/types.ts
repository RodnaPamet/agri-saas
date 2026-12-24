/**
 * What one entry of the action list says. The list itself is in `./areas`.
 *
 * The app can do several hundred things, and until this list existed the only
 * way to know them all was to read every route. Here each of them is one
 * entry, so the assistant, the written guide, the phone and the web can all
 * ask the same place what the app can do and what a farmer calls it.
 *
 * ## Plain data, and nothing else
 *
 * No import of anything that runs on the server, no functions, no schema
 * objects. The browser, the server and a generator all read these files, and
 * `src/generated/assistant-actions.json` carries them to the phone, so an
 * entry must survive `JSON.stringify` unchanged.
 *
 * ## Fields that are not here yet, on purpose
 *
 * The design also names an English title, the first phone build that can open
 * an action, the kind of record it needs, list filters, the fields of a draft
 * form, the permission it takes and whether it may be done by voice. Nothing
 * reads those yet, and a field nobody checks is wrong within a month. Each
 * one arrives in the change that uses it, together with the check that holds
 * it.
 */

/**
 * The SHORTEST way this action may ever be done from an answer.
 *
 *   · `CARD`    — a card in the answer with one button. The row is saved when
 *                 the person taps it. Only for things that are safe to send
 *                 twice and easy to undo. When the route takes more than that,
 *                 a comment on the entry says which fields the card is for.
 *   · `FORM`    — the app's own form, filled in; the person reads and saves.
 *   · `SCREEN`  — the right screen is opened and the person does it there.
 *                 Every delete, legal record, message to somebody and
 *                 publication belongs here or in `FORM`.
 *   · `COMMAND` — runs at once, because it only opens, shows or downloads, or
 *                 changes something only this person sees (notifications on
 *                 this device, a notification marked as read).
 *   · `FILE`    — starts with a photo or a file the person picks.
 *
 * A write may be a `CARD` or a `COMMAND` only when the guard names it, with a
 * reason, in `ALLOWED` (`tests/guards/assistant-actions-complete.test.ts`).
 *
 * It is an upper limit and not a promise: a card that is missing something
 * falls back to its form, and any of them may fall back to the screen.
 */
export type ActionWay = 'CARD' | 'FORM' | 'SCREEN' | 'COMMAND' | 'FILE';

export interface AssistantAction {
    /**
     * `area.name`, where the area is the file the entry sits in. PERMANENT:
     * never renamed and never used again for something else, because phones
     * already installed hold the old value.
     */
    readonly key: string;
    /**
     * Bulgarian, and clear away from its screen. The words of the button when
     * they say what happens; «Генерирай» or «Премести» need what they act on.
     */
    readonly title: string;
    /** Two to four ways a farmer would ask for it out loud. */
    readonly words: readonly string[];
    readonly way: ActionWay;
    /**
     * The page template it is done on, brackets intact, or `null` when the web
     * has no page for it. Many actions share one page.
     */
    readonly web: string | null;
    /**
     * The writes and downloads this action performs, as `METHOD /path`. Each
     * belongs to exactly one entry. Plain reads are not listed: a person
     * reaches them through `web`.
     */
    readonly covers: readonly string[];
    /**
     * Only on a `CARD` whose route does not take an `Idempotency-Key`: why a
     * second send of the same card cannot make a second record.
     */
    readonly naturalKey?: string;
}
