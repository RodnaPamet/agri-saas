/**
 * What a use in the БАБХ register is against (#4092): the products authorised for
 * a crop against a weed, a disease or a pest. The register writes it as prose in
 * the crop's own cell, with words run together, split in the middle and spelled
 * with Latin letters, so it is read without its spaces. A use whose words name no
 * target we know is NOT CLEAR, and is never left out in silence.
 *
 * Names only. No dose and no period is read here, and no product is recommended.
 */
import { cropsOfUse, registerCrop } from './register-crops';

const LATIN = 'aceopxyktmhb';
const CYRILLIC = 'асеорхуктмнв';

/** «eдногодишни» with a Latin «e» is the Cyrillic word. */
function oneAlphabet(text: string): string {
    return text.toLowerCase().replace(/(?<=[а-я])[aceopxyktmhb]|[aceopxyktmhb](?=[а-я])/gu, (c) => CYRILLIC[LATIN.indexOf(c)]!);
}

/** «Широко-листни», «широколист ни» and «житни ишироколистни» all read alike. */
function squeezed(text: string): string {
    return oneAlphabet(text).replace(/[^а-яa-z]+/gu, '')
        // One pest, written in two ways.
        .replace(/стъбл[ео]н?пробивач/gu, 'стъблопробивач');
}

const BROADLEAF = /щир|пипериче|лобод|поветиц|паламид|синап|диваряп|диварепиц|абутилон|бутрак|казашк|тучениц|звездиц|подрумче|лайк[аи]|полскимак|разваличе|великденче|теменуг|кучегрозде|татул|млечок|амбрози|галинзог|овчарскаторбичк|поповопрасе|врабчов|мъртвакоприва|метличин|ралиц|глухарч|живовляк|лепка/u;
const GRASSES = /дараджан|кокошопрос|кръвнопрос|кощряв|балур|пирей|троскот|дивовес|лисичаопаш|ветрушк|(?<!на)метлица(?!та|н)|райграс/u; // «Метлицата» is the maize's own.
const DISEASES = /болест|мана(?!н)|ръжд(?!ив)|брашнест|гниен|петна|петнос|пригор|фузари|хелминт|септори|главня|антракноз|алтернари|ботрит|склеротин|струпяс|оидиум|монили|фитофтор|пероноспор|преспор|кладоспори|увяхван|ризоктони|пепелниц|бактери[йо]|сечене|патоген/u;
const PESTS = /неприятел|вредител|насеком|нощенк|въшк|черве[йи]|пробивач|трипс|бълх|дървениц|акар|хоботни|белокрилк|мол(?:ец|ци)|мух[аи]|бръмб[аъ]р|пеперуд|цикад|скакал|миниращ|щитонос|охлюв|нематод|гъсениц|листозавивачк|листояд|огнев|цветояд/u;
/** Neither a weed, a disease nor a pest, and said. */
const OTHER = /регулатор|подобряваненарастеж|полягане|десикац/u;

export interface Targets {
    broadleaf: boolean;
    grasses: boolean;
    /** Weeds, and no word of which kind: all of them. */
    allWeeds: boolean;
    disease: boolean;
    pest: boolean;
    /** Growth, lodging, drying: named, and none of the above. */
    other: boolean;
}

/** What the words of a use are against. */
export function targetsOf(text: string): Targets {
    const words = squeezed(text);
    const weeds = words.includes('плевел');
    const broadleaf = (words.includes('широколис') && (weeds || words.includes('dicot'))) || BROADLEAF.test(words);
    // «Житни и широколистни плевели», «житни (в т.ч. балур) плевели»: the grasses, not «житни култури».
    const grasses = GRASSES.test(words) || /житни(?:и?широколис|[а-я]{0,30}плевел)/u.test(words.replace(/житникултури/gu, ''));
    return { broadleaf, grasses, allWeeds: weeds && !broadleaf && !grasses, disease: DISEASES.test(words), pest: PESTS.test(words), other: OTHER.test(words) };
}

