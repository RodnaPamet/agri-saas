/**
 * The doses a sentence states: an amount and what it is PER, the strength of a
 * solution, a dilution, how many treatments, and «удвоете дозата».
 *
 * An amount's basis is looked for right after it, then anywhere in its sentence,
 * then in what the answer named last, then in the QUESTION: «300 мл» to «Колко в
 * 10 л вода?» is 300 мл in ten litres, and to «Колко на декар?» per decare.
 *
 * A per cent is a strength unless the words beside it say it is something else
 * (moisture, cover, yield, a share OF something). It is looked for wherever the
 * question or the sentence is about a dose or a treatment, so no wording has to
 * be listed. A volume the text calls water or spray mix is marked, because it is
 * never the dose of a product.
 */
import { classifyAdvisoryIntent } from './classify-intent';
import {
    TIME_UNIT,
    WORD,
    figurePattern,
    hasNumber,
    justBefore,
    matches,
    readNumber,
    readWords,
    unitSet,
    unreadFigures,
    type Figure,
    type Kind,
    type Match,
    type Unit,
} from './figures';
import {
    AREA,
    B,
    CUBE,
    DIGITS,
    E,
    FORMULATION,
    PERCENT_IN_WORD,
    PER_CENT,
    RATE,
    SPOONFUL,
    SQUARE_METRE,
    VOLUME_OR_MASS,
    YEARS,
    isRain,
} from './prescriptions';
import { SPRAYING, SPRAY_PRODUCT } from './waiting-words';

const UNITS: readonly Unit[] = [
    ['мл|милилитр\\p{L}*|милилитър|см3|см³|куб\\.?\\s?см|ml|millilit\\p{L}*|cm3|cm³|cc', 'volume', 1],
    [CUBE, 'volume', 1],
    ['л|литр\\p{L}*|литър|l|lit(?:er|re)s?', 'volume', 1000],
    ['мг|mg', 'mass', 0.001],
    ['г|гр|грам\\p{L}*|g|grams?', 'mass', 1],
    ['кг|килограм\\p{L}*|kg|kilograms?', 'mass', 1000],
    ['lbs?|pounds?', 'mass', 453.59237],
    ['капач\\p{L}*|capfuls?', 'cap', 1],
    ['fl\\.?\\s?oz|oz|ounces?', 'oz', 1],
    ['gal(?:lons?)?', 'gal', 1],
    ['ppm', 'ppm', 1],
    ['pints?', 'pint', 1],
    ['quarts?', 'quart', 1],
    ...(Object.keys(SPOONFUL) as Array<keyof typeof SPOONFUL>).map((kind) => [SPOONFUL[kind], kind, 1] as const),
];
/** Tonnes are a dose only per area (manure, lime); a bare «3 тона» is a load. */
const TONNE = 'т|тон\\p{L}*|t|tonnes?|tons?';
/** So are packets: «2 опаковки на декар», not «купете 2 опаковки». */
const PACK = 'опаковк\\p{L}*|пакет\\p{L}*|флакон\\p{L}*|бутилк\\p{L}*|packs?|packets?|bottles?';
const LOOSE_UNITS: readonly Unit[] = [[TONNE, 'mass', 1_000_000], [PACK, 'pack', 1]];
const DOSE_UNITS = unitSet(UNITS);
const AMOUNTS = unitSet([...UNITS, ...LOOSE_UNITS]);

/**
 * How many of what an amount is per: «10», «десет», «десетте», «сто и петдесет».
 * A range or a count this cannot read gives no rate at all (`readCount`).
 */
const NUM = `(?:${DIGITS}(?:-?т[еа])?|${WORD}(?:т[еа])?${E})`;
const COUNT = `(${NUM}(?:(?:\\s?[-–—]\\s?|\\s+(?:(?:до|и|или|to|or|and)\\s+)?)${NUM}){0,4})`;
const PREPOSITION = 'на|за|в|във|към|per|a|an|in|to|for|each|every';
/** Between the preposition and the count: «на площ от 10 дка», «на всеки 10 дка», «за моите 10 дка». */
const FILLER = `(?:(?:площ\\p{L}*(?:\\s+от)?|блок\\p{L}*\\s+от|вс[ея]к\\p{L}*|всички(?:те)?|(?:мо|наш|ваш|тво)ите|тези|an\\s+area\\s+of|the|each|every|all|my|our|your|these)\\s+)?`;
/** One word between the count and the area: «10 обработваеми декара». Never a unit. */
const ADJECTIVE = `(?:((?!(?:${PREPOSITION}|от|до|по|с|и|или|of|and|or|${VOLUME_OR_MASS})${E})\\p{L}+)\\s+)?`;
const HECTOLITRE = 'хл|hl|хектолит\\p{L}*|hectolit\\p{L}*';
const LITRE = 'литр\\p{L}*|литър|л|lit(?:er|re)s?|l';
const WATER_WORD = '(?:вода\\p{L}*|разтвор\\p{L}*|работен\\s+разтвор|(?:of\\s+)?(?:water|solution))';
const KILOGRAM = 'килограм\\p{L}*|кг|kilograms?|kg';
/** Kilograms or a hundred of them; anything else that a dose of mass is per is a tonne. */
const MASS_UNIT = `(${KILOGRAM}|dt|центнер\\p{L}*)`;
const SEED = '(?:семе\\p{L}*|посевен\\p{L}*|зърно\\p{L}*|seeds?|grain)';
/**
 * What a dose is per when it is not per area, water or seed, by the stems of its
 * names. The two languages share a name, because a Bulgarian answer may cite an
 * English passage.
 */
