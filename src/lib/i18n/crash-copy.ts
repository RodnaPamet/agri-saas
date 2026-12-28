'use client';

/**
 * What an error page says, in the reader's language, WITHOUT the message
 * catalogue.
 *
 * Every other screen reads `next-intl`. An error boundary must not: it renders
 * because something above or beside it failed, `global-error.tsx` replaces the
 * whole tree including the provider, and a boundary that throws while saying
 * "something went wrong" leaves the farmer on a white page. So these few
 * sentences live here in both languages, and the language comes from the same
 * cookie the server reads, then from the page's own `lang`.
 *
 * `<ErrorState>` takes its default title and button from here for the same
 * reason: the boundaries render it. Anything else belongs in `messages/`.
 */

import { useSyncExternalStore } from 'react';
import { DEFAULT_LOCALE, LOCALE_COOKIE, isLocale, type Locale } from './locales';

const CRASH_COPY = {
    en: {
        heading: 'Something went wrong',
        again: 'Try again',
        dashboard: 'Go to Dashboard',
        reported: 'An unexpected error occurred. Our team has been notified.',
        section:
            'This page encountered an error. You can try again or navigate to another section using the sidebar.',
        errorId: 'Error ID:',
    },
    bg: {
        heading: 'Нещо се обърка',
        again: 'Опитайте отново',
        dashboard: 'Към таблото',
        reported: 'Възникна неочаквана грешка. Екипът ни е уведомен.',
        section:
            'Възникна грешка на тази страница. Опитайте отново или отворете друг раздел от менюто.',
        errorId: 'Номер на грешката:',
    },
} as const satisfies Record<Locale, Record<string, string>>;

export type CrashCopy = (typeof CRASH_COPY)[Locale] & { locale: Locale };

/** The viewer's language, read from the browser. Never throws. */
export function readCrashLocale(): Locale {
    try {
        const cookie = document.cookie
            .split(';')
            .map((part) => part.trim())
            .find((part) => part.startsWith(`${LOCALE_COOKIE}=`))
            ?.slice(LOCALE_COOKIE.length + 1);
        if (isLocale(cookie)) return cookie;
        const lang = document.documentElement.lang;
        if (isLocale(lang)) return lang;
    } catch {
        /* no document, or cookies refused: the default below */
    }
    return DEFAULT_LOCALE;
}

const subscribe = () => () => {};
const serverLocale = (): Locale => DEFAULT_LOCALE;

/** `useSyncExternalStore` so a server-rendered `<ErrorState>` still hydrates. */
export function useCrashCopy(): CrashCopy {
    const locale = useSyncExternalStore(subscribe, readCrashLocale, serverLocale);
    return { ...CRASH_COPY[locale], locale };
}
