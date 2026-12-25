/**
 * The words of a waiting period, once: what is treated, what is taken off or
 * let onto the field, who goes in, and what the period itself is called. The
 * question classifier, the check of an answer and the filter over hints all read
 * them from here, so a word one of them knows is known to all three.
 *
 * Sources of patterns, without boundaries. Imports nothing: every module of this
 * directory may use it.
 */
const B = '(?<![\\p{L}\\p{N}])';
const E = '(?![\\p{L}\\p{N}])';

/** Crop protection and what is done with it. «Пръсна» as well as «пръскам». */
export const SPRAYING = '(?:на|о|из)?пръс[кн]\\p{L}*|третир\\p{L}*|десикаци\\p{L}*|desiccat\\p{L}*|spray\\p{L}*|treat(?:ed|ing|ments?)?';
export const SPRAY_PRODUCT = 'препарат\\p{L}*|прз|(?:пести|херби|фунги|инсекти)цид\\p{L}*|глифозат\\p{L}*|раундъп\\p{L}*'
    + '|(?:pesti|herbi|fungi|insecti)cides?|glyphosate|roundup';

/** Harvesting, cutting, eating, grazing, feeding. */
export const HARVESTING = '(?:о)?жън\\p{L}*|жътв\\p{L}*|прибир\\p{L}*|прибер\\p{L}*|(?:о|на)?бер(?:а|е|ем|ете|ат|еш|и)|беритб\\p{L}*|гроздобер\\p{L}*'
    + '|(?:о)?кос(?:я|иш|и|им|ите|ят|ете|ене|енето)|коситб\\p{L}*|откъсн\\p{L}*|късайте'
    + '|ям|яде\\p{L}*|ядат|яж(?:те)?|консум\\p{L}*|пас(?:а|е|ат)|паша\\p{L}*|(?:на)?хран(?:я|и|им|ите|ят|ене)|пус(?:на|не|нем|нете|кам|кайте)'
    + '|harvest\\p{L}*|pick(?:ed|ing)?|mow\\p{L}*|cut(?:ting)?\\s(?:the\\s)?(?:hay|grass|forage|silage|alfalfa|crop)'
    + '|eat(?:en|ing)?|consum\\p{L}*|graz\\p{L}*|feed(?:ing)?';
/** What a waiting period also protects, too common to be asked about by the word alone. */
export const HARVESTED = 'реколт\\p{L}*|животн\\p{L}*|добитъ\\p{L}*|ов(?:ца|це|цете)|коз(?:а|и|ите)|крав\\p{L}*|фураж\\p{L}*|слама\\p{L}*'
    + '|livestock|animals?|cattle|sheep|goats?|cows?|straw|fodder|forage|hay';

const GO_IN = '(?:на)?влиз\\p{L}*|вл[ея]з\\p{L}*';
const PEOPLE = '(?:хора(?:та)?|работни\\p{L}*|деца|workers?|people|staff|anyone)';
export const ENTERING = `${GO_IN}|re-?enter\\p{L}*|re-?entry|rei|enter(?:ed|ing)?|(?:keep|stay)(?:ing)?\\s(?:\\p{L}+\\s){0,3}?out`
    + `|допус\\p{L}*\\s(?:\\p{L}+\\s){0,2}?(?:${PEOPLE}|животн\\p{L}*)|достъп(?:а|ът)?|(?:връщ|върн)\\p{L}*\\s(?:\\p{L}+\\s){0,2}?(?:в|на)`
    // Walking, playing and letting out, in words that do not also mean «играе роля», «колко излиза» or "can go on".
    + '|разхо(?:жда|ди|дя)\\p{L}*|(?:по)?игра(?:я|ем|е|ят|ете|ене)(?!\\s(?:\\p{L}+\\s)?роля)|изл(?:[ея]з|из)\\p{L}*\\s(?:в|във|сред|навън)'
    + '|go(?:es|ing)?\\s(?:in|into|onto|out)|walk(?:s|ed|ing)?(?!-)|play(?:s|ed|ing)?\\s(?:in|on|there|outside)|let(?:ting)?\\s(?:\\p{L}+\\s){1,3}?(?:out|in|into|onto)'
    + '|keep(?:ing)?\\s(?:\\p{L}+\\s){0,4}?away|дръж\\p{L}*\\s(?:\\p{L}+\\s){0,5}?далеч'
    + '|go(?:ing)?\\sback|return(?:ing)?\\sto|allow\\p{L}*\\s(?:\\p{L}+\\s){0,3}?(?:in|into|onto|on)';

/** The time before people may go in, by name or as who does it. */
export const ENTRY_PERIOD = `${B}(?:повторно(?:то)?\\s(?:на)?влизане|re-?ent(?:ry|er\\p{L}*)|restricted\\sentry|rei${E}`
    + `|${PEOPLE}\\s(?:\\p{L}+\\s){0,3}?(?:${GO_IN}|enter|return|go\\sback)|(?:${GO_IN})\\s(?:\\p{L}+\\s){0,2}?${PEOPLE})`;

/** The time before harvest, by any of its names. */
export const HARVEST_PERIOD = [
    // «карантинен срок», «карантинния период» — not a quarantine DISEASE or
    // PEST, which is plant-health news a photo hint may well name.
    `${B}карантин\\p{L}*\\s(?:срок\\p{L}*|период\\p{L}*)`,
    `${B}карант\\.\\s?срок`,
    `${B}карантин\\p{L}*(?:\\s\\S+){0,3}?\\s\\d+\\s?(?:дни|дена|ден|часа|час)${E}`,
    `${B}(?:срок|срокът|срока|период|периодът|периода)\\s(?:на|за)\\s(?:изчакване|безопасност)`,
    `${B}(?:изчаквател|карент|предреколт|предприбир)\\p{L}*\\s(?:срок|период|интервал)\\p{L}*`,
    `${B}карента(?:та)?${E}`,
    `${B}(?:waiting|safety)\\s(?:period|interval)`,
    // «Срокът до жътва», «интервалът преди беритба»: the period, by what it runs to.
    `${B}(?:срок|интервал)\\p{L}*\\s(?:до|преди)\\s(?:жътв|прибир|беритб|гроздобер|коситб)`,
    `${B}(?:pre-?)?harvest\\sinterval`,
    `${B}(?:interval|period)\\s(?:to|before)\\sharvest`,
    // The heading of a label's column, not "20 days to harvest".
    `(?<!\\d\\s)${B}(?:days\\s(?:to|before)\\sharvest|дни\\s(?:до|преди)\\s(?:жътв|прибир|беритб)\\p{L}*(?=\\s?[:(]|\\s\\d))`,
    `${B}withdrawal\\speriod`,
    `${B}withholding\\speriod`,
    `${B}phi${E}`,
].join('|');