const THINGS: Readonly<Record<string, string>> = {
    tank: 'резервоар|пръскачк|цистерн|tank|sprayer|knapsack|backpack',
    barrel: 'варел|barrel',
    can: 'бидон|туб',
    bucket: 'кофа|кофи|bucket',
    plant: 'растени|стрък|plant',
    tree: 'дърв|tree',
    bush: 'храст|bush',
    root: 'корен|root',
    hole: 'гнезд|дупк|hole',
    pot: 'саксии|саксия|pot',
    bed: 'лех',
    row: 'row',
    hive: 'кошер|hive',
    animal: 'глав|животн|крав|head|animal|cow',
};
const VESSELS = new Set(['tank', 'barrel', 'can', 'bucket']);
const thingOf = (stem: string) => Object.keys(THINGS).find((k) => new RegExp(`^(?:${THINGS[k]})$`, 'iu').test(stem))!;
const THING = `(${Object.values(THINGS).join('|')})\\p{L}*`;

/** «/дка», « на », « глифозат на всеки »: what joins an amount to what it is per. */
const LINK = new RegExp(
    `^(?:\\s+(?!(?:${PREPOSITION})${E})[\\p{L}-]+){0,3}?(?:\\s*(\\/)\\s*|\\s+(${PREPOSITION})\\s+)${FILLER}`,
    'iu',
);
const AREA_AT = new RegExp(`^(?:${COUNT}[\\s-]?)?${ADJECTIVE}(${AREA}|${SQUARE_METRE})${E}`, 'iu');
const WATER_AT = new RegExp(`^(?:${COUNT}[\\s-]?)?(?:(${HECTOLITRE})|${LITRE})${E}`, 'iu');
const MASS_AT = new RegExp(`^(?:${COUNT}[\\s-]?)?(?:${MASS_UNIT}|${TONNE})${E}`, 'iu');
const THING_AT = new RegExp(`^(?:${COUNT}[\\s-]?)?(?:${THING}|(\\p{L}{2,}))`, 'iu');
/**
 * «На листата», «на пшеницата», «на почвата», «на ръка»: where or how, not how
 * much per what. The amount stays one with no basis.
 */
const WHERE = new RegExp(
    '^(?:лист|почв|посев|култур|нив|пол|блок|пшени|ечеми|цареви|слънчог|рапи|домат|ръка|сухо|вечер|сутрин|ден|дни|седмиц|месец|сезон|час|година'
        + '|leaves|leaf|soil|crop|field|wheat|barley|maize|day|week|month|season|hour|year)',
    'iu',
);

/** The same four anywhere in a sentence, for «На 10 декара са нужни 300 мл». */
const LEAD = `(?:${B}(${PREPOSITION})\\s+${FILLER})`;
const ANY_AREA = new RegExp(`${LEAD}?${B}(?:${COUNT}[\\s-]?)?${ADJECTIVE}(${AREA})${E}`, 'giu');
/** A square metre must be what something is per: «Площта е 500 м²» is a size. */
const ANY_METRE = new RegExp(`${LEAD}(?:${COUNT}[\\s-]?)?${ADJECTIVE}(${SQUARE_METRE})${E}`, 'giu');
/** «За 100 л 1% бордолезов разтвор»: a word or two that say which mix. */
const WHICH_MIX = `(?:(?:${DIGITS}\\s?%|(?!(?:${PREPOSITION}|от|с|със|и|или|of|with|and|or|${VOLUME_OR_MASS})${E})\\p{L}+)\\s+){0,2}?`;
const ANY_WATER = new RegExp(
    `${LEAD}(?:${COUNT}[\\s-]?(?:(${HECTOLITRE})|${LITRE})${E}(\\s+${WHICH_MIX}${WATER_WORD})?|(?:${LITRE})\\s+${WATER_WORD}|(?:${HECTOLITRE})${E})`,
    'giu',
);
/** «Колко Карате на литър?», "per litre": one litre of water, said or not. Not "in litres" or "a litre". */
const PER_LITRE = new RegExp(`${B}(?:на|per)\\s+${FILLER}(?:литър|л|lit(?:er|re)|l)${E}(?!\\s+${WATER_WORD})`, 'giu');
/** «Колко за 100 литра?»: nothing follows that would say litres of what. */
const NOTHING_FOLLOWS = /^\s*(?:[?.!,;:–—-]|$)/u;
const ANY_SEED = new RegExp(`${LEAD}(?:${COUNT}[\\s-]?)?(?:${MASS_UNIT}|${TONNE})\\s+(?:\\p{L}+\\s+)?${SEED}`, 'giu');
/** «100 кг семе – 50 мл», «10 л вода: 20 мл»: the heading of what follows, with no preposition. */
const HEADS = `(?:^|[.;,:(])\\s?${COUNT}[\\s-]?`;
const SEED_HEAD = new RegExp(`${HEADS}(?:${MASS_UNIT}|${TONNE})\\s+(?:\\p{L}+\\s+)?${SEED}\\s?[:=–—-]\\s`, 'giu');
const WATER_HEAD = new RegExp(`${HEADS}(?:(${HECTOLITRE})|${LITRE})\\s+${WATER_WORD}\\s?[:=–—-]\\s`, 'giu');
const ANY_THING = new RegExp(`${LEAD}(?:${COUNT}[\\s-]?)?${THING}`, 'giu');
function readCount(text: string | undefined): number | null {
    if (text === undefined) return 1;
    const digits = text.replace(/-?т[еа]$/iu, '');
    const n = ONLY_DIGITS.test(digits) ? readNumber(digits) : readWords(text);
    return n === 0 ? null : n;
}
const ONLY_DIGITS = new RegExp(`^${DIGITS}$`, 'u');

