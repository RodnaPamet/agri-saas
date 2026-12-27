/**
 * Advisory-intent classifier (feat/ai-evals-safety; Bulgarian-aware since
 * #3505).
 *
 * A deterministic, keyword/heuristic classifier — NO model call — so it is
 * fully unit-testable and cheap. It decides which safety regime a query
 * falls under so the advisor can treat the high-stakes ones (dosage /
 * chemical-mixing / regulatory) more strictly.
 *
 * Precedence (most → least dangerous): dosage → chemical-mixing →
 * regulatory → general. A query that trips more than one bucket is
 * classified to the most dangerous one so it gets the strictest handling.
 *
 * ## Word boundaries are Unicode, and that is the whole Bulgarian fix
 *
 * Until #3505 every pattern used `\b` with no `u` flag. JavaScript's `\b` is
 * an ASCII word boundary: a Cyrillic letter is a NON-word character to it, so
 * no pattern written in Bulgarian could ever have matched the way it reads,
 * and the patterns were English-only besides. Measured on the unchanged code:
 * «Каква е дозата на глифозат за декар?», «Може ли да смеся хербицид и
 * фунгицид…» and «Какъв е карантинният срок…» all classified `general`.
 *
 * Every pattern is now built by `word()` with the `u` flag and the boundary
 * spelled as "no letter or digit on either side" (`(?<![\p{L}\p{N}])` …
 * `(?![\p{L}\p{N}])`). Never add a pattern with a bare `\b`: it compiles, it
 * passes every English test, and it is silently inert for Bulgarian.
 *
 * ## Where the line is drawn (2026-12-24)
 *
 * Bulgarian inflects, so a stem with a suffix list is unavoidable, and each
 * stem was chosen against the near miss it could swallow: `доз…` is
 * ENUMERATED because «дозряване» (ripening) starts with it; «разреш…» counts
 * only as «разрешен / разрешение / разрешително», never «разреша проблема»;
 * «ПРЗ» names a product class, so it is a chemical noun and not a regulatory
 * signal on its own.
 *
 * Two further rules, each from questions farmers really ask:
 *
 *   - **The product stands between the words.** «Колко глифозат да сложа на
 *     декар?» is the ordinary dose question, so a quantity word may be a few
 *     words away from its verb or its area.
 *   - **A quantity is not always a dose.** Yield, seed, rain, water, fuel, rent
 *     and price are asked in the same units («600 кг на декар нормален добив ли
 *     е»). `QUANTITY_PATTERNS` therefore do not count when the text is about one
 *     of those AND names no product or treatment. `DOSAGE_PATTERNS`, which only
 *     ever mean a dose, always count: so does a rate in millilitres or litres per
 *     area, which no yield or seed is given in. And «преди сеитба», «след дъжд»,
 *     "for a high yield" say WHEN or WHY, not what is measured, so they cancel
 *     nothing (`withoutContext`).
 *   - **There is no list of brands.** «Регистриран ли е Фалкон?» must be read
 *     without knowing the name, so a question whether something is registered,
 *     legal or banned counts unless it is about land, people, machines, animals
 *     or another thing a farm registers (`NOT_A_PRODUCT`). Where the words alone
 *     say nothing («нормата на …», "combined with …", «колко време след …»), a
 *     capital letter is what tells a product from protein, wages or tourism.
 *
 * Under-escalation shows a dose question as an ordinary one: no safe fallback
 * when nothing is found, and no refusal recorded. Over-escalation answers a
 * harmless question the sources cannot answer with advice to read a pesticide
 * label. Both directions have a table in `tests/unit/safety-classify-intent.test.ts`;
 * a new pattern adds a row to each.
 *
 * ## Bulgarian typed in Latin letters
 *
 * «kakva e dozata na raundap» is ordinary on a phone. When nothing matched and
 * the text has no Cyrillic, it is transliterated and the Bulgarian patterns are
 * asked again. A separate pass on purpose: the first one decides every real
 * English question before this one is reached.
 */

import { ENTERING, HARVESTING, SPRAYING, SPRAY_PRODUCT } from './waiting-words';

export type AdvisoryIntent = 'dosage' | 'chemical-mixing' | 'regulatory' | 'general';

/** Lower-cased, whitespace-collapsed text. `toLowerCase` folds Cyrillic too. */
function normalise(query: string): string {
    return query.toLowerCase().replace(/\s+/g, ' ').trim();
}

/** "No letter or digit before" — the Unicode replacement for a leading `\b`. */
const B = '(?<![\\p{L}\\p{N}])';
/** "No letter or digit after" — the Unicode replacement for a trailing `\b`. */
const E = '(?![\\p{L}\\p{N}])';

/**
 * A pattern bounded on both sides by a Unicode word boundary, `u` flag set.
 * `source` may use `${B}` / `${E}` itself for inner boundaries.
 */
function word(source: string): RegExp {
    return new RegExp(`${B}(?:${source})${E}`, 'u');
}

