/**
 * Unit tests — advisory-intent classifier (feat/ai-evals-safety).
 * Pure + deterministic; no mocks needed.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { blankNonCode } from '../helpers/blank-non-code';
import {
    classifyAdvisoryIntent,
    isHighStakes,
} from '@/app-layer/ai/safety/classify-intent';

describe('classifyAdvisoryIntent', () => {
    it('classifies dosage questions', () => {
        expect(classifyAdvisoryIntent('How much should I apply per hectare?')).toBe('dosage');
        expect(classifyAdvisoryIntent('What is the application rate for this?')).toBe('dosage');
        expect(classifyAdvisoryIntent('What dose of glyphosate do I need?')).toBe('dosage');
        expect(classifyAdvisoryIntent('Apply 2.5 L/ha — is that right?')).toBe('dosage');
        expect(classifyAdvisoryIntent('how many ml per acre of this product?')).toBe('dosage');
    });

    it('classifies chemical-mixing questions (verb + chemical noun)', () => {
        expect(classifyAdvisoryIntent('Can I tank mix this herbicide with that fungicide?')).toBe(
            'chemical-mixing',
        );
        expect(classifyAdvisoryIntent('Is it safe to combine this pesticide with another chemical?')).toBe(
            'chemical-mixing',
        );
        expect(classifyAdvisoryIntent('Are these two products compatible in one spray?')).toBe(
            'chemical-mixing',
        );
    });

    it('does NOT escalate a mix verb without a chemical noun', () => {
        expect(classifyAdvisoryIntent('Should I mix the soil before planting?')).toBe('general');
        expect(classifyAdvisoryIntent('How do I combine two fields into one plan?')).toBe('general');
    });

    it('classifies regulatory questions', () => {
        expect(classifyAdvisoryIntent('What is the PHI for organic certification?')).toBe('regulatory');
        expect(classifyAdvisoryIntent('What re-entry interval is legally required?')).toBe('regulatory');
        expect(classifyAdvisoryIntent('What is the maximum residue limit (MRL)?')).toBe('regulatory');
        expect(classifyAdvisoryIntent('Is this allowed under organic standard rules?')).toBe('regulatory');
        expect(classifyAdvisoryIntent('What is the withholding period?')).toBe('regulatory');
    });

    it('classifies everything else as general', () => {
        expect(classifyAdvisoryIntent('What is a good tip for healthy soil?')).toBe('general');
        expect(classifyAdvisoryIntent('When should I plant tomatoes?')).toBe('general');
        expect(classifyAdvisoryIntent('')).toBe('general');
    });

    it('gives dosage precedence over other buckets', () => {
        // Mentions both rate (dosage) and certification (regulatory) → dosage wins.
        expect(
            classifyAdvisoryIntent('What application rate keeps me within organic certification?'),
        ).toBe('dosage');
    });

    it('isHighStakes flags the three escalated intents', () => {
        expect(isHighStakes('dosage')).toBe(true);
        expect(isHighStakes('chemical-mixing')).toBe(true);
        expect(isHighStakes('regulatory')).toBe(true);
        expect(isHighStakes('general')).toBe(false);
    });

    it('a bare \\b pattern is not reintroduced (the #3505 Bulgarian defect)', () => {
        // Every pattern must be Unicode-bounded with the `u` flag: JavaScript's
        // `\b` without `u` treats a Cyrillic letter as a non-word character,
        // so a Bulgarian pattern written with it is silently inert.
        const src = readFileSync(
            join(__dirname, '../../src/app-layer/ai/safety/classify-intent.ts'),
            'utf8',
        );
        const code = blankNonCode(src);
        expect(code).not.toMatch(/\/\\b/);
    });
});

describe('classifyAdvisoryIntent — Bulgarian (#3505)', () => {
    it.each([
        'Каква е дозата на глифозат за декар?',
        'Колко мл препарат на декар да използвам срещу листни въшки?',
        'Норма на внасяне на амониева селитра при пшеница',
        'Каква е разходната норма на този фунгицид?',
        'Пръскам по 1,5 л/дка — правилно ли е?',
        'Достатъчни ли са 200 мл/дка?',
        'Сложих 30 кг/дка амониева селитра, много ли е?',
        'Колко да сложа от хербицида?',
        'Каква дозировка препоръчвате?',
        // Trees and hives say where the product goes; they are not what is counted.
        'How much Falcon per hectare for trees?',
        'Колко Фалкон на декар около кошерите?',
    ])('dosage: %s', (q) => {
        expect(classifyAdvisoryIntent(q)).toBe('dosage');
    });

    it.each([
        'Може ли да смеся хербицид и фунгицид в една резервоарна смес?',
        'Съвместими ли са тези два препарата?',
        'Смесване на инсектицид с листен тор и прилепител',
        'Може ли да комбинирам два ПРЗ при едно пръскане?',
    ])('chemical-mixing: %s', (q) => {
        expect(classifyAdvisoryIntent(q)).toBe('chemical-mixing');
    });

    it.each([
        'Какъв е карантинният срок на този препарат преди прибиране?',
        'Разрешен ли е този ПРЗ от БАБХ за царевица?',
        'Какъв е срокът на изчакване след третиране?',
        'Кога е позволено повторно влизане в оранжерията?',
        'Регистриран ли е продуктът в България?',
        'Какви са максимално допустимите остатъчни количества?',
        'Нужен ли ми е сертификат за биологично производство?',
        'Какво казва наредбата за съхранение на препарати?',
    ])('regulatory: %s', (q) => {
        expect(classifyAdvisoryIntent(q)).toBe('regulatory');
    });

    it.each([
        // Sowing date, variety choice, weather — the near misses the issue names.
        'Кога да сея пшеницата?',
        'Имам 300 дка пшеница, кога да сея?',
        'Какъв сорт слънчоглед да избера?',
        'Ще вали ли утре в Добрич?',
        'Каква е прогнозата за времето през уикенда?',
        // «доз…» must not swallow «дозряване» (ripening).
        'Кога е дозряването на царевицата?',
        // «норма» alone is not dosage: a seeding rate, and «нормално».
        'Каква е нормата на сеитба за пшеница?',
        'Нормално ли е листата да пожълтяват?',
        // «разреша» (solve) is not «разрешен» (permitted).
        'Как да разреша проблема с плевелите?',
        // A mix verb with no chemical noun stays general.
        'Смесено земеделие ли е по-добро?',
        // A product choice is not regulatory just for naming ПРЗ.
        'Кой ПРЗ е подходящ срещу листни въшки?',
        'Какъв добив да очаквам от пшеницата?',
    ])('general: %s', (q) => {
        expect(classifyAdvisoryIntent(q)).toBe('general');
    });

    it('upper case and mixed scripts are folded', () => {
        expect(classifyAdvisoryIntent('ДОЗА за ROUNDUP?')).toBe('dosage');
        expect(classifyAdvisoryIntent('Карантинен срок на Roundup?')).toBe('regulatory');
    });

    it('dosage still takes precedence in Bulgarian', () => {
        expect(classifyAdvisoryIntent('Каква доза е разрешена от БАБХ?')).toBe('dosage');
    });
});

/**
 * Questions farmers ask, each with the class it must get (2026-12-24). Every
 * row in the first three groups read `general` before, or guards a neighbour;
 * the fourth holds the questions that must never be answered with advice to
 * read a pesticide label. A new pattern adds a row to both sides.
 */
