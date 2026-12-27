/**
 * Which crops a use in the БАБХ register is for (#4037). The register writes them
 * as prose, with the pest and the growth stage in the same cell, so this answers
 * one of three things: named, not named, or NOT CLEAR. Only a clear "not named"
 * is ever said to a farmer.
 */
const START = '(?<![а-яa-z])';

/** The stem of each crop in Bulgarian, as the register and a farm write it. */
const CROPS: Readonly<Record<string, RegExp>> = Object.fromEntries(
    Object.entries({
        пшеница: 'пшениц|wheat', ечемик: 'ечемик|ечимик|barley', рапица: 'рапиц|canola|rapeseed', царевица: 'царевиц|maize',
        слънчоглед: 'слънчоглед|sunflower', грах: `${START}грах|${START}peas?(?![a-z])`, соя: `${START}соя|soy`,
        овес: `${START}овес|${START}oats?(?![a-z])`,
        // «Ръж», never «ръжда», the rust it is sprayed against.
        ръж: `${START}ръж(?!д)|${START}rye(?![a-z])`,
        леща: `${START}лещ[аи]|lentil`, тритикале: 'тритикале|triticale', нахут: 'нахут|chickpea', фасул: 'фасул', картофи: 'картоф|potato',
        домати: 'домат|tomato', пипер: `${START}пипер`, патладжан: 'патладжан|патлажан', краставици: 'краставиц', тикви: `${START}тикв`,
        дини: `${START}дин[яи]`, пъпеши: 'пъпеш', лук: `${START}лук(?![а-я])`, чесън: `${START}чесън`, моркови: 'морков', зеле: `${START}зеле(?!н)`,
        марули: 'марул', лозя: `${START}лоз[яаеи]|vineyard`, ябълки: '(?<!райска )(?<!земна )ябълк|apple', круши: 'круш', сливи: `${START}слив`, череши: 'череш', вишни: 'вишн',
        праскови: 'прасков|нектарин', кайсии: 'кайси', ягоди: `${START}ягод`, малини: 'малин', орехи: `${START}орех`, лешници: 'лешни',
        лавандула: 'лавандул|lavender', роза: 'маслодайна роза', люцерна: 'люцерн|alfalfa', тютюн: 'тютюн', цвекло: 'цвекло', памук: 'памук',
        ориз: `${START}ориз`, сорго: 'сорго', ливади: `ливад|пасищ|${START}grass`,
    }).map(([crop, stem]) => [crop, new RegExp(stem, 'iu')]),
);

/** Words that take in crops they do not name. */
const GROUP = /житни култури|зърнено|всички|бобови|маслодайни|овощн|плодови|зеленчу|полски култури|окопни|технически|фуражн|селскостоп|земеделск|стърнищ|угар|преди (?:сеитба|засаждане|поникване)|хранилищ|складов|семена|култури/iu;

/** Volunteer plants of a crop are the weed there, not the crop. */
const VOLUNTEERS = /самосев[а-я]*(?:\s+от)?\s*(?:\([^)]*\)|[^\n;,.]*)/giu;

/** The crop of a field, as this register's words know it. Null: not one of them. */
export function registerCrop(cropType: string | null | undefined): string | null {
    if (!cropType) return null;
    return Object.keys(CROPS).find((crop) => CROPS[crop]!.test(cropType)) ?? null;
}

/**
 * БАБХ's export cuts a cell to its box, at 150 characters and more and in the middle
 * of a word, so a long one that does not end like a sentence may hide a crop. The
 * register's own filter, which reads the whole text, showed 15 such uses in 2,000.
 */
function mayBeCut(text: string): boolean {
    return text.length >= 150 && !/[.;)»”"]\s*$/u.test(text);
}

export interface CropsOfUse {
    readonly named: readonly string[];
    /** A group word, or no crop at all: this use may be for others too. */
    readonly unclear: boolean;
}

/** Names inside other words, which a search for letters finds as well: «ръж» in «ръжда», «лук» in «лукови». */
const INSIDE_OTHERS: ReadonlySet<string> = new Set(['ръж', 'лук', 'леща', 'роза', 'дини', 'зеле', 'орехи', 'сливи', 'ориз', 'соя', 'грах', 'овес']);
export function readsApart(crop: string): boolean {
    return !INSIDE_OTHERS.has(crop);
}

/** `known`: the crops the register's own filter finds the use under, which reads past a cut. */
export function cropsOfUse(text: string, known: readonly string[] | null = null): CropsOfUse {
    const own = text.replace(VOLUNTEERS, ' ');
    const read = Object.keys(CROPS).filter((crop) => CROPS[crop]!.test(own));
    const named = [...new Set([...read, ...(known ?? [])])];
    return { named, unclear: named.length === 0 || GROUP.test(own) || (known === null && mayBeCut(text)) };
}
