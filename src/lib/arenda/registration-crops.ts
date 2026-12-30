/**
 * The crop codes of таблица 2, приложение № 2 to Наредба № 3 от 1999 г. (the
 * register of farmers), for the crop names a farm writes (#4110, part 5).
 *
 * A name that fits several rows («ечемик» is winter or spring, «домати» are
 * field, garden or greenhouse) answers all of them, for the farmer to choose.
 * A name that fits none answers null and is printed as written.
 */
export interface RegistrationCrop {
    /** One code, or the several this name may be. */
    codes: readonly string[];
    /** The form's own name for the row, or the common part of several. */
    name: string;
    /** Sown in spring, so before that it is an intention and not a sown area. */
    spring: boolean;
}

const START = '(?<![а-яa-z])';

/** The first that fits wins, so «твърда пшеница» is above «пшеница». */
const ROWS: ReadonlyArray<readonly [stem: string, codes: string, name: string, season: 'spring' | 'other']> = [
    ['твърда|durum', '3002', 'Твърда пшеница', 'other'],
    ['лимец|спелта|spelt|einkorn', '30021', 'Лимец и спелта', 'other'],
    ['пшениц|wheat', '3001', 'Обикновена (мека) пшеница', 'other'],
    ['(?:ечемик|ечимик).*пролет|пролет.*(?:ечемик|ечимик)|spring barley', '30032', 'Ечемик пролетен', 'spring'],
    ['(?:ечемик|ечимик).*зим|зим.*(?:ечемик|ечимик)|winter barley', '30031', 'Ечемик зимен', 'other'],
    ['ечемик|ечимик|barley', '30031 30032', 'Ечемик', 'other'],
    ['тритикале.*силаж|силаж.*тритикале', '3038', 'Тритикале за силаж', 'other'],
    ['тритикале|triticale', '3005', 'Тритикале за зърно', 'other'],
    [`${START}ръж(?!д)|${START}rye(?![a-z])`, '3004', 'Ръж', 'other'],
    [`${START}овес|${START}oats?(?![a-z])`, '3006', 'Овес', 'spring'],
    ['царевиц.*силаж|силаж.*царевиц|silage maize|maize silage', '3037', 'Царевица за силаж', 'spring'],
    ['(?:сладка|захарна) царевиц|sweet ?corn', '3061', 'Сладка царевица', 'spring'],
    ['царевиц|maize', '3007', 'Царевица за зърно', 'spring'],
    ['сорго|sorghum', '3008', 'Сорго', 'spring'],
    [`${START}просо|millet`, '3009', 'Просо', 'spring'],
    [`${START}ориз|${START}rice(?![a-z])`, '3010', 'Ориз', 'spring'],
    ['тютюн|tobacco', '3011', 'Тютюн', 'spring'],
    ['захарно цвекло|sugar beet', '3013', 'Захарно цвекло', 'spring'],
    ['памук|cotton', '3015', 'Памук', 'spring'],
    ['слънчоглед|sunflower', '3018', 'Слънчоглед', 'spring'],
    ['рапиц|canola|rapeseed', '3019', 'Рапица', 'other'],
    [`${START}соя|${START}soy`, '3020', 'Соя', 'spring'],
    ['фъстъц|peanut', '3021', 'Фъстъци', 'spring'],
    ['маслодайна роза|oil.bearing rose', '3023', 'Маслодайна роза', 'other'],
    ['кориандър|coriander', '3024', 'Кориандър', 'spring'],
    ['анасон|anise', '3025', 'Анасон', 'spring'],
    ['резене|fennel', '3026', 'Резене', 'spring'],
    ['лавандул|lavender', '3027', 'Лавандула', 'other'],
    [`${START}мента|${START}mint(?![a-z])`, '3029', 'Мента', 'other'],
    ['зелен фасул|green beans?', '3053', 'Зелен фасул', 'spring'],
    ['фасул|dry beans?', '3032', 'Фасул', 'spring'],
    ['зелен грах|green peas?', '3054', 'Зелен грах', 'spring'],
    [`${START}грах|${START}peas?(?![a-z])`, '3033', 'Грах', 'spring'],
    [`${START}лещ[аи]|lentil`, '3035', 'Леща', 'spring'],
    ['нахут|chickpea', '3036', 'Нахут', 'spring'],
    ['люцерн|alfalfa', '3040', 'Люцерна', 'other'],
    ['ливад|meadow', '3041', 'Естествени ливади', 'other'],
    [`пасищ|${START}мер[аи](?![а-я])|pasture`, '30411', 'Пасища и мери', 'other'],
    [`${START}фий|vetch`, '3096', 'Фий', 'other'],
    ['картоф|potato', '3042', 'Картофи', 'spring'],
    ['домат|tomato', '3048 30481 30482', 'Домати', 'spring'],
    ['корнишон|gherkin', '30503', 'Корнишони', 'spring'],
    ['краставиц|cucumber', '3050 30501 30502', 'Краставици', 'spring'],
    [`${START}пипер`, '3052 30521 30522', 'Пипер', 'spring'],
    ['кромид|onion', '3062', 'Лук, зрял кромид', 'spring'],
    [`${START}зеле(?!н)|cabbage`, '3063', 'Главесто зеле', 'spring'],
    [`${START}дин[яи](?![а-я])|watermelon`, '3059', 'Дини', 'spring'],
    ['пъпеш|(?<!water)melon', '3060', 'Пъпеши', 'spring'],
    ['череш|(?<!sour )cherr', '3068', 'Череши', 'other'],
    ['вишн|sour cherr', '3069', 'Вишни', 'other'],
    ['кайси|зарзал|apricot', '3070', 'Кайсии, зарзали', 'other'],
    ['нектарин|nectarine', '30712', 'Нектарини', 'other'],
    ['прасков|peach', '30711', 'Праскови', 'other'],
    [`${START}слив|${START}plum`, '3072', 'Сливи', 'other'],
    ['(?<!райска )(?<!земна )ябълк|(?<!pine)apple', '3074', 'Ябълки', 'other'],
    ['круш|(?<![a-z])pears?(?![a-z])', '3075', 'Круши', 'other'],
    ['арония|aronia', '3077', 'Арония', 'other'],
    ['малин|raspberr', '30831 30832', 'Малини', 'other'],
    [`${START}ягод|strawberr`, '30821 30822', 'Ягоди', 'other'],
    [`${START}орех|walnut`, '3078', 'Орехи', 'other'],
    ['бадем|almond', '3079', 'Бадеми', 'other'],
    ['лешни|hazelnut', '3080', 'Лешници', 'other'],
    ['кестен|chestnut', '3081', 'Кестени', 'other'],
    ['десертн.*(?:лоз|грозд)|(?:лоз|грозд).*десертн', '3089', 'Лозя - десертни', 'other'],
    ['винен.*(?:лоз|грозд)|(?:лоз|грозд).*винен', '3090', 'Лозя - винени', 'other'],
    [`${START}лоз[яаеи]|${START}грозд|vineyard|grape`, '3089 3090', 'Лозя', 'other'],
    [`${START}угар|fallow`, '3097', 'Угари', 'other'],
];

const COMPILED = ROWS.map(([stem, codes, name, season]) => ({
    stem: new RegExp(stem, 'iu'),
    crop: { codes: codes.split(' '), name, spring: season === 'spring' } satisfies RegistrationCrop,
}));

export function registrationCrop(cropType: string): RegistrationCrop | null {
    return COMPILED.find(({ stem }) => stem.test(cropType))?.crop ?? null;
}
