/**
 * A crop or a weed the person named, as the value the form stores (#3891).
 *
 * Both lists store one key and show a translated name («Балур» is stored as
 * `Sorghum halepense`), and both routes also keep free text. A name that is in
 * the list has to arrive as its key, or the same weed is counted twice; any
 * other word is kept as it was said.
 */
import { CROP_VALUES } from '@/lib/agriculture/crop-options';
import { WEED_VALUES } from '@/lib/agriculture/weed-options';
import { translateFor } from '@/lib/i18n/server-messages';
import { normalizeCommodity } from '@/lib/market/commodity-vocabulary';

import { cropOf, fold } from './place';

async function catalogueKey(namespace: 'crops' | 'weeds', values: ReadonlySet<string>, said: string): Promise<string | null> {
    const word = fold(said);
    for (const value of values) {
        if (fold(value) === word) return value;
        for (const locale of ['bg', 'en'] as const) {
            if (fold(await translateFor(locale, `${namespace}.${value}`)) === word) return value;
        }
    }
    return null;
}

export async function weedValue(said: string): Promise<string> {
    return (await catalogueKey('weeds', WEED_VALUES, said)) ?? said.trim();
}

export async function cropValue(said: string): Promise<string> {
    const listed = await catalogueKey('crops', CROP_VALUES, said);
    if (listed) return listed;
    const crop = cropOf(said);
    const same = crop === null ? undefined : [...CROP_VALUES].find((v) => normalizeCommodity(v) === crop);
    return same ?? said.trim();
}
