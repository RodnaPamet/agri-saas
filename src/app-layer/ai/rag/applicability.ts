/**
 * What a question is ABOUT, so a passage about something else cannot ground
 * its answer (roadmap A4.1: crop, region and growth stage are filters, not
 * preferences).
 *
 * The vector branch always finds something, and a passage on wheat rust sits
 * very near a question on maize rust. So when a question NAMES a crop, a
 * passage tagged only for other crops is left out before ranking; the same for
 * a growth stage outside the passage's range, and for a passage tagged only
 * for other oblasts. A passage with no tag applies to everything.
 *
 * Pure: no database, no Prisma. `retrieve()` reads the tags its passages
 * really carry and asks the functions here which of them apply, so a tag and a
 * question are read by ONE recogniser and nothing depends on whether the
 * database folds Cyrillic case.
 *
 * It narrows only on what the question says plainly. A question naming no crop
 * searches every passage, as before.
 */
import { BULGARIA_REGIONS } from '@/lib/geo/bulgaria-regions';

/**
 * Each crop by the word forms people use, Bulgarian by its stem ("пшеницата",
 * "пшенични"), English, and Bulgarian typed in Latin letters. The leading
 * boundary is added below. Short stems are spelled out in full, because "ръж"
 * (rye) begins "ръжда" (rust) and "corn" begins "corner".
 */
const CROPS: Readonly<Record<string, string>> = {
    wheat: 'пшени[цч]|жито(?:то)?(?!\\p{L})|(?:j|zh)ito(?!\\p{L})|wheat|durum|psheni[ct]',
    barley: 'ечеми[кчц]|barley|echemi[ck]',
    maize: 'цареви[цч]|кукуруз|kukuruz|maize|corn(?!\\p{L})|(?:c|ts)arevi[ct]',
    sunflower: 'слънчоглед|sunflower|sl[au]nchogled',
    rapeseed: 'рапи[цч]|рапс|rapeseed|oilseed rape|canola',
    oats: 'овес|oats?(?!\\p{L})',
    rye: 'ръж(?:та|и|ите|ен\\p{L}*)?(?!\\p{L})|rye(?!\\p{L})',
    triticale: 'тритикале|triticale',
    soybean: 'со(?:я|ята|ев\\p{L}*)(?!\\p{L})|soy(?:a|beans?)?(?!\\p{L})',
    peas: 'грах|peas?(?!\\p{L})',
    lentils: 'леща(?:та)?(?!\\p{L})|lentils?',
    chickpeas: 'нахут|chickpeas?',
    alfalfa: 'люцерн|alfalfa|lucerne',
    potatoes: 'картоф|potato',
    tomatoes: 'домат|tomato',
    vines: 'грозд|лоз(?:а|ата|и|ите|я|ята|е|ето|ов\\p{L}*)(?!\\p{L})|grape|vineyard|vines?(?!\\p{L})',
    cotton: 'памук|cotton',
    rice: 'ориз|rice(?!\\p{L})',
    tobacco: 'тютюн|tobacco',
};

const start = (alternatives: string) => new RegExp(`(?<![\\p{L}\\p{N}])(?:${alternatives})`, 'u');
const CROP_PATTERNS = Object.entries(CROPS).map(([crop, forms]) => [crop, start(forms)] as const);

/**
 * Weeds and pests named after a crop they are not only found on: a question
 * about wild oats is not about oats, and the cotton bollworm («памукова
 * нощенка») lives on maize, sunflower and tomatoes. Species names only, so
 * "wheat aphids" still asks about wheat.
 */
const NAMED_AFTER_A_CROP = new RegExp(
    [
        'див\\p{L}*\\s+(?:овес|ръж)\\p{L}*',
        'wild\\s+(?:oats?|rye)',
        '(?:памуков|овесен)\\p{L}*\\s+(?:листн\\p{L}*\\s+)?(?:нощенк|въшк)\\p{L}*',
        'cotton\\s+(?:boll\\s?worm|aphid)s?',
        '(?:bird\\s+cherry[\\s-]+)?oat\\s+aphids?',
        '(?:царевич(?:ен|н)|оризов)\\p{L}*\\s+(?:хоботни[кц]|гъгриц)\\p{L}*',
        '(?:maize|corn|rice)\\s+weevils?',
        'тютюнев\\p{L}*\\s+(?:трипс|белокрилк)\\p{L}*',
        'tobacco\\s+(?:thrips|whitefl(?:y|ies))',
    ].join('|'),
    'gu',
);

/** What makes "winter", "field" or "feed" a tag for crops, not a word beside one ("зимна пшеница"). */
const CROPS_NOUN = '(?=\\s*$|\\s+(?:култур|посев|сеитб|crop|cereal))';

/**
 * «Житата» are the cereals, not wheat alone. Beside another crop («житата след
 * слънчоглед») the word ADDS them; alone it narrows nothing, as before.
 */
