/**
 * A file attached in the conversation, on its way to the form of another page
 * (#3898). In memory and nowhere else: a contract is not something to leave in
 * the browser's storage, and a page loaded anew has simply lost it.
 */
export const WAITING_FILE_EVENT = 'agrent:waiting-file';
const LASTS_MS = 5 * 60_000;

export type FileUse = 'document' | 'boundaries';

let waiting: { readonly use: FileUse; readonly farm: string; readonly file: File; readonly at: number } | null = null;

export function leaveFile(use: FileUse, farm: string, file: File): void {
    waiting = { use, farm, file, at: Date.now() };
    window.dispatchEvent(new Event(WAITING_FILE_EVENT));
}

/** Once, by the form it is for, on the farm it was attached in. */
export function takeFile(use: FileUse, farm: string): File | null {
    if (waiting === null || waiting.use !== use) return null;
    const { file, at, farm: its } = waiting;
    waiting = null;
    return its === farm && Date.now() - at <= LASTS_MS ? file : null;
}
