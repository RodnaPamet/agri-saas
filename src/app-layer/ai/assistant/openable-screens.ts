/**
 * Which screens the CALLING app can open when the assistant names one — #3897.
 *
 * The same problem as `openable-proposals.ts`: an answer that says «Отварям
 * Дневника» in an app that does not know how to act on it is a broken promise.
 * So the app says it can, in a header, and `open_screen` is not offered to the
 * model for an app that stays silent.
 *
 * The web client sends `web`: it runs the same release as this server, so it
 * opens every screen of the table that has a page, which is all of them.
 *
 * A phone sends the KEYS it can open (agrent-ios#909), like the kinds of form
 * it can fill. A version number would need a table here of what each release
 * learned, and that table would be wrong the first time a release slipped. A
 * page the phone does not list is still named to the model, so that «отвори
 * договорите» is answered with where the page is and not with a guess.
 */
import { ASSISTANT_SCREENS } from '@/lib/assistant/screens';

export const OPENABLE_SCREENS_HEADER = 'X-Agrent-Actions';

/** `web` for every screen, or the keys the app listed. */
export type ScreenClient = 'web' | ReadonlySet<string>;

/** Not a screen: the app's «Задачи» can show «днес» and «утре» alone (#4001). */
const TASKS_BY_DAY = 'tasks.by-day';

const KNOWN: ReadonlySet<string> = new Set(ASSISTANT_SCREENS.map((screen) => screen.key));

/** Null when the app named no screen this server has. An unknown key is ignored. */
export function screenClient(header: string | null): ScreenClient | null {
    const named = (header ?? '')
        .split(',')
        .map((key) => key.trim().toLowerCase())
        .filter(Boolean);
    if (named.length === 1 && named[0] === 'web') return 'web';
    const keys = new Set(named.filter((key) => KNOWN.has(key)));
    if (keys.size === 0) return null;
    if (named.includes(TASKS_BY_DAY)) keys.add(TASKS_BY_DAY);
    return keys;
}

export function opensInApp(client: ScreenClient, key: string): boolean {
    return client === 'web' || client.has(key);
}

export const filtersByDay = (client: ScreenClient): boolean => client === 'web' || client.has(TASKS_BY_DAY);