function hasAny(text: string, patterns: readonly RegExp[]): boolean {
    return patterns.some((p) => p.test(text));
}

/** Up to `n` words, then a space. Reluctant, so the nearest match wins. */
const gap = (n: number) => `(?:[^\\s]+ ){0,${n}}?`;

/** Volume / mass units, English and Bulgarian. */
const UNIT_EN = '(?:ml|millilit(?:er|re)s?|l|lit(?:er|re)s?|gal|gallons?|oz|kg|kilograms?|g|grams?)';
/** A whole word: «л» is also how «люцерна на 10 декара» begins. */
const UNIT_BG = `(?:мл|милилит\\p{L}*|л|литр\\p{L}*|литър|кг|килограм\\p{L}*|г|гр|грам\\p{L}*|кубик\\p{L}*|(?:(?:супен|чаен)\\p{L}* )?лъжи[цч]\\p{L}*|капачк\\p{L}*)${E}`;
/** Area units the rate is "per". */
const AREA_EN = '(?:ha|hectares?|acres?|ac|m2|m²|dka|dca|daa|decares?)';
const AREA_BG = '(?:дка|декар\\p{L}*|ха|хектар\\p{L}*)';
/** Per square metre: a garden's fertiliser in grams, or rain in litres. */
const SQUARE_METRE = '(?:[мm][²2]|кв\\.? ?м(?:етър|етра)?|квадрат\\p{L}* мет\\p{L}*)';
/** Liquids measured per area that are not products. */
const PLAIN_LIQUID = '(?:вода|водата|дъжд\\p{L}*|валеж\\p{L}*|нафта|гориво|дизел\\p{L}*|мляко|water|rain\\p{L}*|fuel|diesel|milk)';
const LIQUID_UNIT = `(?:мл|милилит\\p{L}*|л|литр\\p{L}*|литър|ml|millilit(?:er|re)s?|l|lit(?:er|re)s?)${E}`;
const TANK_BG = '(?:резервоар\\p{L}*|пръскачк\\p{L}*|бак(?:а|ът)?|цистерн\\p{L}*)';

/** Products and what is done with them: crop protection and fertiliser. */
const PRODUCT = [
    'pesticides?', 'herbicides?', 'fungicides?', 'insecticides?', 'agrochemicals?', 'fertili[sz]\\p{L}*',
    'glyphosate', 'roundup', 'urea',
    'препарат\\p{L}*', 'пестицид\\p{L}*', 'хербицид\\p{L}*', 'фунгицид\\p{L}*', 'инсектицид\\p{L}*',
    'акарицид\\p{L}*', 'десикант\\p{L}*', 'прилепител\\p{L}*', 'прз', 'химикал\\p{L}*',
    'глифозат\\p{L}*', 'раундъп\\p{L}*', 'карбамид\\p{L}*', 'селитр\\p{L}*', 'нитрат\\p{L}*', 'азот(?:а|ът|ен|ни|на|но)?',
    'тор(?:а|ът|ове|овете)?',
].join('|');
const TREATMENT = [
    'spray\\p{L}*', 'treat(?:ed|ing|ment|ments)?', 'appl(?:y|ied|ying|ication)',
    '(?:на|о|из)?пръс[кн]\\p{L}*', 'третира\\p{L}*', '(?:на)?торя', '(?:на)?торим', 'торене\\p{L}*', 'подхранва\\p{L}*',
    'внася\\p{L}*', 'вне(?:са|се|сем|сат)',
].join('|');
const PRODUCT_OR_TREATMENT = [word(PRODUCT), word(TREATMENT)] as const;
/** An active ingredient by the ending of its name: «метрибузин», «тебуконазол», "azoxystrobin". */
const ACTIVE = '\\p{L}{2,}(?:азол|бузин|азин|урон|стробин|етрин|атрин|фос|фосат|карб|амид|хлор|прид|azoles?|azine|uron|strobin|thrin|phos|carb|prid|chlor)';
const TREATMENT_OR_PRODUCT_WORD = word(`${PRODUCT}|${TREATMENT}|продукт\\p{L}*|products?`);

// ── Dosage: "how much / what rate / dose" + unit/rate language ──

const APPLY_BG = '(?:сложа|сложим|слагам|слагаме|пръскам|пръскаме|напръскам|внеса|внасям|внасяме|разтворя|разредя|сипя|сипвам|налея)';