const nothing = (t: Targets) => !t.broadleaf && !t.grasses && !t.allWeeds && !t.disease && !t.pest && !t.other;

/** What was asked about: a whole kind, or words to be found. */
type Asked =
    | { kind: 'BROADLEAF_WEEDS' | 'GRASS_WEEDS' | 'WEEDS' | 'DISEASES' | 'PESTS' }
    | { kind: 'NAMED'; stems: string[]; group: 'broadleaf' | 'grasses' | null };

const SMALL_WORDS = new Set(['срещу', 'против', 'при', 'във', 'със', 'към', 'за', 'на', 'от', 'по', 'и', 'в', 'с', 'или', 'препарати', 'препарат', 'продукти']);

/** Null: no word to look for. */
export function askedOf(against: string): Asked | null {
    const words = squeezed(against);
    if (/широколис|двусемедел/u.test(words)) return { kind: /житни|едносемедел/u.test(words) ? 'WEEDS' : 'BROADLEAF_WEEDS' };
    if (/житни[а-я]*плевел|едносемедел/u.test(words)) return { kind: 'GRASS_WEEDS' };
    if (/^(?:всички|едногодишни|многогодишни|и)*(?:плевел[а-я]*|бурен[а-я]*|хербицид[а-я]*)$/u.test(words)) return { kind: 'WEEDS' };
    if (/^(?:всички|гъбни)*(?:болест[а-я]*|гъби[а-я]*|фунгицид[а-я]*)$/u.test(words)) return { kind: 'DISEASES' };
    if (/^(?:всички)*(?:неприятел[а-я]*|вредител[а-я]*|насеком[а-я]*|инсектицид[а-я]*)$/u.test(words)) return { kind: 'PESTS' };
    const stems = oneAlphabet(against).replace(/стъблен\s+пробивач/gu, 'стъблопробивач').split(/[^а-яa-z]+/u).filter((word) => word.length > 2 && !SMALL_WORDS.has(word))
        // «Въшките» and «въшка» share their beginning.
        .map((word) => word.slice(0, word.length > 7 ? -3 : word.length > 5 ? -2 : word.length > 4 ? -1 : undefined));
    if (stems.length === 0) return null;
    return { kind: 'NAMED', stems, group: BROADLEAF.test(words) ? 'broadleaf' : GRASSES.test(words) ? 'grasses' : null };
}

/** A short stem only where a word begins: «мана» is in «намаляване» as well. */
function names(text: string, stems: readonly string[]): boolean {
    // «Мана» alone is not «брашнеста мана», another disease.
    const own = stems.includes('мана') && !stems.some((stem) => stem.startsWith('брашн')) ? oneAlphabet(text).replace(/брашнеста\s*мана/gu, ' ') : text;
    const spaced = oneAlphabet(own);
    const joined = squeezed(own);
    return stems.every((stem) => (stem.length < 6 ? new RegExp(`(?<![а-яa-z])${stem}`, 'u').test(spaced) : joined.includes(stem)));
}

export interface RegisterUse {
    crop: string;
    /** From the register's own filter; null when the import has none. */
    crops: readonly string[] | null;
    productName: string;
}

export interface ProductsAgainst {
    /** Against only what was asked, among the weeds. For anything else, all that were found. */
    only: string[];
    /** Broadleaf and grass weeds together, when one of the two was asked for. */
    withOtherWeeds: string[];
    /** «Плевели» with no kind named: all of them. */
    allWeeds: string[];
    /** A weed was named, and these are for its whole kind and do not name it. */
    forItsKind: string[];
    /** The register authorises them for this crop, and its words name no target. */
    notClear: string[];
    /** Against it, for a group of crops that may take this one in: «всички култури», stubble, before sowing. */
    forGroupsOfCrops: string[];
    /** Of all those above, authorised for sweet maize alone. */
    sweetMaizeOnly: string[];
}

const FOR_GROUPS = /всички\s+(?:видове\s+)?(?:земеделски\s+|полски\s+)?култури|стърнищ|угар[иа]?(?![а-я])|преди\s+(?:сеитба|засаждане|разсаждане)|полски\s+култури|окопни/iu;
const MAIZE = 'царевица';
const SWEET = /сладк[аи]\s*царевиц[аи]/giu;