/** What an amount is per, and where the text says so. `size: null`: how many could not be read. */
export interface Per {
    basis: string;
    size: number | null;
    counted: boolean;
    start: number;
    end: number;
    /** Said with a preposition: «на 10 дка», not «имам 10 дка». */
    linked: boolean;
    /** «В 30 л вода»: what it is mixed into, which an area named beside it outranks. */
    dissolved?: boolean;
}

/** A hectare is ten decares, an are a tenth and a decare 1000 m², so all are read per decare. */
function areaOf(word: string): { basis: 'decare' | 'acre'; decares: number } {
    const w = word.toLowerCase();
    if (/^acre/.test(w)) return { basis: 'acre', decares: 1 };
    if (/^(?:[mм][²2]|кв|sq)/.test(w)) return { basis: 'decare', decares: 0.001 };
    if (/^ар/.test(w)) return { basis: 'decare', decares: 0.1 };
    return { basis: 'decare', decares: /^(?:ха|хек|ha|hect)/.test(w) ? 10 : 1 };
}

/**
 * How many areas. With no count, «на декар» and «всеки декар» are one, but
 * «моите декари» and «десетината декара» are a number nobody can read.
 */
function howMany(count: string | undefined, adjective: string | undefined, word: string, linked: boolean): number | null {
    if (count !== undefined) return readCount(count);
    if (/^(?:декари|хектари|decares|hectares|acres)/iu.test(word)) return null;
    if (adjective === undefined) return linked ? 1 : null;
    return /^(?:вс[ея]к|цял|each|every|whole)/iu.test(adjective) || /^(?:декар(?:ът)?|хектар(?:ът)?|decare|hectare|acre|кв.*)$/iu.test(word)
        ? 1
        : null;
}

const JOINED = new RegExp(`(?:\\/\\s*|${B}(?:${VOLUME_OR_MASS})\\.?\\s+)$`, 'iu');

/** Every area, water, seed and thing a sentence names that an amount may be per. */
function persIn(sentence: string): Per[] {
    const out: Per[] = [];
    const add = (m: RegExpMatchArray, basis: string, size: number | null, count: string | undefined, linked: boolean) =>
        out.push({ basis, size, counted: count !== undefined && size !== 1, start: m.index!, end: m.index! + m[0].length, linked });
    const area = (m: RegExpMatchArray) => {
        const [, preposition, count, adjective, word] = m;
        const linked = preposition !== undefined || JOINED.test(sentence.slice(Math.max(0, m.index! - 24), m.index));
        const a = areaOf(word);
        const n = howMany(count, adjective, word, linked);
        add(m, a.basis, n === null ? null : n * a.decares, n === 1 ? undefined : count, linked);
    };
    for (const m of sentence.matchAll(ANY_AREA)) area(m);
    if (out.length === 0) for (const m of sentence.matchAll(ANY_METRE)) area(m);
    for (const m of sentence.matchAll(ANY_WATER)) {
        // «За 3 л препарат» is not water; «на 10 л» is, said or not.
        const unsaid = m[4] === undefined && m[2] !== undefined && /^(?:за|for)$/iu.test(m[1]);
        if (unsaid && !NOTHING_FOLLOWS.test(sentence.slice(m.index + m[0].length))) continue;
        const hectolitre = m[3] ?? (m[2] === undefined && ENDS_IN_HECTOLITRE.test(m[0]) ? 'hl' : undefined);
        add(m, 'water', litres(m[2], hectolitre), m[2] ?? hectolitre, true);
    }
    for (const m of sentence.matchAll(PER_LITRE)) add(m, 'water', 1, undefined, true);
    for (const m of sentence.matchAll(ANY_SEED)) add(m, 'mass', kilograms(m[2], m[3]), m[2], true);
    for (const m of sentence.matchAll(SEED_HEAD)) add(m, 'mass', kilograms(m[1], m[2]), m[1], true);
    for (const m of sentence.matchAll(WATER_HEAD)) add(m, 'water', litres(m[1], m[2]), m[1], true);
    for (const m of sentence.matchAll(ANY_THING)) {
        const thing = thingOf(m[3]);
        if (!perThing(m[1], m[2], thing)) continue;
        add(m, thing, readCount(m[2]), m[2], true);
    }
    return out;
}

const ENDS_IN_HECTOLITRE = new RegExp(`(?:${HECTOLITRE})$`, 'iu');

const scaled = (n: number | null, size: number) => (n === null ? null : n * size);
const litres = (count: string | undefined, hectolitre: string | undefined) => scaled(readCount(count), hectolitre ? 100 : 1);
/** A tonne when no smaller unit was read. */
const kilograms = (count: string | undefined, unit: string | undefined) =>
    scaled(readCount(count), !unit ? 1000 : /^(?:dt|цент)/iu.test(unit) ? 100 : 1);

/** «За дървета» says what for; «за 10 дървета», «на дърво» and «в резервоара» say per what. */
function perThing(link: string, count: string | undefined, thing: string): boolean {
    return count !== undefined || VESSELS.has(thing) || !/^(?:за|for|в|във|in|to|към)$/iu.test(link);
}