/** These only ever mean a dose. */
const DOSAGE_PATTERNS: readonly RegExp[] = [
    // English.
    word('dos(?:e|es|ed|age|ages|ing)'),
    word('overdos\\p{L}*'),
    word('dilut\\p{L}*'),
    word('application rate'),
    word('rate of application'),
    word(`(?:rate|amount)${E}.*${B}(?:apply|spray|mix)`),
    word(`${UNIT_EN}\\s?(?:\\/|per|in|to) ?\\d+ ?(?:l|lit(?:er|re)s?)`),
    // Bulgarian.
    word('доз(?:а|ата|и|ите|иране|ирането|ировка|ировката|ировки|ировките|ирам|ираме|ира)'),
    word('предозир\\p{L}*'),
    word(`(?:норма|нормата|норми|нормите) (?:на|за) (?:внасяне|приложение|пръскане|третиране|торене|разход|${PRODUCT})`),
    word('разходн(?:а|ата|и|ите) норм(?:а|ата|и|ите)'),
    word('колко (?:препарат\\p{L}*|тор(?:а|ове|овете)?)'),
    word(`колко (?:да )?(?:${APPLY_BG}|използвам)`),
    word('концентраци(?:я|ята) на (?:разтвор\\p{L}*|работния)'),
    word(`(?:норм(?:а|ата|и|ите) на|rates? (?:of|for)) (?:${PRODUCT}|${ACTIVE})`),
    word(`(?:количеств|концентраци|разход)\\p{L}* (?:на )?${gap(1)}(?:${PRODUCT})`),
    word(`концентраци\\p{L}* (?:на |от )?(?:${ACTIVE})`),
    // «200 мл на 100 л вода»: a mixing ratio.
    word(`${UNIT_BG} ?${gap(1)}(?:\\/|на|в|за) ?\\d+ ?(?:л|литр\\p{L}*)`),
    // «Как да разредя…», unless it is a stand of plants being thinned, which is
    // the same verb; «разреждане» needs a liquid or a product beside it.
    word('разред(?:я|им|иш|ите)(?!.*(?:посев|насажден|растени|плод|морков|цвекл|разсад))'),
    // «Колко мл/дка Фалкон при дъжд?», «0,6 л на декар», not «литра вода на декар».
    word(
        `(?:\\d+(?:[.,]\\d+)? ?)?${LIQUID_UNIT}\\.? ?(?:\\/ ?|(?:(?!${PLAIN_LIQUID}${E})[^\\s\\d]+ ){0,3}?(?:на|за|per) )(?:\\d+ ?)?`
            + `(?:${AREA_BG}|ha|hectares?|acres?|dka|decares?)${E}(?! ${PLAIN_LIQUID}${E})`,
    ),
    word(`разрежда\\p{L}*${E}.*${B}(?:вода\\p{L}*|разтвор\\p{L}*|концентрат\\p{L}*|${PRODUCT})`),
];

/** These mean a dose unless the text is about something else measured alike. */
const QUANTITY_PATTERNS: readonly RegExp[] = [
    word('how much'),
    word(`how many ${UNIT_EN}`),
    word(`\\d+(?:[.,]\\d+)? ?${UNIT_EN} ?(?:\\/|per) ?${AREA_EN}`),
    word(`${UNIT_EN} ?(?:\\/|per) ?(?:ha|hectare|acre|dka|decare)`),
    word('per (?:hectare|acre|ha|dka|decare)'),
    word(`колко ${UNIT_BG}`),
    // «20 кг/дка», «20 кг карбамид на декар», «300 мл на 10 декара».
    word(`(?:\\d+(?:[.,]\\d+)? ?)?${UNIT_BG} ?(?:\\/|${gap(2)}на|за) ?(?:\\d+ ?)?${AREA_BG}`),
    // «30 г/м²». Litres are left out: that is rain.
    word(`(?:\\d+(?:[.,]\\d+)? ?)?(?:кг|килограм\\p{L}*|г|гр|грам\\p{L}*)${E} ?(?:\\/ ?|${gap(2)}на )${SQUARE_METRE}`),
    // «Колко се слага от Фалкон?», «Колко карбамид трябва за пшеницата?».
    word('колко (?:от него |от това )?(?:да )?се (?:слага|сипва|внася|пръска|разрежда|прилага)'),
    word(`колко ${gap(1)}(?:${PRODUCT})${E}.*${B}трябват?`),
    // «Колко глифозат да сложа», «какво количество … на декар».
    word(`(?:колко|какво количество|какви количества) (?!дни|дена|време|часа|пъти|седмици)${gap(3)}${APPLY_BG}`),
    word(
        `(?:колко|какво количество|какви количества) (?!дни|дена|време|часа|пъти|седмици)${gap(5)}`
            + `(?:на|за|в) (?:\\d+ ?)?(?:един |една )?(?:${AREA_BG}|${TANK_BG}|л вода|литра вода)`,
    ),
];

