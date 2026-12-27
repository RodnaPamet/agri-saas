/**
 * A `next-intl` double that serves BOTH catalogues, switched per test.
 *
 * The project-wide mock in `tests/rendered/setup.ts` serves English only, so a
 * suite that has to show a screen in Bulgarian and English could not do it in
 * one file. Use it from a test-file factory, which wins over the setup one:
 *
 *     jest.mock('next-intl', () =>
 *         (require('../helpers/bilingual-intl') as typeof import('../helpers/bilingual-intl')).bilingualIntl(),
 *     );
 *     setTestLocale('bg');
 *
 * A missing key THROWS. Echoing it would let a test about untranslated text
 * pass over a string that is not in the catalogue at all.
 */
import { readCatalogue } from './catalogue';

type Values = Record<string, unknown>;
export type TestLocale = 'en' | 'bg';

let current: TestLocale = 'en';

export function setTestLocale(locale: TestLocale): void {
    current = locale;
}

/** Look one string up, for writing an expectation from the catalogue. */
export function message(locale: TestLocale, path: string): string {
    const found = path
        .split('.')
        .reduce<unknown>(
            (o, k) => (o == null ? undefined : (o as Record<string, unknown>)[k]),
            readCatalogue(locale),
        );
    if (typeof found !== 'string') throw new Error(`[bilingual-intl] no ${locale} message at ${path}`);
    return found;
}

/** `{var}` interpolation, `{var, number}` and the `other` branch of a plural — enough here. */
function interpolate(msg: string, values: Values): string {
    return msg
        .replace(/\{(\w+),\s*plural,[^]*?other\s*\{([^{}]*)\}\s*\}/g, (_m, v: string, branch: string) =>
            branch.replace(/#/g, String(values[v])),
        )
        .replace(/\{(\w+),\s*number\}/g, (_m, k: string) => new Intl.NumberFormat(current).format(Number(values[k])))
        .replace(/\{(\w+)\}/g, (_m, k: string) => (values[k] != null ? String(values[k]) : `{${k}}`));
}

function translator(locale: TestLocale, namespace?: string) {
    const full = (key: string) => (namespace ? `${namespace}.${key}` : key);
    const t = (key: string, values: Values = {}) => interpolate(message(locale, full(key)), values);
    const has = (key: string) => {
        try {
            message(locale, full(key));
            return true;
        } catch {
            return false;
        }
    };
    return Object.assign(t, { has, rich: t, markup: t, raw: (key: string) => message(locale, full(key)) });
}

export function bilingualIntl() {
    // One translator per (locale, namespace), so identity is stable across
    // renders as it is in production (#1471).
    const cache = new Map<string, ReturnType<typeof translator>>();
    const passThrough = ({ children }: { children?: unknown }) => children;
    return {
        useLocale: () => current,
        useTranslations: (namespace?: string) => {
            const key = `${current}:${namespace ?? ''}`;
            let t = cache.get(key);
            if (!t) {
                t = translator(current, namespace);
                cache.set(key, t);
            }
            return t;
        },
        useFormatter: () => ({ number: String, dateTime: String, relativeTime: String }),
        useNow: () => new Date(0),
        useTimeZone: () => 'UTC',
        useMessages: () => readCatalogue(current),
        NextIntlClientProvider: passThrough,
        IntlProvider: passThrough,
    };
}