const CEREALS_IN_A_QUESTION = start('жита(?:та)?(?!\\p{L})');
const CEREALS = ['wheat', 'barley', 'maize', 'oats', 'rye', 'triticale', 'rice'] as const;

/** Words a farm may tag an article with that mean several crops. */
const TAG_GROUPS: ReadonlyArray<readonly [RegExp, readonly string[] | 'all']> = [
    [start('всички|all crops|all(?!\\p{L})'), 'all'],
    [start('житн|жита(?:та)?(?!\\p{L})|зърнен|cereal|grain'), CEREALS],
    [start('маслодайн(?!\\p{L}*\\s+роз)|oilseeds?(?! rape)|oil crop'), ['sunflower', 'rapeseed', 'soybean']],
    [start('бобов|legume|pulse'), ['soybean', 'peas', 'lentils', 'chickpeas', 'alfalfa']],
    [
        start(`есенниц|(?:есен(?:н|ен)|зим(?:н|ен))\\p{L}*${CROPS_NOUN}|(?:winter|autumn)(?:[\\s-]sown)?${CROPS_NOUN}`),
        ['wheat', 'barley', 'rye', 'triticale', 'oats', 'rapeseed'],
    ],
    [
        start(`пролетниц|пролет(?:н|ен)\\p{L}*${CROPS_NOUN}|spring(?:[\\s-]sown)?${CROPS_NOUN}`),
        ['maize', 'sunflower', 'soybean', 'barley', 'oats', 'peas', 'lentils', 'chickpeas', 'potatoes', 'cotton', 'rice'],
    ],
    [start('окопн|row crop'), ['maize', 'sunflower', 'soybean', 'potatoes', 'cotton', 'tobacco']],
    [
        start(`полск\\p{L}*${CROPS_NOUN}|field${CROPS_NOUN}|arable`),
        Object.keys(CROPS).filter((crop) => crop !== 'vines' && crop !== 'tomatoes'),
    ],
    [
        start(`фураж(?:и(?!\\p{L})|н\\p{L}*${CROPS_NOUN})|fodder|forage|feed${CROPS_NOUN}`),
        ['maize', 'barley', 'oats', 'rye', 'triticale', 'alfalfa', 'peas', 'soybean'],
    ],
    [start('техническ|industrial'), ['sunflower', 'rapeseed', 'cotton', 'tobacco']],
    [start('зеленчук|зеленчуц|vegetable'), ['tomatoes', 'potatoes', 'peas']],
    [start('трайни насажд|perennial'), ['vines', 'alfalfa']],
];

/**
 * Crops a tag may plainly name that the vocabulary above does not hold. Read in
 * tags only: a question about apples still searches every passage.
 */
const OTHER_CROPS = start(
    'овощ|ябълк|круш|слив|череш|вишн|кайси|прасков|орех|лешни|бадем|ягод|малин|арони|роз[аи]|лавандул|кориандър|' +
        'пипер|чушк|краставиц|зеле(?!н)|лук(?!\\p{L})|чесън|морков|дин[яи]|пъпеш|тикв|патладжан|' +
        'цвекло|фасул|боб(?!\\p{L})|фий|просо|сорго|лен(?!\\p{L})|коноп|' +
        'fruit|orchard|apple|pear(?!l)|plum|cherr|apricot|peach|walnut|hazelnut|almond|strawberr|raspberr|rose|lavender|' +
        'coriander|pepper|cucumber|cabbage|onion|garlic|carrot|melon|watermelon|pumpkin|aubergine|eggplant|' +
        'beet|bean|vetch|millet|sorghum|flax|hemp',
);

const fold = (text: string) => text.normalize('NFC').toLowerCase();

/** The crops a text names; empty when it names none. Several names, several crops. */
export function cropsNamedIn(text: string): string[] {
    const read = fold(text).replace(NAMED_AFTER_A_CROP, ' ');
    const named = CROP_PATTERNS.filter(([, pattern]) => pattern.test(read)).map(([crop]) => crop);
    if (named.length === 0 || !CEREALS_IN_A_QUESTION.test(read)) return named;
    return [...new Set([...named, ...CEREALS])];
}

/**
 * What a tag says about the crops asked: it covers one (`asked`), it plainly
 * names other crops (`other`), or it names no crop we know (`unknown`: a
 * variety, a topic, a local name). A passage applies when a tag of it is
 * `asked`, or when EVERY tag is `unknown`: that is no crop tag at all, and
 * hiding a farm's own article for its wording would be silent. Beside a known
 * crop an unknown tag adds nothing, so "Пшеница, Енола" stays about wheat.
 */