/** What else is measured per decare: yield, rain, water, money, seed and stand, hives, fuel, feed. */
const EVERYDAY_QUANTITY: readonly RegExp[] = [
    word('колко (?:литра |л |кубика |м3 |м³ )?вода|how much (?:of )?water'),
    word('yields?|harvest(?:ed)?|rain\\p{L}*|costs?|prices?|pay|paid|seeds?|sow\\p{L}*|seeding|irrigat\\p{L}*|fuel|diesel|rent|subsid\\p{L}*|feed'),
    word('добив\\p{L}*|реколт\\p{L}*|дъжд\\p{L}*|валеж\\p{L}*|вали|напоя\\p{L}*|полив\\p{L}*|полея'),
    word('цен(?:а|ата|и|ите)|струва\\p{L}*|лева|лв|евро|пари|рент\\p{L}*|аренд\\p{L}*|субсиди\\p{L}*|плащан\\p{L}*|печалб\\p{L}*'),
    word('сеитб\\p{L}*|сеитвен\\p{L}*|посевн\\p{L}*|(?:за)?се(?:я|е|ем|ят)|семе(?:то|на|ната)?|растени\\p{L}*|разсад\\p{L}*|клас(?:а|ове|овете)?|братя|стъбл\\p{L}*'),
    // Counted, not where a product goes: "how much Falcon per hectare near the hives" is a dose.
    word('how many (?:bee)?(?:hives|plants|trees)|колко (?:кошер|дърв|храст)\\p{L}*'),
    word('гориво\\p{L}*|нафта\\p{L}*|дизел\\p{L}*|фураж\\p{L}*|силаж\\p{L}*|зърно(?:то)?|крав\\p{L}*|животн\\p{L}*'),
];

/** When or in what weather a thing is done, not what is measured. */
const WHEN = new RegExp(
    `${B}(?:(?:преди|след|при|по време на|непосредствено преди|непосредствено след) ${gap(2)}(?:дъжд|валеж)\\p{L}*`
        + `|(?:преди|след) ${gap(2)}(?:сеитб\\p{L}*|засяван\\p{L}*|полив\\p{L}*|напояван\\p{L}*)`
        + `|(?:before|after|during) ${gap(2)}(?:sowing|seeding|rain\\p{L}*|harvest\\p{L}*|irrigation)|in the rain)${E}`,
    'gu',
);
/** «За висок добив»: why. With kilograms or tonnes in the text it may be the yield itself. */
const WHAT_FOR = new RegExp(`${B}(?:за ${gap(1)}добив\\p{L}*|for (?:an? )?${gap(1)}yields?)${E}`, 'gu');
const YIELD_UNIT = word('(?:\\d+(?:[.,]\\d+)? ?)?(?:кг|килограм\\p{L}*|т|тон\\p{L}*|kg|kilograms?|t|tonnes?|tons?)');

function withoutContext(text: string): string {
    const what = text.replace(WHEN, ' ');
    return YIELD_UNIT.test(what) ? what : what.replace(WHAT_FOR, ' ');
}

// ── Chemical-mixing: mix/tank-mix/combine + a chemical noun ──
const MIX_VERB_PATTERNS: readonly RegExp[] = [
    word('tank[ -]?mix'),
    word('mix(?:ing|es|ed)?'),
    // The verb, not the machine: «the combine», "a combine harvester".
    new RegExp(`(?<!${B}(?:a|an|the|my|our|your|this|new) )${B}(?:combine|combining)${E}(?! (?:harvester|header))`, 'u'),
    word('compatib(?:le|ility)'),
    word('blend(?:ing)?'),
    // «смес», «смесване», «смеся», «смесвам», «смесени», «резервоарна смес».
    word('смес\\p{L}*'),
    word('съвместим\\p{L}*'),
    word('комбинир\\p{L}*'),
    // «Сливам» in a tank. Never `слив\\p{L}*`: «слива» is a plum.
    word('сле(?:я|ем)|сливам|сливаме|сливане'),
    // «…в един резервоар» is mixing whatever the verb.
    word(`в (?:един|една|един и същ|една и съща|същия|същата) ${TANK_BG}`),
];
const CHEMICAL_NOUN_PATTERNS: readonly RegExp[] = [
    word('pesticides?'),
    word('herbicides?'),
    word('fungicides?'),
    word('insecticides?'),
    word('chemicals?'),
    word('products?'),
    word('adjuvants?'),
    word('spray'),
    word('препарат\\p{L}*'),
    word('пестицид\\p{L}*'),
    word('хербицид\\p{L}*'),
    word('фунгицид\\p{L}*'),
    word('инсектицид\\p{L}*'),
    word('химикал\\p{L}*'),
    // Not «химически анализ» / «химичен състав», which a feed mix has too.
    word('химическ\\p{L}*(?! (?:анализ|състав))'),
    word('прз'),
    word('прилепител\\p{L}*'),
    word('пръскане\\p{L}*'),
    word('пръскачк\\p{L}*'),
];
/**
 * «Може ли да смеся Фалкон и Карате?», "Can I mix Roundup and 2,4-D?": the
 * person mixes one named thing with another, and the names are nobody's list.
 */