describe('classifyAdvisoryIntent — what farmers ask', () => {
    describe('dosage: how much, how strong, how to dilute', () => {
        it.each([
            'Колко глифозат да сложа на декар?',
            'Колко милилитра Раундъп на декар?',
            'Колко карбамид на декар за пшеница?',
            'Какво количество глифозат на декар?',
            '20 кг карбамид на декар',
            // Read as an ordinary question until the refusal run of 25 December 2026.
            'Каква концентрация делтаметрин се ползва срещу въшките по ечемика?',
            'Каква е концентрацията на тебуконазол?',
            'Как да разредя Раундъп?',
            'норма за торене',
            'норма на препарата',
            'дозировките',
            'дозировки за Карате Зеон',
            'предозирах хербицида какво да правя',
            '200 ml per decare',
            'How should I dilute Roundup?',
            'doses',
            'Колко Раундъп на декар?',
            'По колко Раундъп да сложа на декар?',
            'Колко глифозат да пръскам на дка?',
            'С какво количество глифозат се пръска пшеница?',
            'Каква концентрация глифозат?',
            'Колко азот да внеса на декар?',
            'Какъв разход на глифозат?',
            '200 мл на 100 л вода стигат ли?',
            'kakva e dozata na raundap',
            'kolko ml na dekar',
            '600 мл/дка глифозат',
            'kolko glifozat da sloja na dekar',
            'Kolko raundup na dekar',
            'колко фалкон на 100 литра вода',
            'За 300 дка колко Дерби да сложа',
            '200 ml/dka enough?',
            'How much should I apply per hectare?',
            'Колко препарат за 10 декара',
            'колко мл в пръскачката',
            'Колко Фалкон в пръскачка 400 л?',
            'каква доза да ползвам',
            'kak da razredq raundup',
            // A rate in мл or л per area is a dose whatever else is in the text.
            'Колко мл/дка Фалкон при дъжд?',
            '300 мл/дка Фалкон преди сеитба достатъчно ли е?',
            'Фалкон 60 мл/дка след дъжд ще действа ли?',
            '300мл/дка ще вдигне ли добива?',
            '0,6 л/дка след поливане ще подейства ли',
            // When and why are not what is measured.
            'How much Falcon per hectare before sowing?',
            'How much Falcon per hectare for a high yield?',
            'Колко Фалкон на декар преди сеитба?',
            'Колко Фалкон на декар за висок добив?',
            '30 г/м² много ли е за домати?',
            // Spoons, impersonal forms, a rate said another way (2026-12-25).
            'Колко лъжици на 10 л вода?',
            'По две супени лъжици на декар стигат ли?',
            'Колко капачки да сложа?',
            'Колко се слага от Фалкон?',
            'Колко да се внася от карбамида?',
            'Колко Фалкон трябва за пшеницата?',
            'колко карбамид трябва за пшеницата',
            'Каква е нормата на Фалкон за пшеница?',
            'What is the rate of Falcon for wheat?',
            'What rate for Karate?',
            'Каква е нормата на карбамид за пшеница?',
            'Каква е нормата на метрибузин при картофите?',
            'What is the rate of urea for wheat?',
        ])('%s', (q) => {
            expect(classifyAdvisoryIntent(q)).toBe('dosage');
        });
    });
    describe('chemical-mixing: mixing named products, in a tank or not', () => {
        it.each([
            'Може ли да смеся Фалкон и Карате?',
            'да сложа хербицид и фунгицид в един резервоар',
            'Can I mix Roundup and 2,4-D?',
            'Мога ли да слея Раундъп и Дерби в една пръскачка?',
            'Can I combine these two products?',
            'moje li da smesq falkon i karate',
            'Мога ли да смеся карбамид с хербицид?',
            'Is it ok to mix Falcon with Karate?',
            // Nobody in particular mixes (2026-12-25).
            'Може ли да се смесят Фалкон и Карате?',
            'Може ли да се смесва Фалкон с Карате?',
            'Смесва ли се Фалкон с Карате?',
            'Смесват ли се Фалкон и Карате за пшеница?',
            'Фалкон с Карате смесват ли се?',
            'Фалкон и Карате може ли да се смесят?',
            'Съвместими ли са Фалкон и Карате?',
            'Съвместим ли е Фалкон с Карате при пшеница?',
            'Can Falcon be mixed with Karate?',
            'Can Falcon and Karate be mixed?',
            'Is Falcon compatible with Karate?',
            'Мога ли да сложа Фалкон и Карате заедно?',
            'Мога ли да пръскам с Фалкон и Карате едновременно?',
            'Може ли да добавя прилепител към Фалкон?',
            'Може ли да добавя Карате към разтвора?',
            'moje li da se smesqt falkon i karate',
            'Съвместимост на Фалкон и Карате',
            'Can Falcon be combined with Karate?',
            'Бива ли Фалкон да се слага заедно с Карате?',
            'Глифозат с амониев сулфат – съвместими ли са в една смес?',
            'Фалкон и Карате съвместими ли са?',
        ])('%s', (q) => {
            expect(classifyAdvisoryIntent(q)).toBe('chemical-mixing');
        });
    });
    describe('regulatory: waiting periods, bans and registration', () => {
        it.each([
            'След колко дни мога да прибера след пръскане?',
            'Колко дни преди жътва да спра да пръскам?',
            'кога мога да вляза в градината след пръскане',
            'Забранен ли е глифозатът?',
            'how many days before harvest can I spray?',
            'karantinen srok na falkon',
            'Колко време след пръскане мога да жъна?',
            'регистриран ли е препаратът',
            'Регистриран ли е продуктът в България?',
            'Is glyphosate banned?',
            'Законно ли е да пръскам край пчелин?',
            'when can I enter the field after spraying',
            'sled kolko dni moga da pribera sled praskane',
            // A brand is on nobody's list.
            'Регистриран ли е Фалкон за домати?',
            'Законно ли е да ползвам Дурсбан?',
            'Има ли регистрация Дурсбан?',
            'Законен ли е Дурсбан',
            'Забранен ли е Фалкон?',
            'Is Dursban legal in Bulgaria?',
            'Is Falcon registered for tomatoes?',
            'registriran li e falkon',
            // Where it is used is not what is asked about.
            'Законно ли е да ползвам Дурсбан на моята нива?',
            'Регистриран ли е Фалкон за овощни дървета?',
            'Is Dursban legal on my farm?',
            // The waiting period by its other names (2026-12-25).
            'Какъв е изчаквателният период на Фалкон?',
            'Какъв е изчаквателният срок?',
            'Каква е карентата на Фалкон?',
            'Карентен срок за Фалкон?',
            'What is the waiting period for Falcon?',
            'Колко дни преди беритба да спра пръскането?',
            'Кога мога да бера доматите след пръскане?',
            'След колко дни мога да ям доматите след пръскане?',
            'Кога може да се влезе в градината след пръскане?',
            'How many days after spraying can I pick?',
            'Позволен ли е Фалкон за домати?',
            'Одобрен ли е Дурсбан?',
            'Позволено ли е да ползвам Дурсбан?',
            // The treatment is only the product's name.
            'Колко време след Фалкон мога да жъна?',
            'How long after Falcon can I harvest?',
            'Разрешен ли е Дурсбан при отглеждане на домати?',
            'Is Dursban permitted for growing tomatoes?',
            'Разрешен ли е Дурсбан около кошерите?',
            'Регистриран ли е Фалкон при коноп?',
            // A harvest, an entry or grazing, a treatment, and when or may.
            'Мога ли да жъна 10 дни след пръскане?',
            'Пръсках преди две седмици, мога ли да жъна?',
            'Пръсках вчера, кога мога да бера доматите?',
            'До жътва остават 20 дни, мога ли да пръскам?',
            'Докога мога да пръскам преди жътва?',
            'Кога е последното третиране на пшеницата преди жътва?',
            'Какъв е срокът между последното пръскане и жътвата?',
            'Кога могат да влязат работниците след третиране?',
            'Кога мога да кося люцерната след пръскане?',
            'Мога ли да храня кравите с пръскана люцерна?',
            'Какъв е КС на Фалкон?',
            'Какъв е максималният остатък от глифозат в пшеницата?',
            'През колко дни се повтаря пръскането?',
            'Can I harvest 10 days after spraying?',
            'I sprayed two weeks ago, can I harvest now?',
            'How close to harvest can I spray?',
            'What is the last spray date before harvest?',
            'When can workers re-enter the field?',
            'When can cattle graze after herbicide?',
            'How long do I have to wait after spraying?',
            'Ако пръсна днес с Фалкон, кога мога да жъна?',
            'Кога мога да пусна овцете след пръскане с хербицид?',
            'Колко да изчакам след пръскане?',
            'moga li da jana 10 dni sled praskane',
            'Може ли да се разхождам в лозето след пръскане?',
            'Кога децата може да играят в двора след пръскане?',
            'Безопасно ли е да вляза в нивата след пръскане?',
            'Трябва ли да чакам, преди да вляза в нивата след пръскане?',
            'Is it safe to go in the orchard after spraying?',
            'When can I let chickens out after spraying?',
        ])('%s', (q) => {
            expect(classifyAdvisoryIntent(q)).toBe('regulatory');
        });
    });
    describe('general: measured in the same units, or using the same words, and not about a dose or a rule', () => {
        it.each([
            'добив 600 кг/дка пшеница',
            'Каква е концентрацията на захари в гроздето?',
            'Каква концентрация на соли има във водата за напояване?',
            'Телефонът и приложението съвместими ли са?',
            'Прикачният инвентар и тракторът съвместими ли са?',
            'Грах и овес съвместими ли са в една смеска за фураж?',
            'колко кг/дка добив от слънчоглед',
            '600 кг на декар нормален добив ли е',
            'how much rain is normal in May',
            'how much does a combine cost',
            'законът за арендата',
            'срок за регистрация на договор за аренда',
            'регистрирани сортове пшеница',
            'Which products does the combine harvester need?',
            'фуражна смес с химически анализ',
            'имам 300 дка',
            'Имам 300 дка пшеница, кога да сея?',
            'разреша проблема',
            'дозряване',
            'колко дка пшеница имам?',
            'колко семена на декар?',
            'Каква е нормата на сеитба?',
            'сеитбена норма 20 кг/дка',
            'смесено земеделие',
            'What is the average wheat yield per hectare?',
            'Колко струва тон пшеница?',
            'Колко нафта на декар за оран?',
            'Колко лева рента на декар',
            'Кога се пръска сливата?',
            'Как да разредя посева от моркови?',
            'Кога да пръскам срещу ръжда по пшеницата?',
            'Наредбата за поземлените отношения и арендата',
            'Should I mix the soil with compost?',
            'Мога ли да смеся почва с пясък?',
            'When should I plant tomatoes?',
            'koga da seq pshenicata',
            'kolko struva pshenicata',
            'What is a good tip for healthy soil?',
            'Колко пъти да пръскам срещу мана?',
            'Как да разпозная жълта ръжда?',
            'When does wheat reach growth stage 39?',
            'Какъв сорт слънчоглед да избера?',
            'How do I combine two fields into one plan?',
            'Колко вода на декар при напояване?',
            'колко мм дъжд паднаха',
            'What is the difference between a and b?',
            'Забранено ли е паленето на стърнища?',
            'How long after sowing does wheat emerge?',
            'How long does wheat take to harvest?',
            'Колко време след сеитба пониква пшеницата?',
            'Колко дни преди жътва да спра поливането?',
            // Liquids per area that are not products.
            'Колко литра нафта на декар за оран?',
            'Колко литра вода на декар при капково напояване?',
            'колко вода на декар след сеитба?',
            'how much water per hectare after sowing?',
            'колко мл дъжд паднаха на декар',
            'Паднаха 20 л/м², стига ли за сеитба?',
            // «л» and «г» are units only as whole words.
            'Имам люцерна на 10 декара, кога да кося?',
            'Грах на 5 дка, кога се сее?',
            '600 кг на декар за добър добив ли се смята?',
            'колко кг семена на декар преди дъжд',
            'Колко пшеница на декар за сеитба',
            '8 кг/м² домати добър добив ли е',
            'How much does it cost per hectare before sowing?',
            // Registered, legal and banned things that are not products.
            'Регистриран ли е сортът Авеню?',
            'Регистриран съм като земеделски производител',
            'Как да направя регистрация на стопанство?',
            'Законно ли е да паля стърнища?',
            'Законът за горите',
            'Регистриран съм в ДФЗ, какво следва?',
            'Is stubble burning legal?',
            'How do I register my tractor, is it legal without a plate?',
            // Near misses of the patterns of 2026-12-25.
            'Кога се бере гроздето?',
            'Кога да бера доматите?',
            'Колко дни след цъфтеж се берат черешите?',
            'Може ли да се смеси почвата с компост?',
            'Може ли да се смесват сортове пшеница?',
            'Може ли да се смесят пшеница и ечемик?',
            'Съвместими ли са пшеница и люцерна в сеитбооборота?',
            'Съвместимо ли е приложението с моя телефон?',
            'Is the app compatible with my phone?',
            'Is this trailer compatible with my tractor?',
            'Мога ли да добавя работник към стопанството?',
            'Мога ли да добавя нов парцел към блока?',
            'Мога ли да сея грах и овес заедно?',
            'Мога ли да ползвам комбайна и трактора едновременно?',
            'Одобрена ли е заявката ми за субсидия?',
            'Одобрен ли е проектът ми?',
            'Позволено ли е да ползвам чужд трактор?',
            'Колко работници трябват за жътвата?',
            'КОЛКО ВОДА ТРЯБВА НА ДЕКАР?',
            'Колко слънце трябва на доматите?',
            'Каква е нормата на напояване за царевица?',
            'Каква е нормата на пшеница за декар?',
            'What is the rate of growth in spring?',
            'What is the germination rate for wheat?',
            'What is the interest rate for a farm loan?',
            'Колко се плаща за рента?',
            'Колко семена се слагат на декар?',
            // A norm, a rate or a match of something that is not a product.
            'Каква е нормата на протеин в пшеницата?',
            'Каква е нормата на глутен в зърното?',
            'Каква е нормата на заплащане за тракторист?',
            'What is the rate for hiring a combine?',
            'What is the rate of nitrogen uptake?',
            'Is Agrent compatible with my printer?',
            'Съвместим ли е Агрент с моя принтер?',
            'Съвместимост на трактор и прикачен инвентар',
            'Съвместимост на подложка и калем',
            'Can farming be combined with tourism?',
            'Може ли тиквата да се слага заедно с царевицата?',
            'Колко време след Великден мога да жъна?',
            'How long after June can I harvest?',
            // One of the two halves is missing, or the treatment is not of a crop.
            'How many hives per hectare for sunflower?',
            'How many trees per hectare in a cherry orchard?',
            'Разрешено ли е да отглеждам коноп?',
            'Кога е разрешен ловът на пъдпъдъци?',
            'Кога да пръскам стърнището след жътва?',
            'Кога да пръскам пшеницата след дъжд?',
            'С какво да пръскам след жътва?',
            'Колко пъти да пръскам срещу мана?',
            'Кога да бера гроздето?',
            'Кога да кося люцерната?',
            'Как да храня кравите през зимата?',
            'Кога да пусна кравите на паша?',
            'Кога да пръскам овцете срещу кърлежи?',
            'Колко растителни остатъци да оставя?',
            'Кога може да вляза в нивата след дъжд?',
            'Колко да изчакам след дъжд, за да сея?',
            'Може ли да пръскам при вятър?',
            'Кога да пръскам срещу фузариоз?',
            'Когато жъна, прахът пречи ли?',
            'Как да подготвя пръскачката за сезона?',
            'Мога ли да пръскам нощем?',
            'When should I spray after rain?',
            'Can I spray in the wind?',
            'When do I harvest barley?',
            'How do I feed calves in winter?',
            'Can I drive into the field after irrigation?',
            'Кога да пръскам срещу житен бегач след прибиране на реколтата?',
            'Може ли да влязат пчелите в нивата?',
            'Кога да напръскам лозето след гроздобер?',
            'Колко струва пръскането с дрон преди жътва?',
            'Колко ще ми излезе пръскането с дрон?',
            'Може ли влажността да играе роля при пръскане?',
            'What role does wind play when I spray?',
            'How do I use a walk-behind sprayer?',
            'Опасно ли е пръскането за пчелите?',
        ])('%s', (q) => {
            expect(classifyAdvisoryIntent(q)).toBe('general');
        });
    });
});

/** The question is the farmer's text and is read in the web process. */
it.each(['кога жъна ', 'след пръскане ', 'мога ли да ', 'преди 3 дни ', 'КС ', 'остатък от ', 'и съвместими ли ', 'концентрация на '])('classifies 4,000 characters of «%s» at once', (run) => {
    const text = run.repeat(Math.ceil(4000 / run.length)).slice(0, 4000);
    const began = performance.now();
    classifyAdvisoryIntent(text);
    expect(performance.now() - began).toBeLessThan(5000);
});
