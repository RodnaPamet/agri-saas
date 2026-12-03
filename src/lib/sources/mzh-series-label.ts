/**
 * The human name of a МЗХ series («Технологична карта», «Обвързано
 * подпомагане»…) — ONE lookup for both places that show it: the owner's
 * discovery email and the farmers' «Начало» feed (#3308).
 *
 * The names live in the catalogue under `mzhDiscovery.series.<slug>`, where the
 * email already read them, rather than in a second table beside the registry:
 * two spellings of one name is how the email and the phone would come to
 * disagree. `MZH_SERIES` and `RETIRED_MZH_SERIES` in `./mzh-listings` are the
 * population — every series a stored row can carry — and a unit test asserts
 * every member has a Bulgarian entry.
 *
 * Kept out of `mzh-listings.ts` on purpose: that module is pure parsing with
 * no imports, and the OpenAPI build reads its series list. This one loads a
 * message catalogue.
 */
import { translateFor } from '@/lib/i18n/server-messages';
import type { Locale } from '@/lib/i18n/locales';

/** The catalogue key naming a series. */
export function mzhSeriesKey(series: string): string {
    return `mzhDiscovery.series.${series}`;
}

/**
 * The series' name in `locale` — Bulgarian unless asked otherwise, because the
 * feed's contract says Bulgarian and the email goes to a Bulgarian reader.
 *
 * A series with NO entry comes back as its own slug, never as the dotted key:
 * `translateFor` returns the key when it finds nothing, and
 * `mzhDiscovery.series.new-thing` on a farmer's screen is worse than
 * `new-thing`. The miss is still reported — `translateFor` logs
 * `i18n.key_missing` at error level — so the fallback is not silent.
 *
 * `translate` is injectable only so that miss branch can be executed: with
 * both catalogues complete no message-file state reaches it.
 */
export async function mzhSeriesLabel(
    series: string,
    locale: Locale = 'bg',
    translate: typeof translateFor = translateFor,
): Promise<string> {
    const key = mzhSeriesKey(series);
    const label = await translate(locale, key);
    return label === key ? series : label;
}