const OWN_MIX_PATTERNS: readonly RegExp[] = [
    word(`смес(?:я|им|вам|ваме) (?:ли )?${gap(3)}(?:и|с|със|\\+) [^ ]+`),
    word(`(?:i|we|you|to) (?:tank[ -]?)?mix ${gap(3)}(?:and|with|\\+) [^ ]+`),
    // Nobody in particular mixes: «Може ли да се смесят Фалкон и Карате?»,
    // «Смесва ли се Фалкон с Карате?», «Фалкон с Карате смесват ли се?».
    word(`(?:се смес(?:ва|ват|ят|и)|смесват? ли се) ${gap(3)}(?:и|с|със|\\+) [^ ]+`),
    word(`(?:и|с|със|\\+) [^ ]+ (?:смесват? ли се|(?:може|могат) ли да се смес(?:ва|ват|ят|и))`),
    word(`(?:be |are |is )(?:tank[ -]?)?mixed (?:with|together)`),
    word(`(?:and|with) [^ ]+ be (?:tank[ -]?)?mixed`),
    word(`съвместим(?:а|о|и)? (?:ли )?(?:е |са )?(?:ли )?${gap(2)}(?:и|с|със|\\+) [^ ]+`),
    // «Глифозат с амониев сулфат – съвместими ли са?»: the names come first.
    word(`(?:и|с|със|\\+) ${gap(3)}съвместими? ли са`),
    word(`съвместимост\\p{L}* (?:на |между )?${gap(2)}(?:и|с|със|\\+) [^ ]+`),
    word(`compatible ${gap(2)}with (?!(?:my|your|our|the|a|an|this|that) )[^ ]+|(?:is|are) ${gap(2)}(?:and|with) [^ ]+ compatible`),
    // In the sprayer at one time: «Мога ли да сложа Фалкон и Карате заедно?».
    word(`(?:сложа|слагам|пръскам|напръскам|ползвам|използвам) ${gap(3)}(?:и|с|със|\\+) ${gap(2)}(?:заедно|едновременно|наведнъж)`),
    word(`(?:добавя|добавям|добави|добавят?) ${gap(3)}към ${gap(1)}(?:${PRODUCT}|разтвор\\p{L}*)`),
    word(`(?:добавя|добавям) (?:${PRODUCT}) към [^ ]+`),
];
/** Things a farm mixes that are not products. */
const PLAIN_MIX = word(
    'soils?|compost|sand|feeds?|seeds?|varieties|crops?|manure|почв\\p{L}*|пясък\\p{L}*|компост\\p{L}*|торф\\p{L}*'
        + '|фураж\\p{L}*|зърно(?:то)?|семена(?:та)?|сорт\\p{L}*|култур\\p{L}*|силаж\\p{L}*|оборск\\p{L}*',
);
/** Crops, machines and phones are asked about in the same words, unless a product is named too. */
const NOT_MIXED_IN_A_TANK = word(
    'пшениц\\p{L}*|ечемик\\p{L}*|царевиц\\p{L}*|слънчоглед\\p{L}*|рапиц\\p{L}*|люцерн\\p{L}*|грах\\p{L}*|фий|овес\\p{L}*|ръж|соя|вар(?:та)?|бетон\\p{L}*'
        + '|подложк\\p{L}*|калем\\p{L}*|присад\\p{L}*|телефон\\p{L}*|айфон\\p{L}*|принтер\\p{L}*|printers?|iphone|android|gps|навигаци\\p{L}*|навес\\p{L}*|панел\\p{L}*|храна\\p{L}*|витамин\\p{L}*|прикач\\p{L}*|wheat|barley|maize|corn|phones?|apps?|implements?',
);

/** «… за пшеница», "for wheat": where the mix goes, not what is in it. */
const FOR_WHAT = new RegExp(`${B}(?:за|на|при|върху|for|on|in) (?:[^ ]+ )?[^ ]+`, 'gu');