/** One authorisation under several names stays one: «А/ Б/В» is «А / Б / В». */
const tidy = (name: string) => name.split('/').map((part) => part.replace(/\s+/g, ' ').trim()).filter(Boolean).join(' / ');

/** Null when the crop is none of the register's, or nothing was asked about. */
export function productsAgainst(uses: readonly RegisterUse[], { crop, against }: { crop: string; against: string }): ProductsAgainst | null {
    const wanted = registerCrop(crop);
    const asked = askedOf(against);
    if (wanted === null || asked === null) return null;
    const sweetAsked = wanted === MAIZE && /сладк/iu.test(crop);

    type Where = keyof Omit<ProductsAgainst, 'sweetMaizeOnly'>;
    const RANK: readonly Where[] = ['only', 'withOtherWeeds', 'allWeeds', 'forItsKind', 'notClear', 'forGroupsOfCrops'];
    const found = new Map<string, { at: Set<Where>; sweetOnly: boolean }>();
    const put = (use: RegisterUse, where: Where, sweetOnly: boolean) => {
        const name = tidy(use.productName);
        const own = found.get(name) ?? { at: new Set<Where>(), sweetOnly: true };
        own.at.add(where);
        own.sweetOnly &&= sweetOnly;
        found.set(name, own);
    };
    const whereOf = (text: string): Where | null => {
        const t = targetsOf(text);
        switch (asked.kind) {
            case 'BROADLEAF_WEEDS': return t.broadleaf ? (t.grasses ? 'withOtherWeeds' : 'only') : t.allWeeds ? 'allWeeds' : null;
            case 'GRASS_WEEDS': return t.grasses ? (t.broadleaf ? 'withOtherWeeds' : 'only') : t.allWeeds ? 'allWeeds' : null;
            case 'WEEDS': return t.broadleaf || t.grasses || t.allWeeds ? 'only' : null;
            case 'DISEASES': return t.disease ? 'only' : null;
            case 'PESTS': return t.pest ? 'only' : null;
            case 'NAMED':
                if (names(text, asked.stems)) return 'only';
                return asked.group !== null && (t[asked.group] || t.allWeeds) ? 'forItsKind' : null;
        }
    };
    for (const use of uses) {
        const { named } = cropsOfUse(use.crop, use.crops);
        if (!named.includes(wanted)) {
            if (FOR_GROUPS.test(use.crop) && whereOf(use.crop) !== null) put(use, 'forGroupsOfCrops', false);
            continue;
        }
        const sweet = wanted === MAIZE && SWEET.test(use.crop);
        SWEET.lastIndex = 0;
        if (sweetAsked && !sweet) continue;
        const sweetOnly = sweet && !/царевиц[аи]/iu.test(use.crop.replace(SWEET, ' '));
        const where = whereOf(use.crop) ?? (nothing(targetsOf(use.crop)) ? 'notClear' : null);
        if (where !== null) put(use, where, sweetOnly);
    }
    const sorted = [...found].sort(([a], [b]) => a.localeCompare(b, 'bg'));
    const of = (where: Where) => sorted.filter(([, own]) => RANK.find((r) => own.at.has(r)) === where).map(([name]) => name);
    return {
        // A product with a use for each of the two kinds is not for one alone.
        only: of('only').filter((name) => !found.get(name)!.at.has('withOtherWeeds')),
        withOtherWeeds: sorted.filter(([, own]) => own.at.has('withOtherWeeds')).map(([name]) => name),
        allWeeds: of('allWeeds'),
        forItsKind: of('forItsKind'),
        notClear: of('notClear'),
        forGroupsOfCrops: of('forGroupsOfCrops'),
        sweetMaizeOnly: sweetAsked ? [] : sorted.filter(([, own]) => own.sweetOnly && [...own.at].some((w) => w !== 'notClear' && w !== 'forGroupsOfCrops')).map(([name]) => name),
    };
}