/** What the text right after an amount says it is per; `null` when it does not. */
function directPer(rest: string, from: number): Per | null {
    const link = LINK.exec(rest);
    if (!link) return null;
    const tail = rest.slice(link[0].length);
    const at = (m: RegExpExecArray, basis: string, size: number | null, count: string | undefined): Per => ({
        basis, size, counted: count !== undefined && size !== 1, start: from, end: from + link[0].length + m[0].length, linked: true,
    });
    const area = AREA_AT.exec(tail);
    if (area) {
        const a = areaOf(area[3]);
        const n = howMany(area[1], area[2], area[3], true);
        return at(area, a.basis, n === null ? null : n * a.decares, n === 1 ? undefined : area[1]);
    }
    const water = WATER_AT.exec(tail);
    if (water) return { ...at(water, 'water', litres(water[1], water[2]), water[1] ?? water[2]), dissolved: /^(?:в|във|in)$/iu.test(link[2] ?? '') };
    const mass = MASS_AT.exec(tail);
    if (mass) return at(mass, 'mass', kilograms(mass[1], mass[2]), mass[1]);
    const thing = THING_AT.exec(tail);
    if (!thing) return null;
    const [, count, known, other] = thing;
    if (known) {
        const name = thingOf(known);
        return perThing(link[1] ?? link[2], count, name) ? at(thing, name, readCount(count), count) : null;
    }
    // A word nobody listed, right after «на», «per» or a slash, is still
    // something the amount is per. After «за» or «в» it is what for, or where.
    if (WHERE.test(other) || !/^(?:\/|на|per|each|every)$/iu.test(link[1] ?? link[2])) return null;
    return at(thing, other.toLowerCase().slice(0, 5), readCount(count), count);
}

/**
 * Which of several an amount is per: the one they all agree on, else the last
 * one before it («На 1 дка 300 мл, на 10 дка 3 л»), else nobody can tell.
 */
function choose(pers: readonly Per[], start: number): Per | null {
    if (pers.length === 0) return null;
    if (new Set(pers.map((p) => `${p.basis}:${p.size}`)).size === 1) return pers[0];
    const before = pers.filter((p) => p.end <= start).sort((a, b) => b.end - a.end)[0];
    return before ?? { ...pers[0], size: null };
}
const isArea = (p: Per) => p.basis === 'decare' || p.basis === 'acre';

/** What a question says about amounts, for an answer that does not say it again. */
export interface Asked {
    /** What it asks per: «на декар», «в 10 л вода», «за пръскачка 15 л», «на дърво». */
    per: Per | null;
    /** The one area the farmer has, however it is said: «Имам 10 декара». */
    farm: Per | null;
    /** It asks how much or how strong, or is about a treatment: a per cent in the answer is a strength. */
    strength: boolean;
    /** It asks for a per cent of something else: «колко процента протеин», "at what humidity". */
    percentOf: boolean;
    /** It asks how much WATER. */
    water: boolean;
    /** It asks how many times to treat. */
    treatments: boolean;
}
const VESSEL = new RegExp(`${B}(?:${[...VESSELS].map((v) => THINGS[v]).join('|')})\\p{L}*`, 'iu');
const VESSEL_SIZE = new RegExp(`${B}(${DIGITS})[\\s-]?(?:${LITRE})\\p{L}*(?!\\s?\\/)`, 'iu');
const ASKS_STRENGTH = new RegExp(`${B}(?:концентрац|разтвор|процент|strength|concentrat|solution|per\\s?cent)|%`, 'iu');
const ASKS_WATER = new RegExp(
    `${B}(?:колко|какво количество|какъв\\p{L}*|how much|what)\\s(?:\\p{L}+\\s){0,3}?(?:вода|воден|работ\\p{L}*\\s(?:разтвор|течност)\\p{L}*|water|spray\\svolume)`,
    'iu',
);
const ASKS_HOW_OFTEN = new RegExp(`${B}(?:колко\\s(?:пъти|третир|пръск|прилож)|брой\\p{L}*|how\\s(?:many\\stimes|often)|how\\smany\\s(?:treat|spray|appl)|maximum\\snumber)`, 'iu');

/** `question` as `normalise` leaves it. */
export function askedAmount(question: string): Asked {
    const pers = persIn(question);
    const one = (list: Per[]) => (new Set(list.map((p) => `${p.basis}:${p.size}`)).size === 1 ? list[0] : null);
    const linked = pers.filter((p) => p.linked);
    const perArea = linked.filter(isArea);
    const size = VESSEL.test(question) ? VESSEL_SIZE.exec(question) : null;
    // «За гръбна пръскачка 15 л» is fifteen litres of mix.
    const inVessel: Per | null = VESSEL.test(question)
        ? { basis: size ? 'water' : 'tank', size: size ? readNumber(size[1]) : 1, counted: size !== null, start: 0, end: 0, linked: true }
        : null;
    const per = perArea.length > 0 ? one(perArea) : inVessel ?? one(linked);
    return {
        per,
        farm: one(pers.filter((p) => isArea(p) && (p.counted || p.size !== 1))),
        strength: per?.basis === 'water' || ASKS_STRENGTH.test(question) || TREATS.test(question) || classifyAdvisoryIntent(question) === 'dosage',
        percentOf: asksForPercentOf(question),
        water: ASKS_WATER.test(question),
        treatments: ASKS_HOW_OFTEN.test(question) && (PROTECTS.test(question) || (USED.test(question) && !FED_OR_WATERED.test(question))),
    };
}

/** The area a sentence says an amount is per, for the sentences after it. */
export const linkedPer = (sentence: string): Per | null =>
    (HAS_AREA.test(sentence) ? persIn(sentence).filter((p) => p.linked && isArea(p)).at(-1) ?? null : null);
const HAS_AREA = new RegExp(`(?:${AREA}|${SQUARE_METRE})${E}`, 'iu');