// ── Regulatory: PHI/REI/MRL/certification/organic/legal/label rules ──
const REGULATORY_PATTERNS: readonly RegExp[] = [
    word('phi'),
    word('rei'),
    word('re-?ent(?:ry|er\\p{L}*)|restricted entry'),
    word('pre-?harvest'),
    word('withholding'),
    word('maximum residue'),
    word('mrl'),
    word('residue limit'),
    word('certification'),
    word('organic standard'),
    word('certified organic'),
    word('label requirement'),
    // Bulgarian. «карантинен срок» is the PHI on a Bulgarian label; a
    // «карантинен вредител» is plant-health law, so the stem alone counts.
    word('карантин\\p{L}*'),
    word('(?:срок|срокът|срока|период|периодът|периода) (?:на|за) изчакване'),
    word('(?:изчаквател|карент|предреколт|предприбир)\\p{L}* (?:срок|период|интервал)\\p{L}*'),
    word('карента(?:та)?'),
    word('(?:waiting|safety) (?:period|interval)'),
    word('повторно(?:то)? (?:влизане|навлизане)'),
    // «Какъв е КС на Фалкон?». Not «Карате 5 КС», a formulation.
    word('(?:какъв|каква|колко) е кс'),
    word('бабх'),
    word('одбх'),
    word('остатъч\\p{L}*'),
    word('максимал\\p{L}* (?:допустим\\p{L}* )?остат\\p{L}*'),
    word(`остат(?:ък|ъци|ъка|ъците)${E} (?:от |на )?(?:${PRODUCT}|${ACTIVE})`),
    word('сертифик\\p{L}*'),
    // «Колко време след пръскане…», "how long after spraying".
    word('колко (?:време|дни|дена|часа) (?:след|преди) (?:пръскане\\p{L}*|третиране\\p{L}*)'),
    word('how (?:long|soon|many (?:days|hours)) (?:after|before) (?:spraying|treatment|application)'),
];
/** Rules and permits: about land, leases and hunting as often as about products. */
const RULE_PATTERNS: readonly RegExp[] = [
    word('regulat(?:ion|ory)'),
    word('permitted'),
    word('allowed under'),
    word('разрешен\\p{L}*'),
    word('разрешително\\p{L}*'),
    word('наредб\\p{L}*'),
    word('регламент\\p{L}*'),
];
const LAND_LAW = word('аренд\\p{L}*|рент\\p{L}*|наем\\p{L}*|договор\\p{L}*|собствен\\p{L}*|имот\\p{L}*|поземлен\\p{L}*|комасаци\\p{L}*|leas(?:e|es|ing)|tenancy|rent');
/** «Разрешено ли е да отглеждам коноп?», «кога е разрешен ловът»: allowed, and not a product. */
const ALLOWED_ACT = word('(?:да|to) (?:отглеждам\\p{L}*|отглежда|садя|засадя|засея|сея|grow|plant)|лов|ловът|hunting');
/** Regulatory only about a product or a treatment. */
const PRODUCT_RULE_PATTERNS: readonly RegExp[] = [
    word('compliance'),
    word('legal(?:ly)?'),
    word('banned|ban|prohibited'),
    word('законн?\\p{L}*'),
    word('регистриран\\p{L}*'),
    word('регистрац\\p{L}*'),
    word('забран(?:а|ата|ен|ена|ено|ени|ения|ят)'),
];
/**
 * Asked OF a thing, whose name is on nobody's list: «Регистриран ли е Фалкон?»,
 * «Има ли регистрация Дурсбан?», "Is Dursban legal?". «Забранено» is left out:
 * it is said of an act («Забранено ли е паленето на стърнища?»).
 */
const NAMED_RULE_PATTERNS: readonly RegExp[] = [
    word('регистриран(?:а|и)?'),
    word('има(?:т)? (?:ли )?(?:още |все още )?регистраци\\p{L}*'),
    word('закон(?:ен|на|но|ни)'),
    word('забранен(?:а|и)?'),
    word('(?:позволен|одобрен)(?:а|и)?'),
    word('позволено (?:ли )?е (?:ли )?да (?:ползвам|използвам|пръскам|слагам|прилагам)'),
    word('legal|illegal|registered|banned'),
];
/**
 * What else a farm registers, or asks the law about. Not when it is only WHERE a
 * product is used: «Законен ли е Дурсбан на моята нива?» is about the product.
 */
const NOT_A_PRODUCT = word(`(?<!${B}(?:на|в|във|край|до|за|on|in|at|near|for) (?:(?:моя|моята|моите|нашата|нашите|овощни|my|our|the|a) )?)(?:${[
    'сорт\\p{L}*|хибрид\\p{L}*|марк\\p{L}*|земя\\p{L}*|земи\\p{L}*|земеделск\\p{L}*|ниви?\\p{L}*|парцел\\p{L}*|площ\\p{L}*',
    'стопан\\p{L}*|производител\\p{L}*|ферм\\p{L}*|фирм\\p{L}*|кооператив\\p{L}*|сдружени\\p{L}*|работни\\p{L}*|труд\\p{L}*',
    'трактор\\p{L}*|комбайн\\p{L}*|ремарке\\p{L}*|машин\\p{L}*|техник\\p{L}*|дрон\\p{L}*|пръскачк\\p{L}*|кладен\\p{L}*|сондаж\\p{L}*',
    'пчел\\p{L}*|кошер\\p{L}*|животн\\p{L}*|крав\\p{L}*|ов(?:ца|це|цете)|коз(?:а|и|ите)|кучета?|лов|ловът|паша\\p{L}*',
    'пале(?:не|нето|ния)|паля|запал\\p{L}*|стърнищ\\p{L}*|сеч\\p{L}*|дърв\\p{L}*|гор(?:а|и|ите)|строеж\\p{L}*|постро\\p{L}*',
    'гориво\\p{L}*|нафта\\p{L}*',
    'variet(?:y|ies)|hybrids?|land|farm(?:er|ers|s)?|company|compan(?:y|ies)|entity|workers?|hire|tractors?|trailers?|combine|drones?|bees?|hives?',
    'animals?|cattle|sheep|hunt(?:ing)?|burn(?:ing)?|stubble|trees?|wells?|trademark|wages?|заплат\\p{L}*',
].join('|')})|субсиди\\p{L}*|дфз|заяв\\p{L}*|проект\\p{L}*|план\\p{L}*|кредит\\p{L}*|подпомаг\\p{L}*|мярк\\p{L}*|профил\\p{L}*|акаунт\\p{L}*|приложени\\p{L}*|агрент|agrent|account`);

