/**
 * Whether the CALLING app can open a screen the assistant names — #3897.
 *
 * The same problem as `openable-proposals.ts`: an answer that says «Отварям
 * Дневника» in an app that does not know how to act on it is a broken promise.
 * So the app says it can, in a header, and `open_screen` is not offered to the
 * model for an app that stays silent.
 *
 * The web client sends `web`: it runs the same release as this server, so it
 * opens every screen of the table that has a page, which is all of them.
 * Anything else, a phone's number included, opens nothing yet. The phone's
 * half (agrent-ios#909) brings the version each screen first shipped in.
 */
export const OPENABLE_SCREENS_HEADER = 'X-Agrent-Actions';

export type ScreenClient = 'web';

/** Null when the app did not say it can open screens. */
export function screenClient(header: string | null): ScreenClient | null {
    return header?.trim().toLowerCase() === 'web' ? 'web' : null;
}