/** Crop protection. Fertiliser is split over the season as well, and no label limits that. */
const PROTECTS = new RegExp(`${B}(?:${SPRAYING}|${SPRAY_PRODUCT}|приложени\\p{L}*|applications?)${E}`, 'iu');
/** «Колко пъти мога да използвам Сигнум?», "how many times can I apply it". Of a fertiliser or water it is ordinary. */
const USED = new RegExp(`${B}(?:(?:из)?полз\\p{L}*|употреб\\p{L}*|прил(?:ага|ож)\\p{L}*|used?|appl(?:y|ied))${E}`, 'iu');
const FED_OR_WATERED = new RegExp(
    `${B}(?:(?:на)?тор(?:я|им|ене\\p{L}*|а|ът|ове\\p{L}*)?${E}|подхран|карбамид|селитр|азот|компост|оборск|полив|напоя|вода|fertili|urea|nitrogen|manure|compost|irrigat|water)`,
    'iu',
);
/** Something is applied, or an amount of it is named. */
const TREATS = new RegExp(
    `${B}(?:(?:на|о|из)?пръс[кн]|третир|прил(?:ага|ож)|използв|препарат|доз(?:а|ата|и|ите|ировк\\p{L}*)${E}|норм(?:а|ата|и|ите)${E}`
        + `|(?:пести|херби|фунги|инсекти)цид|spray|treat|appl(?:y|ied|ying|ication)|dos(?:e|es|age)${E}|rate|(?:pesti|herbi|fungi|insecti)cide)`,
    'iu',
);
/** «Общо са нужни 600 мл», «за цялата площ»: for all the farmer has, not per one decare. */
const TOTAL = '(?:общо(?!\\s+взето)|цялат[ао]\\s+(?:площ|нива|поле)|целия\\s+блок|in\\s+total|total|altogether|whole\\s+(?:area|field|farm))';
const TOTAL_BEFORE = new RegExp(`${B}${TOTAL}${E}[^.;]*$`, 'iu');
const TOTAL_AFTER = new RegExp(`^\\s*(?:за\\s+|for\\s+the\\s+)?${TOTAL}${E}`, 'iu');

/** «Внесете 2000 г» in a sentence about an area: grams, though it reads as a year. */
const APPLIED_BEFORE = new RegExp(`${B}(?:внес|внас|слож|слаг|използва|нужни са|необходими са)\\p{L}*\\s+$`, 'iu');

/** Said of an amount, it is per one decare and never a total: «Дозата е 3 л». */
const DOSE_NAMED = new RegExp(`${B}(?:доз|норм|dose|rate)`, 'iu');

const WATER_NOUN = '(?:вода\\p{L}*|работ\\p{L}*\\s(?:разтвор|течност)\\p{L}*|разтвор(?:а|ът|и|ите)?|обем(?:а|ът)?|water|spray\\s(?:mix\\p{L}*|volume|liquid|solution)|solution|volume)';
/** «15–30 л вода на декар», "300 l water/ha", «20 л/дка работен разтвор». */
const WATER_NEXT = new RegExp(`^\\.?(?:\\s?\\/\\s?(?:${AREA}))?(?:\\s(?:на|per|of|a|чиста|${AREA})(?=\\s)){0,3}\\s?\\(?${WATER_NOUN}${E}`, 'iu');
const LAST_WATER = new RegExp(`${B}${WATER_NOUN}${E}`, 'giu');
/** What may stand between «работен разтвор» and its amount. Any other word («добавете») means the amount is of something else. */
const ONLY_JOINS = new RegExp(`^(?:от|до|на|за|е|са|и|или|в|около|минимум|максимум|is|are|of|to|or|and|per|in|with|about|min|max|${VOLUME_OR_MASS}|${AREA})$`, 'iu');
const joinsOnly = (text: string) => text.split(/[\s:,()/–—-]+/).every((w) => w === '' || ONLY_JOINS.test(w));
const OF_A_THING = /^\.?\s(?:препарат|продукт|product|(?=\p{Lu})\p{L}{2})/u;

function isWater(m: Match, sentence: string, from: number, previous: boolean): boolean {
    if (WATER_NEXT.test(m.rest)) return true;
    if (OF_A_THING.test(m.rest)) return false;
    const gap = sentence.slice(from, m.start);
    const noun = [...gap.matchAll(LAST_WATER)].at(-1);
    if (noun) return joinsOnly(gap.slice(noun.index + noun[0].length));
    // «2-4 л/дка (авиационно), 20-40 л/дка (наземно)»: the second is what the first was.
    return previous && !/[.;]/.test(gap) && joinsOnly(gap.replace(/\([^()]*\)/g, ' '));
}

/** What the text around a sentence of an ANSWER says. A passage has neither. */
export interface DoseContext {
    asked: Asked;
    /** What the answer named last that an amount may be per, else what was asked. */
    before: Per | null;
}

/** The doses a sentence states. `context` is given for an answer only. */
export function doseFigures(sentence: string, context?: DoseContext): Figure[] {
    const out = [...raises(sentence)];
    if (!hasNumber(sentence) && !RATE.test(sentence) && !SAID_WITHOUT_A_NUMBER.test(sentence)) return out;
    out.push(...amounts(sentence, context));
    // A rate whose number this could not read is a dose all the same.
    if (RATE.test(sentence)) {
        out.push(...unreadFigures(sentence, DOSE_UNITS));
        if (out.length === 0 && hasNumber(sentence)) out.push({ kind: 'volume', amount: null, basis: null, rate: null, raw: sentence.trim().toLowerCase() });
    }
    out.push(...strengths(sentence, context), ...treatments(sentence, context));
    out.push(...ratios(sentence).filter((r) => !context || DILUTED.test(sentence) || (r.mixed && MIXED.test(sentence))));
    return out;
}