export function readCropTag(tag: string, asked: readonly string[], question: string): 'asked' | 'other' | 'unknown' {
    const named = cropsNamedIn(tag);
    if (named.some((crop) => asked.includes(crop))) return 'asked';
    const read = fold(tag).trim();
    if (read.length > 2 && fold(question).includes(read)) return 'asked';
    const groups = TAG_GROUPS.filter(([pattern]) => pattern.test(read));
    if (groups.some(([, crops]) => crops === 'all' || crops.some((crop) => asked.includes(crop)))) return 'asked';
    return named.length > 0 || groups.length > 0 || OTHER_CROPS.test(read) ? 'other' : 'unknown';
}

// ─── Region ───

/** The two Sofia oblasts share the name people write, so both count as named. */
const OBLASTS = BULGARIA_REGIONS.map((r) => {
    const names = [r.nameBg.replace(/\s*\(.*\)/, ''), r.nameEn.replace(/ City$/, '')].map(fold);
    return [r.code, new RegExp(`(?<![\\p{L}\\p{N}])(?:${names.join('|')})(?!\\p{L})`, 'u')] as const;
});

/** ISO codes of the oblasts a text names. */
export function oblastsNamedIn(text: string): string[] {
    const read = fold(text);
    return OBLASTS.filter(([code, name]) => name.test(read) || read.trim() === code.toLowerCase()).map(([code]) => code);
}

/**
 * Whether a passage tagged for region `tag` may answer about the oblasts
 * asked. Regions are free text ("Добруджа", "Северна България"), so only a tag
 * that plainly names ANOTHER oblast keeps the passage out.
 */
export function regionTagApplies(tag: string, asked: readonly string[]): boolean {
    const named = oblastsNamedIn(tag);
    return named.length === 0 || named.some((code) => asked.includes(code));
}

// ─── Growth stage ───

export interface StageRange {
    min: number;
    max: number;
}

/** What a number after "фаза" counts when it is not a stage: leaves, height, days, a dose. */
const COUNTED =
    '-?(?:ти|ри|ви|ми|ия|ият|st|nd|rd|th)(?!\\p{L})|(?:същинск\\p{L}*\\s+|true\\s+)?(?:лист|leaf|leaves)|%|°|растен|plants|' +
    '(?:см|cm|мм|mm|м|m|л|l|мл|ml|кг|kg|г|g|дка|ха|ha|бр|ден|дена|дни|days?|часа?|hours?|weeks?|градуса?)(?!\\p{L})|' +
    'сантим|седмиц|процент';

/**
 * A stage counts only when it is said as a BBCH number: after "BBCH", or a two
 * digit number after "фаза" / "stage". "Фаза 3-ти лист" is the third leaf, not
 * BBCH 3, and "фаза 10-12 лист" is ten to twelve leaves. A second number that
 * was not read as the end of the range refuses the match, or the pattern would
 * step back and take "10" out of "10-12 лист".
 */
const STAGE = new RegExp(
    '(?<!\\p{L})(?:(bbch|ббч)|фаз[аи]\\p{L}*|фенофаз[аи]\\p{L}*|стади[йияе]\\p{L}*|(?:growth )?stages?)' +
        '(?:\\s+(?:по|на|bbch|ббч|от|from|код|code|between|между))*[\\s:-]*(\\d{1,2})(?!\\d)' +
        '(?:\\s*(?:-|–|—|до|to|и|and|или|or)\\s*(\\d{1,2})(?!\\d))?' +
        '(?!\\s*(?:-|–|—|до|to|и|and|или|or)\\s*\\d)' +
        `(?!\\s*(?:${COUNTED}))`,
    'gu',
);

/** The rest of a list, read from where the last number ended: «BBCH 31, 39 и 59», «31/39», «31-32, 39-49». */
const NEXT_STAGE = new RegExp(
    `\\s*(?:,|/|(?:и|или|and|or)(?!\\p{L}))\\s*(\\d{2})(?!\\d)(?:\\s*(?:-|–|—|до|to)\\s*(\\d{2})(?!\\d))?(?!\\s*(?:-|–|—|до|to)\\s*\\d)(?!\\s*(?:${COUNTED}))`,
    'uy',
);

/** The BBCH stages a question asks about, as inclusive ranges. */
export function stagesNamedIn(text: string): StageRange[] {
    const ranges: StageRange[] = [];
    const read = fold(text);
    for (const match of read.matchAll(STAGE)) {
        const [whole, , first, second] = match;
        if (!/bbch|ббч/.test(whole) && first.length < 2) continue;
        const add = (from: string, to: string | undefined) => {
            const ends = [Number(from), Number(to ?? from)];
            ranges.push({ min: Math.min(...ends), max: Math.max(...ends) });
        };
        add(first, second);
        // Reading only the first of a list would hide the passages on the others.
        NEXT_STAGE.lastIndex = match.index + whole.length;
        for (let next = NEXT_STAGE.exec(read); next; next = NEXT_STAGE.exec(read)) add(next[1], next[2]);
    }
    return ranges;
}
