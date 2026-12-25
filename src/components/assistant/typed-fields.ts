/**
 * Text a person has typed into the page and could lose by leaving it (#3903).
 *
 * `@/lib/unsaved/registry` is exact, but a form has to report itself there, and
 * many of the app's inline forms do not. An answer must not leave such a page by
 * itself, so a field that is not as the person found it counts too. It cannot
 * know that a field was saved, so it only ever turns «opens» into a button.
 */
import { ASSISTANT_QUESTION_ID } from './panel-state';

const TEXT = [
    'textarea',
    '[contenteditable="true"]',
    'input:not([type="checkbox"]):not([type="radio"]):not([type="file"]):not([type="search"])',
].join(',');

const textOf = (field: Element): string | null =>
    field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement ? field.value : field.textContent;

/** Each field the person has been in, and what it held when they first came. */
const found = new Map<Element, string | null>();

function remember(field: EventTarget | null): void {
    for (const known of found.keys()) if (!known.isConnected) found.delete(known);
    if (!(field instanceof Element) || !field.matches(TEXT) || field.id === ASSISTANT_QUESTION_ID) return;
    if (!found.has(field)) found.set(field, textOf(field));
}

/** Watch from the start of the page, not from the first question. */
export function watchTypedFields(): () => void {
    const onFocus = (event: FocusEvent): void => remember(event.target);
    remember(document.activeElement);
    document.addEventListener('focusin', onFocus);
    return () => {
        document.removeEventListener('focusin', onFocus);
        found.clear();
    };
}

export function hasTypedFields(): boolean {
    return [...found].some(([field, before]) => field.isConnected && textOf(field) !== before);
}
