'use client';

/**
 * The feeds' own codes in the reader's language: `with-tax`, `GLOBAL`,
 * `USD/mt`. «Тенденции», the dashboard card and the strip above a price channel
 * all read them here, so a price is described in the same words on each.
 *
 * A stored value is matched whole, except the EU's national average, whose
 * wording is the EU's and has changed before. One not listed is shown as it
 * came, because a guess would describe a different price; so it is only listed when this
 * repository says what it means.
 *
 * @module components/trends/use-series-words
 */
import { useTranslations } from 'next-intl';

import { isNationalAverage } from '@/lib/market/price-choice';

const STAGE_KEYS: Readonly<Record<string, string>> = {
    // Oil Bulletin: 640 EUR/1000l apart, so the words must say which.
    'with-tax': 'words.stage.withTax',
    'without-tax': 'words.stage.withoutTax',
    // МЗХ's «изкупни цени».
    PURCHASE: 'words.stage.purchase',
    EXW: 'words.stage.farmGate',
    FGATE: 'words.stage.farmGate',
    FOB: 'words.stage.portLoaded',
    'Departure from farm or from production area - on truck or other transport means': 'words.stage.farmGate',
};
const REGION_KEYS: Readonly<Record<string, string>> = { GLOBAL: 'words.region.world', EU: 'words.region.eu' };
const UNIT_KEYS: Readonly<Record<string, string>> = {
    'USD/mt': 'words.unit.usdPerTonne',
    'USD per metric ton': 'words.unit.usdPerTonne',
};

export function useSeriesWords() {
    const t = useTranslations('trends');
    const say = (keys: Readonly<Record<string, string>>, code: string) =>
        Object.hasOwn(keys, code) ? t(keys[code]) : code;
    return {
        /** A known stage reads on its own; an unknown one is named as a stage. */
        stage: (code: string) =>
            isNationalAverage(code)
                ? t('words.stage.average')
                : Object.hasOwn(STAGE_KEYS, code)
                  ? t(STAGE_KEYS[code])
                  : t('provenance.stageLabel', { stage: code }),
        region: (code: string) => say(REGION_KEYS, code),
        unit: (code: string) => say(UNIT_KEYS, code),
    };
}