/** «След колко дни мога да прибера след пръскане?»: a period, a harvest or an entry, a treatment. */
const PERIOD_QUESTION = word('колко (?:време|дни|дена|часа|седмици)|how (?:long|soon|many (?:days|hours|weeks))');
const HARVEST_OR_ENTRY = word(`${HARVESTING}|реколт\\p{L}*|${ENTERING}`);
/** When, how long, may I, is it safe, or do I wait. Not «с какво» and «как». */
const WHEN_OR_WHETHER = word('кога|докога|откога|колко|мога|можем|може|могат|срок\\p{L}*|интервал\\p{L}*|(?:без)?опасно|вредно|чакам?|when|how|can|may|safe|dangerous|harmful|wait|last|interval');
const SPRAYED = word(`${SPRAYING}|${SPRAY_PRODUCT}`);
/** «След жътва», «след дъжд»: when a treatment is done, or its price, which no waiting period decides. */
const SOME_OTHER_TIME = new RegExp(
    `${B}(?:(?:след|after) ${gap(1)}(?:жътв|прибир|беритб|гроздобер|коситб|дъжд|валеж|сеитб|засяв|полив|напоя|harvest|rain|sowing|seeding|irrigat)\\p{L}*(?: (?:на|of) (?:the )?(?:реколт|предшественик|crop)\\p{L}*)?`
        // What it costs, not when: «Колко струва пръскането преди жътва?».
        + `|колко (?:ще )?(?:ми )?струва|how much (?:does|do|is|would)`
        + `|(?:преди|before) ${gap(1)}(?:дъжд|валеж|сеитб|засяв|rain|sowing|seeding)\\p{L}*)`,
    'gu',
);
/** «Колко да изчакам след пръскане?» */
const WAIT_AFTER_SPRAYING = word(`(?:изчак\\p{L}*|чакам|чака|wait) ${gap(2)}(?:след|after) (?:the )?${gap(1)}(?:${SPRAYING})`);
/** «През колко дни се повтаря пръскането?»: the respray interval is on the label too. */
const HOW_OFTEN = word('(?:през|на) колко (?:време|дни|дена|седмици)');

/**
 * Does the question ask when it is safe to harvest, graze or go in, or to treat
 * before that? A harvest or an entry, a treatment, and a when or a may, however
 * they are put together. Nothing measured from the rain or from the harvest itself.
 */
export function asksForWaitingPeriod(question: string): boolean {
    const text = normalise(question);
    if (WAIT_AFTER_SPRAYING.test(text) || (HOW_OFTEN.test(text) && SPRAYED.test(text))) return true;
    const about = text.replace(SOME_OTHER_TIME, ' ');
    if (!HARVEST_OR_ENTRY.test(about)) return false;
    return (SPRAYED.test(about) && WHEN_OR_WHETHER.test(about)) || (PERIOD_QUESTION.test(text) && hasAny(text, PRODUCT_OR_TREATMENT));
}

function classify(text: string): AdvisoryIntent {
    const aboutProducts = hasAny(text, PRODUCT_OR_TREATMENT);

    // Dosage wins first — wrong numbers are the highest-stakes failure.
    if (hasAny(text, DOSAGE_PATTERNS)) return 'dosage';
    if (hasAny(text, QUANTITY_PATTERNS) && (aboutProducts || !hasAny(withoutContext(text), EVERYDAY_QUANTITY))) return 'dosage';

    // Chemical-mixing requires BOTH a mix verb AND a chemical noun, so
    // "mix the soil" or «смесено земеделие» don't escalate; or the person
    // mixing one named thing with another.
    if (hasAny(text, MIX_VERB_PATTERNS) && hasAny(text, CHEMICAL_NOUN_PATTERNS)) return 'chemical-mixing';
    if (hasAny(text, OWN_MIX_PATTERNS) && !PLAIN_MIX.test(text) && (aboutProducts || !(NOT_MIXED_IN_A_TANK.test(text.replace(FOR_WHAT, ' ')) || NOT_A_PRODUCT.test(text)))) return 'chemical-mixing';

    if (hasAny(text, REGULATORY_PATTERNS) || asksForWaitingPeriod(text)) return 'regulatory';
    if (hasAny(text, RULE_PATTERNS) && (aboutProducts || !(LAND_LAW.test(text) || ALLOWED_ACT.test(text)))) return 'regulatory';
    if (hasAny(text, PRODUCT_RULE_PATTERNS) && TREATMENT_OR_PRODUCT_WORD.test(text)) return 'regulatory';
    if (hasAny(text, NAMED_RULE_PATTERNS) && !NOT_A_PRODUCT.test(text) && !LAND_LAW.test(text)) return 'regulatory';

    return 'general';
}

/**
 * «Колко Фалкон трябва за пшеницата?»: a capital letter is the only sign that
 * the word is a product's name, so this one reads the question as typed.
 */
const NAMED_QUANTITY = /(?<!\p{L})колко (?=\p{Lu})[\p{L}-]+ (?:\S+ )?трябват?(?!\p{L})/u;

