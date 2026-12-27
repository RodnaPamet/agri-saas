/**
 * A file attached in the conversation, on its way to the form of another page
 * (#3898). In memory and nowhere else: a contract is not something to leave in
 * the browser's storage, and a page loaded anew has simply lost it.
 */
export const WAITING_FILE_EVENT = 'agrent:waiting-file';
const LASTS_MS = 5 * 60_000;

export type FileUse = 'document' | 'boundaries' | 'table' | 'soil';

/** `page` is the address it is for, farm and block included. */
let waiting: { readonly use: FileUse; readonly page: string; readonly file: File; readonly at: number } | null = null;

export function leaveFile(use: FileUse, page: string, file: File): void {
    waiting = { use, page, file, at: Date.now() };
    window.dispatchEvent(new Event(WAITING_FILE_EVENT));
}

/** Once, by the form it is for, on the page it was left for. Another page leaves it where it is. */
export function takeFile(use: FileUse): File | null {
    if (waiting === null || waiting.use !== use || waiting.page !== window.location.pathname) return null;
    const { file, at } = waiting;
    waiting = null;
    return Date.now() - at <= LASTS_MS ? file : null;
}