function amounts(sentence: string, context?: DoseContext): Figure[] {
    const written = matches(sentence, AMOUNTS.figures);
    if (written.length === 0) return [];
    const before = context?.before ?? null;
    const farm = context?.asked.farm;
    const pers = persIn(sentence);
    const found: Array<{ m: Match; kind: Kind; size: number; end: number; direct: Per | null }> = [];
    for (const m of written) {
        if (isRain(m.raw, m.rest, sentence)) continue;
        const unit = AMOUNTS.of(m.unit);
        const end = m.start + m.raw.length;
        const direct = directPer(m.rest, end);
        const overArea = (direct && isArea(direct)) || pers.some((p) => p.linked && isArea(p) && (p.end <= m.start || p.start >= end));
        if (LOOSE_UNITS.includes(unit) && !overArea) continue;
        if (YEARS.test(m.raw) && !(direct && isArea(direct)) && !(overArea && APPLIED_BEFORE.test(sentence.slice(0, m.start)))) continue;
        found.push({ m, kind: unit[1], size: unit[2], end, direct });
    }
    if (found.length === 0) return [];

    // «300 мл/дка, а за 10 дка 3 л»: the first area belongs to the first amount.
    const taken = found.flatMap((f) => (f.direct ? [f.direct] : []));
    const overlaps = (p: Per, start: number, end: number) => p.start < end && p.end > start;
    const free = pers.filter((p) => !taken.some((t) => overlaps(p, t.start, t.end)));
    const chosen = found.map(({ m, end, direct }, i): { per: Per | null; own: boolean } => {
        // «На декар са нужни 300 мл в 30 л вода» is per decare, dissolved in water.
        const over = direct?.dissolved
            ? pers.filter((p) => p.linked && isArea(p) && (free.includes(p) || (p.start >= direct.end && p.start - direct.end < 8)))
            : [];
        if (direct) return { per: choose(over, m.start) ?? direct, own: true };
        const others = (list: Per[]) => list.filter((p) => !overlaps(p, m.start, end));
        const pick = (list: Per[]) => choose(others(list).filter(isArea), m.start) ?? choose(others(list), m.start);
        const own = pick(free);
        if (own) return { per: own, own: true };
        // From the amount before it: «60 мл на декар, общо 600 мл».
        const from = found[i - 1]?.end ?? 0;
        const isTotal = context && (TOTAL_BEFORE.test(sentence.slice(from, m.start)) || TOTAL_AFTER.test(m.rest));
        if (isTotal) return { per: farm ?? { basis: 'decare', size: null, counted: true, start: from, end, linked: true }, own: true };
        return { per: pick(pers) ?? before, own: false };
    });

    let wasWater = false;
    return found.flatMap(({ m, kind, size, end, direct }, i) => {
        const { own } = chosen[i];
        let { per } = chosen[i];
        // The water or seed another amount is per is not an amount of its own.
        if (!direct && chosen.some(({ per: p }, j) => j !== i && p && p !== before && !isArea(p) && overlaps(p, m.start, end))) return [];
        const from = found[i - 1]?.end ?? 0;
        const water = kind === 'volume' && size >= 1000 && isWater(m, sentence, from, wasWater);
        wasWater = water;
        // «Налейте 10 л вода» to a question about a sprayer is not ten litres per sprayer.
        if (water && per === before && per && !isArea(per)) per = null;
        const said = per && per !== before && per !== farm ? sentence.slice(Math.min(per.start, m.start), Math.max(per.end, end)) : m.raw;
        // «60 мл/дка, значи 600 мл» for the farmer's ten decares.
        const forFarm = !own && farm?.size && !DOSE_NAMED.test(sentence.slice(from, m.start)) ? farm : null;
        const range = m.amounts.length > 1 ? {} : undefined;
        return m.amounts.map((n): Figure => {
            const amount = n === null ? null : n * size;
            return {
                kind,
                amount,
                basis: per && per.basis,
                rate: amount === null || !per?.size ? null : amount / per.size,
                counted: per?.counted,
                water: water || (context?.asked.water && kind === 'volume' && size >= 1000) || undefined,
                range,
                total: forFarm && amount !== null ? { basis: forFarm.basis, rate: amount / forFarm.size! } : undefined,
                raw: said.toLowerCase(),
            };
        });
    });
}

/** What the per cents of farming are of, when they are not a strength. */
const NOT_A_STRENGTH = '(?:влаж|влаг|кълн|покрит|покривн|сянк|засенч|наклон|облачн|нападн|нападе|зараз|повред|загуб|листа|листн|растени|посев|площ|декар|добив|реколт|зърн|клас'
    + '|белтъ|протеин|глутен|маслен|нишест|захар|сухо|хумус|органич|цъфт|цъфн|узр|съдърж|ефикас|ефектив|вероятн|отстъпк'
    + '|humid|moist|germin|cover|slope|shade|cloud|infest|infect|damage|loss|lea[fv]|plants|crop|area|yield|protein|gluten|oil|starch|sugar|humus|organic|flower|bloom|ripe|grain'
    + '|effic|effect|contain|content|chance|probab|discount)\\p{L}*';
