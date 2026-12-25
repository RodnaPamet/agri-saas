/**
 * Starting values the assistant leaves for a form on another page — #3891.
 *
 * The assistant prepares; a person looks and saves. Between the two there is a
 * change of page, and the values have to survive it. They travel in
 * `sessionStorage` and never in the page address: an address is kept in the
 * browser history, in server logs and in whatever the person pastes to a
 * colleague, and a counterparty with a price per tonne belongs in none of
 * those.
 *
 * Whoever opens the page writes the start first: the web assistant before it
 * navigates, the phone from a script in the page it is about to show.
 *
 * It is kept with the page it was written for, farm included, so a start left
 * behind by a page that never opened cannot fill a form of another farm, and
 * it stops counting after a few minutes, so nobody opens a page the next day
 * and finds yesterday's form over it.
 */
import { parseYMD } from '@/components/ui/date-picker/date-utils';
import {
    pageOfForm,
    readPageForm,
    type PageFormName,
    type PageFormStart,
} from '@/lib/assistant/page-forms';

/** The phone writes this key too: renaming it breaks the app versions in the field. */
export const FORM_START_KEY = 'agrent.form-start';
/** Said when a start is written, for a page that is already open. */
export const FORM_START_EVENT = 'agrent:form-start';
export const FORM_START_LASTS_MS = 5 * 60_000;

/** What is stored: the draft as the server sent it, the page it is for, and when. */
interface StoredStart {
    readonly page: string;
    readonly at: number;
    readonly draft: unknown;
}

/**
 * Leave a draft for its form. Answers the page to open, or null when there is
 * nothing to open: the draft does not read, or the browser keeps nothing.
 */
export function writeFormStart(farmSlug: string, draft: unknown): string | null {
    const start = readPageForm(draft);
    if (start === null) return null;
    const page = `/t/${farmSlug}${pageOfForm(start)}`;
    const stored: StoredStart = { page, at: Date.now(), draft };
    try {
        window.sessionStorage.setItem(FORM_START_KEY, JSON.stringify(stored));
    } catch {
        return null;
    }
    window.dispatchEvent(new Event(FORM_START_EVENT));
    return page;
}

/**
 * Take the start waiting for this form on this page, once. A start for another
 * form or another page stays where it is; one that is too old, or that does not
 * read, is thrown away.
 */
export function takeFormStart(form: PageFormName): PageFormStart | null {
    try {
        const text = window.sessionStorage.getItem(FORM_START_KEY);
        if (text === null) return null;
        const stored = JSON.parse(text) as Partial<StoredStart> | null;
        const start = readPageForm(stored?.draft);
        const age = Date.now() - Number(stored?.at);
        if (start === null || !(age >= 0 && age <= FORM_START_LASTS_MS)) {
            window.sessionStorage.removeItem(FORM_START_KEY);
            return null;
        }
        if (start.form !== form || stored?.page !== window.location.pathname) return null;
        window.sessionStorage.removeItem(FORM_START_KEY);
        return start;
    } catch {
        return null;
    }
}

/** The values of a start, read the way a form's fields hold them. */
export type FormStartValues = PageFormStart['values'];

/** A text, or a number as it is typed. Undefined when nothing was said. */
export function startText(values: FormStartValues | undefined, field: string): string | undefined {
    const value = values?.[field];
    return typeof value === 'string' || typeof value === 'number' ? String(value) : undefined;
}

export function startNumber(values: FormStartValues | undefined, field: string): number | undefined {
    const value = values?.[field];
    return typeof value === 'number' ? value : undefined;
}

export function startDay(values: FormStartValues | undefined, field: string): Date | undefined {
    return parseYMD(startText(values, field)) ?? undefined;
}

/** The id of a record the server found from the person's words. */
export function startRecordId(values: FormStartValues | undefined, field: string): string | undefined {
    const value = values?.[field];
    return typeof value === 'object' ? value.id : undefined;
}

/** Only the fields that were said, to lay over a form's own values. */
export function onlySaid<T extends object>(values: { [K in keyof T]?: T[K] | undefined }): Partial<T> {
    return Object.fromEntries(
        Object.entries(values).filter(([, value]) => value !== undefined),
    ) as Partial<T>;
}
