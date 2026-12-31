/**
 * Which filled forms the CALLING app can open — #3886.
 *
 * A proposal is a claim that a form will open filled, and the form lives in
 * the client. A phone in the field stays on an old version for weeks, so a new
 * kind would reach apps that have no form for it: the answer would say "I have
 * prepared it" over a card that opens nothing.
 *
 * So the app says what it can open, in a header. A header rather than a body
 * field because the body is `.strict()`: a server that does not know the field
 * yet would refuse the whole question.
 *
 * A kind the app did not name is not offered to the model at all (`toolDefs`)
 * and not run if the model asks anyway (`runTool`), the same treatment a farm
 * tool gets while the second AI switch is off.
 */
import { CHANGE_SUBJECTS, type ChangeSubject } from '@/app-layer/ai/assistant/change-draft';
import { MESSAGE_TARGETS, PROPOSAL_KINDS, type MessageTarget, type ProposalKind } from '@/app-layer/ai/assistant/propose';
import { PAGE_FORMS, type PageFormName } from '@/lib/assistant/page-forms';

export const OPENABLE_PROPOSALS_HEADER = 'X-Agrent-Proposals';

/**
 * What an app that sends no header can open: the kinds that shipped before the
 * header existed. CLOSED — a new kind never joins it, or the builds this
 * default is for would be offered a form they do not have.
 */
export const KINDS_BEFORE_THE_HEADER: readonly ProposalKind[] = ['treatment', 'activity', 'cost'];

/**
 * The word in the same header that says the app shows EVERY prepared form of
 * an answer (#3890), not only the last. Never the name of a kind.
 */
export const SEVERAL_FORMS = 'several';

/** Longer than every kind this could ever name; the rest is not read. */
const MAX_HEADER_CHARS = 2000;

/**
 * Parse the header. Unknown names are ignored rather than refused: a newer app
 * names kinds this server does not have yet, and its question must still be
 * answered. A header that is present and names nothing known means the app
 * opens nothing.
 */
export function openableProposals(header: string | null): readonly ProposalKind[] {
    if (header === null) return KINDS_BEFORE_THE_HEADER;
    const named = namesIn(header);
    return PROPOSAL_KINDS.filter((kind) => named.has(kind));
}

/**
 * The records whose edit form the app can open filled: `change.task`,
 * `change.expense` (#3891). Named one by one, because an app gets those forms
 * one by one; the bare word `change` names none.
 */
export function openableChanges(header: string | null): readonly ChangeSubject[] {
    if (header === null) return [];
    const named = namesIn(header);
    return CHANGE_SUBJECTS.filter((subject) => named.has(`change.${subject}`));
}

/**
 * The composers the app can open with a text in them: `message.listing`,
 * `message.channel` (#3891). Named one by one, like the corrections.
 */
export function openableMessages(header: string | null): readonly MessageTarget[] {
    if (header === null) return [];
    const named = namesIn(header);
    return MESSAGE_TARGETS.filter((target) => named.has(`message.${target}`));
}

/** Whether the app shows every prepared form of an answer, or only the last. */
export function opensSeveralForms(header: string | null): boolean {
    return header !== null && namesIn(header).has(SEVERAL_FORMS);
}

/**
 * The word that says the app offers any file for download, and several of them
 * under one answer (#3900). Without it an app has only the ДНЕВНИК's button.
 */
export const OFFERED_FILES_WORD = 'files';
export function offersFiles(header: string | null): boolean {
    return header !== null && namesIn(header).has(OFFERED_FILES_WORD);
}

/** The word that says the app shows an answer's `replies` as buttons (#4123). */
export const REPLIES_WORD = 'replies';
export function showsReplies(header: string | null): boolean {
    return header !== null && namesIn(header).has(REPLIES_WORD);
}

/** The web forms the app can open filled: `page_form.machine`, `page_form.contract` (#3891). */
export function openablePageForms(header: string | null): readonly PageFormName[] {
    if (header === null) return [];
    const named = namesIn(header);
    return PAGE_FORMS.filter((form) => named.has(`page_form.${form}`));
}

function namesIn(header: string): ReadonlySet<string> {
    return new Set(
        header
            .slice(0, MAX_HEADER_CHARS)
            .split(',')
            .map((part) => part.trim().toLowerCase()),
    );
}