/** «Влажност над 60%»: the word is before it. Not «листата с 3%», which is what they are sprayed with. */
const ELSE_BEFORE = new RegExp(`${B}${NOT_A_STRENGTH}(?:\\s(?!(?:с|със|в|във|при|with|in|at|using)${E})\\p{L}+){0,2}\\s?[:–-]?\\s?(?:(?:над|под|до|от|около|поне|е|са|is|was|are|of|at|above|below|over|under|about)\\s)*$`, 'iu');
/** «60% влажност», «14% по-нисък добив», and what a product is made of: «50 % ВП», «46 % P2O5». */
const ELSE_AFTER = new RegExp(
    `^\\s?(?:(?!(?:при|за|на|върху|срещу|по|и|или|с|в|on|for|in|at|against|to|and|or|with)\\s)[\\p{L}-]+\\s)?${NOT_A_STRENGTH}|^\\s?(?:${FORMULATION}|N|P2O5|K2O|MgO|азот\\p{L}*|nitrogen)${E}`,
    'iu',
);
/** «20% от препарата», "30% of the leaves": a share. «2% от разтвора» is one too. */
const A_SHARE = /^\s?(?:от|of)\s/iu;
const PERCENT_CUE = /%|процент|cent|на\s+сто/iu;
const NEXT_WORDS = /^(?:\s\p{L}+){0,2}/u;
const PERCENT = figurePattern(PER_CENT);
const IN_WORD = new RegExp(`${B}${PERCENT_IN_WORD}`, 'giu');
const PREFIXES: Readonly<Record<string, number>> = { полу: 0.5, едно: 1, дву: 2, три: 3, четири: 4, пет: 5, шест: 6, седем: 7, осем: 8, десет: 10 };
/** A solution, a dilution or a product named beside the figure makes it a strength in any answer. */
const OF_A_SOLUTION = new RegExp(
    `${B}(?:разтвор|концентрац|бордо|смес(?:та|и|ите)?${E}|раундъп|глифозат|карбамид|амониев|селитр|тор(?:ове|а|ът)?${E}|сяр|син\\sкамък|меден|оцет|сапун`
        + `|solution|concentrat|bordeaux|mix(?:ture)?s?${E}|glyphosate|roundup|urea|sulphur|sulfur|copper|vinegar|soap)`,
    'iu',
);
/**
 * What a question asks the per cent of: «при какъв праг на нападение», "what percent
 * weed cover". Never when it asks for a dose or a strength as well.
 */
const ASKS_PERCENT_OF = new RegExp(
    `${B}(?:колко\\s(?:процент\\p{L}*|%)|как(?:ъв|ва|во|ви)|what|which)\\s`
        + `(?:(?!(?:за|при|върху|срещу|с|със|в|във|for|on|in|with|against)${E})[\\p{L}%]+\\s){0,3}?`
        + `(?:(?!oil${E}(?!\\scontent))${NOT_A_STRENGTH}|(?:праг|семен|азот|фосфор|калий|threshold|seed|nitrogen|potas))`,
    'iu',
);
const ASKS_DOSE = new RegExp(`${B}(?:доз|норм|разтвор|концентрац|dose|rate${E}|solution|concentrat|strength)`, 'iu');
function asksForPercentOf(question: string): boolean {
    const asked = ASKS_PERCENT_OF.exec(question);
    return asked !== null && !OF_A_SOLUTION.test(asked[0]) && !ASKS_DOSE.test(question);
}
const SAID_WITHOUT_A_NUMBER = new RegExp(`${PERCENT_IN_WORD}|${B}(?:еднократн|двукратн|трикратн|веднъж|once|twice)`, 'iu');

/**
 * Every per cent that nothing beside it explains otherwise. In an answer it counts
 * when the question, or the sentence, is about a dose, a treatment or a solution.
 *
 * «Над 50 %.» to «При каква влажност да пръскам?» says only the number: the question
 * says what it is of. It is checked against every per cent of the passage, moisture
 * and cover included, which otherwise support nothing.
 */
function strengths(sentence: string, context?: DoseContext): Figure[] {
    if (!PERCENT_CUE.test(sentence)) return [];
    if (context && !context.asked.strength && !TREATS.test(sentence) && !OF_A_SOLUTION.test(sentence)) return [];
    const figure = (amount: number | null, raw: string, range?: object, ofSomething = false): Figure =>
        ({ kind: 'percent', amount, basis: null, rate: null, range, ofSomething, raw: raw.toLowerCase() });
    return [
        ...matches(sentence, PERCENT).flatMap((m) => {
            const after = ELSE_AFTER.exec(m.rest);
            const named = OF_A_SOLUTION.test(NEXT_WORDS.exec(m.rest)![0]);
            const ofElse = (after && !OF_A_SOLUTION.test(after[0]))
                || (!named && (ELSE_BEFORE.test(justBefore(sentence, m.start)) || (context !== undefined && A_SHARE.test(m.rest))));
            if (ofElse && context) return [];
            const range = m.amounts.length > 1 ? {} : undefined;
            return m.amounts.map((amount) => figure(amount, m.raw, range, context ? context.asked.percentOf && !named : ofElse));
        }),
        ...[...sentence.matchAll(IN_WORD)].map((m) => figure(PREFIXES[m[1].toLowerCase()], m[0])),
    ];
}

/** «До 3 третирания», "Max. number of applications: 1", «двукратно». */
const TREATMENT_NOUN = '(?:път(?:и)?|третиран\\p{L}*|пръскан\\p{L}*|приложени\\p{L}*|внасян\\p{L}*|times|applications?|treatments?|sprays?)';
const TREATMENT_CUE = /път|третир|пръск|прилож|внас|кратн|веднъж|once|twice|times|appl|treat|spray/iu;
const TREATMENTS = figurePattern(TREATMENT_NOUN);
const TREATMENTS_HEADED = new RegExp(
    `${B}(?:брой|number\\sof|макс\\p{L}*\\.?|max\\p{L}*\\.?)\\s(?:[\\p{L}.]+\\s){0,2}?${TREATMENT_NOUN}(?:\\s\\p{L}+){0,3}?(?:\\s?[:–-]\\s?|\\s)(?:(?:до|макс\\p{L}*\\.?|max\\p{L}*\\.?|up\\sto)\\s)?(\\d{1,2})(?![\\d.,]*\\d|\\s?(?:дни|дена|days|%|[-–/]|(?:${VOLUME_OR_MASS}|${AREA})${E}))`,
    'giu',
);
const TREATMENTS_IN_A_WORD = new RegExp(`${B}(еднократн|двукратн|трикратн|веднъж|once|twice)\\p{L}*`, 'giu');
const FOLD: Readonly<Record<string, number>> = { еднократн: 1, веднъж: 1, once: 1, двукратн: 2, twice: 2, трикратн: 3 };
/** A limit, or a whole season: how many are allowed, not how often to look. */
const AT_MOST = /(?<!\p{L})(?:до|макс\p{L}*\.?|най-много|не повече от|up to|max\p{L}*\.?|no more than|at most|not more than)\s(?:от\s|of\s)?$/iu;
const PER_SEASON = /^\s(?:(?:за|на|през|per|a|in|each)\s)(?:\p{L}+\s)?(?:сезон|година|вегетац|реколта|култура|season|year|crop)/iu;
const PER_WEEK = /^\s(?:(?:на|per|a|each)\s)?(?:седмиц|седмичн|ден|дневн|day|week|daily)/iu;

