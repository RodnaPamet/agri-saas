/**
 * The growth stages to choose from for a crop, as Bulgarian farmers name them
 * and with their BBCH codes: «Братене (BBCH 21–29)» (#4123, owner 2026-12-31).
 *
 * The codes are the BBCH monograph's; the names are the ones in use, checked
 * against the application periods of the БАБХ register. What is stored is the
 * text: the column admits a code or a name, and a farmer may write their own.
 */
import { registerCrop } from './register-crops';

export interface GrowthStage {
    readonly name: string;
    readonly from: number;
    readonly to: number;
}

const list = (...rows: ReadonlyArray<readonly [string, number, number]>): readonly GrowthStage[] =>
    rows.map(([name, from, to]) => ({ name, from, to }));

const BEFORE: readonly [string, number, number] = ['Преди поникване', 0, 8];

const CEREALS = list(
    BEFORE, ['Поникване', 9, 10], ['2–3-ти лист', 12, 13], ['Братене', 21, 29], ['Вретенене', 30, 36], ['Флагов лист', 37, 39], ['Подуване на влагалището', 41, 49],
    ['Изкласяване', 51, 59], ['Цъфтеж', 61, 69], ['Млечна зрялост', 71, 77], ['Восъчна зрялост', 83, 87], ['Пълна зрялост', 89, 92],
);
const MAIZE = list(
    BEFORE, ['Поникване', 9, 11], ['2–4-ти лист', 12, 14], ['5–6-ти лист', 15, 16], ['7–9-ти лист', 17, 19], ['Удължаване на стъблото', 30, 39],
    ['Изметляване', 51, 59], ['Цъфтеж', 61, 69], ['Млечна зрялост', 71, 79], ['Восъчна зрялост', 83, 85], ['Пълна зрялост', 87, 89],
);
const RAPESEED = list(
    BEFORE, ['Поникване', 9, 10], ['Розетка', 11, 19], ['Разклоняване', 21, 29], ['Удължаване на стъблото', 30, 39], ['Бутонизация', 50, 57],
    ['Жълт бутон', 59, 59], ['Цъфтеж', 60, 69], ['Образуване на шушулките', 71, 79], ['Зреене', 80, 89],
);
const SUNFLOWER = list(
    BEFORE, ['Поникване', 9, 10], ['2–4-ти лист', 12, 14], ['5–8-ми лист', 15, 18], ['Удължаване на стъблото', 30, 39], ['Бутонизация', 51, 59],
    ['Цъфтеж', 61, 69], ['Наливане на семето', 71, 79], ['Зреене', 80, 89],
);
const PULSES = list(
    BEFORE, ['Поникване', 9, 10], ['Развитие на листата', 11, 19], ['Удължаване на стъблото', 30, 39], ['Бутонизация', 50, 59],
    ['Цъфтеж', 60, 69], ['Образуване на бобовете', 71, 79], ['Зреене', 80, 89],
);
const POTATO = list(
    BEFORE, ['Поникване', 9, 10], ['Развитие на листата', 11, 19], ['Склопяване на редовете', 31, 39], ['Образуване на клубените', 40, 49],
    ['Бутонизация', 51, 59], ['Цъфтеж', 60, 69], ['Пожълтяване на листата', 91, 97],
);
const VINE = list(
    ['Покой', 0, 0], ['Набъбване на пъпките', 1, 5], ['Разпукване на пъпките', 7, 9], ['Развитие на листата', 11, 19], ['Поява на ресите', 53, 57],
    ['Цъфтеж', 60, 69], ['Завръз', 71, 73], ['Грахово зърно', 75, 75], ['Затваряне на грозда', 77, 79], ['Прошарване', 81, 85], ['Зрялост', 89, 89], ['Листопад', 93, 97],
);
const POME = list(
    ['Покой', 0, 0], ['Набъбване и разпукване на пъпките', 51, 53], ['Миши уши', 54, 54], ['Зелен бутон', 55, 56], ['Розов бутон', 57, 57], ['Балон', 59, 59],
    ['Цъфтеж', 60, 69], ['Завръз', 71, 74], ['Нарастване на плодовете', 75, 79], ['Зреене', 81, 87], ['Листопад', 93, 97],
);
const STONE = list(
    ['Покой', 0, 0], ['Набъбване и разпукване на пъпките', 51, 54], ['Бутон', 55, 57], ['Балон', 59, 59], ['Цъфтеж', 60, 69], ['Завръз', 71, 73],
    ['Нарастване на плодовете', 75, 79], ['Зреене', 81, 89], ['Листопад', 93, 97],
);
const FRUITING_VEGETABLES = list(
    BEFORE, ['Поникване', 9, 10], ['Развитие на листата', 11, 19], ['Разклоняване', 21, 29], ['Бутонизация', 51, 59], ['Цъфтеж', 61, 69],
    ['Образуване на плодовете', 71, 79], ['Зреене', 81, 89],
);
const BEET = list(
    BEFORE, ['Поникване', 9, 10], ['2–4-ти лист', 12, 14], ['5–9-ти лист', 15, 19], ['Склопяване на редовете', 31, 39], ['Техническа зрялост', 49, 49],
);
/** The scale's own principal stages, which hold for any crop. */
const ANY_CROP = list(
    BEFORE, ['Поникване', 9, 9], ['Развитие на листата', 10, 19], ['Разклоняване или братене', 20, 29], ['Удължаване на стъблото', 30, 39],
    ['Бутонизация', 50, 59], ['Цъфтеж', 60, 69], ['Образуване на плодовете', 70, 79], ['Зреене', 80, 89], ['Край на вегетацията', 90, 99],
);