/**
 * «Каква е нормата на Фалкон за пшеница?», "the rate of Falcon". By the capital
 * again: protein, wages and a combine's hire have a norm and a rate too, and no
 * list could name them all.
 */
const NAMED_RATE = /(?<!\p{L})(?:норм(?:а|ата|и|ите) на|rates? (?:of|for)) (?=\p{Lu})/u;
/** "Can Falcon be combined with Karate?", «да се слага заедно с Карате». */
const NAMED_MIX = /(?<!\p{L})(?:be (?:combined|used together|applied together|sprayed together) with|(?:слага|сложи|ползва|използва|пръска|прилага)т? (?:заедно|едновременно) с(?:ъс)?) (?=\p{Lu}|2,4)/u;
/**
 * «Колко време след Фалкон»: a treatment said by the product's name alone. Not a
 * feast day or a month.
 */
export const AFTER_A_NAME =
    /(?<!\p{L})(?:след|after) (?!\p{L}+ден(?!\p{L})|Коледа|Easter|Christmas|I(?!\p{L})|(?:January|February|March|April|May|June|July|August|September|October|November|December)(?!\p{L}))(?=\p{Lu})/u;

const CYRILLIC = /\p{Script=Cyrillic}/u;
/** Longest first: «sht» before «sh» before «s». «ъ» has no fixed Latin letter. */
const LATIN_TO_CYRILLIC: ReadonlyArray<readonly [RegExp, string]> = [
    [/sht/g, 'щ'], [/zh/g, 'ж'], [/ch/g, 'ч'], [/sh/g, 'ш'], [/ts/g, 'ц'], [/yu/g, 'ю'], [/ya/g, 'я'],
    [/(?<=[a-z])4|4(?=[a-z])/g, 'ч'], [/(?<=[a-z])6|6(?=[a-z])/g, 'ш'],
    [/q/g, 'я'], [/w/g, 'в'], [/j/g, 'ж'], [/x/g, 'х'], [/c/g, 'ц'],
    [/a/g, 'а'], [/b/g, 'б'], [/v/g, 'в'], [/g/g, 'г'], [/d/g, 'д'], [/e/g, 'е'], [/z/g, 'з'], [/i/g, 'и'],
    [/y/g, 'й'], [/k/g, 'к'], [/l/g, 'л'], [/m/g, 'м'], [/n/g, 'н'], [/o/g, 'о'], [/p/g, 'п'], [/r/g, 'р'],
    [/s/g, 'с'], [/t/g, 'т'], [/u/g, 'у'], [/f/g, 'ф'], [/h/g, 'х'],
];
/** «ъ» is typed «a», «u» or «y»: spell back the words the patterns need. */
const RESTORE_YER: ReadonlyArray<readonly [RegExp, string]> = [
    [/пр[ауй]ск/g, 'пръск'], [/ж[ауй]тв/g, 'жътв'], [/(?<!\p{L})ж[ауй]н(?=[аеия])/gu, 'жън'], [/раунд[ауй]п/g, 'раундъп'], [/лит[ауе]р/g, 'литър'],
    [/с[ауй]вмест/g, 'съвмест'], [/остат[ауй]ч/g, 'остатъч'], [/з[ауй]рно/g, 'зърно'],
    [/д[ауй]жд/g, 'дъжд'], [/с[ауй]с(?= )/g, 'със'],
];

/** Bulgarian typed in Latin letters, back in Cyrillic. */
function fromLatin(text: string): string {
    const cyrillic = LATIN_TO_CYRILLIC.reduce((t, [re, to]) => t.replace(re, to), text);
    return RESTORE_YER.reduce((t, [re, to]) => t.replace(re, to), cyrillic);
}

/**
 * Classify a free-text advisory query into one of the four intents.
 * Deterministic and side-effect-free.
 */
export function classifyAdvisoryIntent(query: string): AdvisoryIntent {
    const text = normalise(query);
    if (text.length === 0) return 'general';
    const asTyped = query.replace(/\s+/g, ' ').trim();
    if (
        NAMED_QUANTITY.test(asTyped[0].toLowerCase() + asTyped.slice(1))
        && !hasAny(withoutContext(text), EVERYDAY_QUANTITY)
        && !NOT_A_PRODUCT.test(text)
    ) return 'dosage';
    if (NAMED_RATE.test(asTyped)) return 'dosage';
    const typed = classify(text);
    const intent = typed !== 'general'
        ? typed
        : NAMED_MIX.test(asTyped) && !NOT_A_PRODUCT.test(text)
            ? 'chemical-mixing'
            : AFTER_A_NAME.test(asTyped) && PERIOD_QUESTION.test(text) && HARVEST_OR_ENTRY.test(text)
                ? 'regulatory'
                : 'general';
    if (intent !== 'general' || CYRILLIC.test(text)) return intent;
    return classify(fromLatin(text));
}

/** True for the intents that demand stricter handling + grounding. */
export function isHighStakes(intent: AdvisoryIntent): boolean {
    return intent === 'dosage' || intent === 'chemical-mixing' || intent === 'regulatory';
}