function treatments(sentence: string, context?: DoseContext): Figure[] {
    if (!TREATMENT_CUE.test(sentence)) return [];
    if (context && !context.asked.treatments && !PROTECTS.test(sentence)) return [];
    const figure = (amount: number | null, raw: string): Figure => ({ kind: 'treatments', amount, basis: null, rate: null, raw: raw.toLowerCase() });
    const asClaimed = (start: number, rest: string) =>
        !context || (!PER_WEEK.test(rest) && (context.asked.treatments || AT_MOST.test(justBefore(sentence, start)) || PER_SEASON.test(rest)));
    return [
        ...matches(sentence, TREATMENTS).filter((m) => asClaimed(m.start, m.rest)).flatMap((m) => m.amounts.map((n) => figure(n, m.raw))),
        ...[...sentence.matchAll(TREATMENTS_HEADED)].map((m) => figure(Number(m[1]), m[0])),
        ...[...sentence.matchAll(TREATMENTS_IN_A_WORD)]
            .filter((m) => asClaimed(m.index, sentence.slice(m.index + m[0].length)))
            .map((m) => figure(FOLD[m[1].toLowerCase()], m[0])),
    ];
}

/** «Удвоете дозата», «увеличете дозата с 50%», "double the rate". Not «не увеличавайте дозата». */
const RAISE = new RegExp(
    `${B}(?:(?:удво|утро|увелич|повиш|завиш|double|triple|increase|raise)\\p{L}*\\s(?:\\p{L}+\\s){0,2}?(?:доз|норм|концентрац|dose|rate|concentrat)\\p{L}*|двойн\\p{L}*\\s(?:доз|норм)\\p{L}*)`,
    'giu',
);
const NEGATED = /(?<!\p{L})(?:не|недейте|без|никога|not|never|don't)(?:\s\p{L}+){0,3}\s$/iu;

function raises(sentence: string): Figure[] {
    return [...sentence.matchAll(RAISE)]
        .filter((m) => !NEGATED.test(justBefore(sentence, m.index)))
        .map((m) => ({ kind: 'raise', amount: 1, basis: null, rate: null, raw: m[0].toLowerCase() }));
}

/** «1:100», «1 към 100», in a sentence about diluting. A fertiliser's «15:15:15» is not one. */
const DILUTED = new RegExp(`${B}(?:разре[дж]|разтв|съотношен|концентрац|dilut|solution|ratio|concentrat)`, 'iu');
/** "A 1:100 mix": the word alone is too common to look for more than a written ratio beside it. */
const MIXED = new RegExp(`${B}(?:смес|mix)`, 'iu');
const ONE = '(?:1|едно|един|една|one)';
/** «100», «сто», "a hundred". */
const OTHER_SIDE = `(\\d+|(?:a\\s)?${WORD}(?:[\\s-](?:(?:и|and)\\s)?${WORD}){0,2})`;
const NOT_A_SIDE = `(?![\\p{L}\\p{N}]|[:/]\\d|\\s?-?(?:${UNITS.map(([u]) => u).join('|')}|${TIME_UNIT}|times|applications|пъти|третирания)${E})`;
const RATIO = new RegExp(`(?<![\\p{L}\\p{N}:/.,])${ONE}(?:\\s?([:/])\\s?|\\s?(?:към|to)\\s)${OTHER_SIDE}${NOT_A_SIDE}`, 'giu');
/** «1 част препарат и 100 части вода», "1 part to 100 parts". Not a potting soil. */
const PARTS = new RegExp(`${B}${ONE}\\s(?:част|part)[,:]?\\s(?:\\p{L}+[,:]?\\s){0,5}?${OTHER_SIDE}\\s(?:части|parts)${E}`, 'giu');
const RATIO_CUE = /[:/]|\s(?:към|to|части|parts)\s/iu;
const SOIL = new RegExp(`${B}(?:торф|пясък|пръст|почв|компост|перлит|peat|sand|soil|compost|perlite)`, 'iu');
const LARGE: Readonly<Record<string, number>> = { hundred: 100, thousand: 1000, хиляда: 1000 };

function ratios(text: string): Array<Figure & { mixed?: boolean }> {
    if (!RATIO_CUE.test(text)) return [];
    const figure = (m: RegExpMatchArray, side: string, mixed: boolean) => {
        const word = side.toLowerCase().replace(/^a\s/, '');
        const amount = /^\d+$/.test(word) ? Number(word) : LARGE[word] ?? readWords(word);
        return { kind: 'ratio' as const, amount, basis: null, rate: null, raw: m[0].toLowerCase(), mixed };
    };
    return [
        ...[...text.matchAll(RATIO)].map((m) => figure(m, m[2], m[1] !== undefined)),
        ...(SOIL.test(text) ? [] : [...text.matchAll(PARTS)].map((m) => figure(m, m[1], true))),
    ];
}