/** By the names `registerCrop` answers with, whatever the farm wrote. */
const BY_CROP: ReadonlyArray<readonly [readonly string[], readonly GrowthStage[]]> = [
    [['пшеница', 'ечемик', 'тритикале', 'овес', 'ръж'], CEREALS],
    [['царевица'], MAIZE],
    [['рапица'], RAPESEED],
    [['слънчоглед'], SUNFLOWER],
    [['грах', 'фасул', 'соя', 'нахут', 'леща'], PULSES],
    [['картофи'], POTATO],
    [['лозя'], VINE],
    [['ябълки', 'круши'], POME],
    [['праскови', 'сливи', 'череши', 'вишни', 'кайсии'], STONE],
    [['домати', 'пипер', 'патладжан', 'краставици', 'тикви', 'дини', 'пъпеши'], FRUITING_VEGETABLES],
    [['цвекло'], BEET],
];
const STAGES = new Map(BY_CROP.flatMap(([crops, stages]) => crops.map((crop) => [crop, stages] as const)));

export function growthStagesOf(crop: string | null | undefined): readonly GrowthStage[] {
    const named = registerCrop(crop);
    return (named === null ? undefined : STAGES.get(named)) ?? ANY_CROP;
}

const code = (n: number) => String(n).padStart(2, '0');
const codes = (from: number, to: number) => `BBCH ${code(from)}${to === from ? '' : `–${code(to)}`}`;

/** «Братене (BBCH 21–29)»: what is chosen, stored and printed. */
export const stageLabel = (stage: GrowthStage): string => `${stage.name} (${codes(stage.from, stage.to)})`;

export const stageLabelsOf = (crop: string | null | undefined): string[] => growthStagesOf(crop).map(stageLabel);

/** Other words for a stage: what is said → the start of the name it has here. */
const ALSO_CALLED: ReadonlyArray<readonly [RegExp, string]> = [
    [/^(?:начал\p{L}* на |край на |пъл\p{L}* |масов\p{L}* )?цъфт/u, 'цъфт'],
    [/^(?:разбрат|братен)/u, 'братен'],
    [/^(?:вретен|изправяне)/u, 'вретен'],
    [/^(?:класен|изклас)/u, 'изклас'],
    [/^(?:бутон|пъпк)/u, 'бутон'],
    [/^пони[кц]/u, 'поникв'],
    [/^(?:омекв|прошар)/u, 'прошар'],
];
/** As much of a word as its endings leave: «млечната зрелост» is «млечна зрялост». */
const plain = (said: string) => said.toLowerCase().replace(/зрел/gu, 'зрял').replace(/[„“"«».]/gu, '').replace(/^(?:(?:във?|фаза|фенофаза)\s+)+/u, '')
    .replace(/(\p{L}{4,})(?:та|то|ът|а|я)(?!\p{L})/gu, '$1').replace(/\s+/gu, ' ').trim();

/**
 * What a person said, in the form above when it is one of the crop's stages.
 * A code of their own stays: «BBCH 25» is «Братене (BBCH 25)», not the whole
 * of it. Anything else is kept as said.
 */
export function stageSaid(crop: string | null | undefined, said: string): string {
    const words = said.trim();
    const stages = growthStagesOf(crop);
    if (stages.some((stage) => stageLabel(stage) === words)) return words;
    const bare = /^(?:(?:bbch|ббч|фаза|фенофаза)[\s:]*)?(\d{1,2})(?:\s*(?:[-–—]|до)\s*(\d{1,2}))?$/iu.exec(words);
    if (bare) {
        const from = Number(bare[1]);
        const to = Number(bare[2] ?? bare[1]);
        const stage = stages.find((one) => one.from <= from && to <= one.to);
        if (to < from) return words;
        return stage ? `${stage.name} (${codes(from, to)})` : codes(from, to);
    }
    // A number that is more than a code («3-ти лист») is the person's own words.
    if (/\d/u.test(words)) return words;
    const asked = plain(words);
    const start = ALSO_CALLED.find(([pattern]) => pattern.test(asked))?.[1] ?? asked;
    if (start.length < 4) return words;
    const matching = stages.filter((stage) => plain(stage.name).startsWith(start));
    // «бутон» of an apple is green or pink: which one was not said.
    return matching.length === 1 ? stageLabel(matching[0]) : words;
}
