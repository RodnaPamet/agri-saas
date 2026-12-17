/**
 * «Почва» — the topics drawn from the textbook «Почвознание» (Гюров,
 * Артинова, 2015; owner, 2026-12-17).
 *
 * The book is COPYRIGHTED (© the authors, Интелексперт-94) and Agrent is
 * commercial with a public repository, so — by owner ruling — every word here
 * is Agrent's own: the knowledge (definitions, classes, figures, which soil
 * needs what) restated in our sentences, no sentence, table or figure copied,
 * and every topic credits the book. Farmer-practical depth: the geology,
 * mineralogy and micromorphology chapters are deliberately left out.
 *
 * The figures are the book's (2015). Where it quotes Bulgarian areas, the
 * point says so — they are the authors' numbers, not current statistics.
 *
 * Kept apart from `soil-guide.ts` only for size; that module owns the ids,
 * the groups, the order and the views, and imports these.
 */
import type { SoilSectionData } from './soil-guide';

export const TEXTBOOK_SECTIONS: readonly SoilSectionData[] = [
    // ── Какво е почвата ──────────────────────────────────────────────────
    {
        id: 'formation',
        group: 'basics',
        title: { bg: 'Как се образува почвата', en: 'How soil forms' },
        summary: {
            bg: 'Почвата е горният рохкав слой на сушата, който може да храни растения. Образува се бавно '
                + 'от скалата чрез живите организми, климата, релефа и времето — а днес и от човека.',
            en: 'Soil is the loose top layer of the land that can feed plants. It forms slowly from rock '
                + 'through living things, climate, relief and time — and today through people too.',
        },
        points: {
            bg: [
                'Отличителното свойство на почвата е плодородието — да дава на растенията вода и хранителни '
                    + 'елементи. Скала без живот го няма.',
                'В основата е биологичният кръговрат: растенията извличат елементи, натрупват ги в органична '
                    + 'маса, а след разлагането си ги връщат за следващото поколение. Азот в скалите почти няма — '
                    + 'той влиза в почвата от въздуха чрез микроорганизми.',
                'Факторите на почвообразуването (по Докучаев): почвообразуваща скала, климат, растения, '
                    + 'микроорганизми и животни, релеф, възраст — и стопанската дейност на човека.',
                'Под тревиста растителност се натрупва повече хумус и се образуват черноземни почви; под гора '
                    + 'горните слоеве се подкиселяват и обедняват на глина.',
                'Човекът насочва процеса: сеитбообращение, правилна обработка, торене, напояване и мелиорации '
                    + 'повишават плодородието; ерозия, засоляване, заблатяване и замърсяване го понижават.',
                'Скалата се обновява за стотици хиляди години, а въздухът и водата в почвата — за часове. '
                    + 'Отнесеният хумусен слой не се връща за живота на едно стопанство.',
            ],
            en: [
                'What sets soil apart is fertility — supplying plants with water and nutrients. Lifeless rock '
                    + 'has none.',
                'At its core is the biological cycle: plants draw up elements, store them in organic matter, '
                    + 'and return them when they decay for the next generation. Rock holds almost no nitrogen — '
                    + 'it enters soil from the air through microorganisms.',
                'The soil-forming factors (after Dokuchaev): parent material, climate, plants, microorganisms '
                    + 'and animals, relief, age — and human farming.',
                'Under grassland more humus builds up and chernozem-type soils form; under forest the upper '
                    + 'layers turn acid and lose clay.',
                'People steer the process: rotation, sound tillage, fertilising, irrigation and land '
                    + 'improvement raise fertility; erosion, salinisation, waterlogging and pollution lower it.',
                'Rock renews over hundreds of thousands of years, soil air and water within hours. A humus '
                    + 'layer that has washed away does not come back within the life of a farm.',
            ],
        },
        sources: ['pochvoznanie'],
    },
    {
        id: 'profile',
        group: 'basics',
        title: { bg: 'Почвен профил и хоризонти', en: 'The soil profile and its horizons' },
        summary: {
            bg: 'Изкопаният разрез показва пластовете — хоризонтите — на почвата. По тях се познава '
                + 'почвата и се вижда какво ще срещнат корените.',
            en: 'A dug pit shows the layers — the horizons — of a soil. They identify the soil and show what '
                + 'roots will meet.',
        },
        points: {
            bg: [
                'Означенията: O (у нас А0) — горска постеля; H (у нас T) — торф; A — тъмният хумусен горен слой; '
                    + 'E — обеднял, по-светъл слой; B — по-долен слой, обогатен на глина, хумус, желязо или '
                    + 'карбонати; C — рохкавата скала, от която е почвата; R (у нас и D) — плътна скала; G — оглеен '
                    + 'слой от преовлажняване.',
                'Малките букви уточняват: Bt — натрупана глина, Btn — глина с много натрий (солонци). Преходен '
                    + 'хоризонт се пише с две букви — AB, BC.',
                'Дебелината на хумусния хоризонт е главен белег: при карбонатните черноземи у нас тя обикновено '
                    + 'е 40–80 см.',
                'Сиво-синкави или ръждиви петна (оглеяване) значат, че почвата периодично стои под вода и '
                    + 'корените остават без въздух.',
                'Плътна глина под орницата, карбонатна или железно-манганова кора, пясък или чакъл спират '
                    + 'корените и водата — особено важно при лозя и овощни.',
                'Разрезът се копае до почвообразуващата скала; по хоризонти се описват цвят, структура, '
                    + 'механичен състав, плътност, новообразувания и включения.',
            ],
            en: [
                'The symbols: O (A0 in Bulgaria) — forest litter; H (T in Bulgaria) — peat; A — the dark humus top '
                    + 'layer; E — a depleted, paler layer; B — a lower layer enriched in clay, humus, iron or '
                    + 'carbonates; C — the loose material the soil formed from; R (also D in Bulgaria) — hard rock; '
                    + 'G — a gleyed, waterlogged layer.',
                'Lower-case letters refine them: Bt — accumulated clay, Btn — clay rich in sodium (solonetz). A '
                    + 'transitional horizon takes two letters — AB, BC.',
                'The depth of the humus horizon is a key mark: in Bulgarian calcareous chernozems it is usually '
                    + '40–80 cm.',
                'Grey-blue or rusty mottles (gleying) mean the soil stands waterlogged at times and roots are '
                    + 'left without air.',
                'Dense clay under the topsoil, a carbonate or iron-manganese pan, sand or gravel stop roots and '
                    + 'water — which matters most for vines and orchards.',
                'The pit is dug down to the parent material; colour, structure, texture, density, new '
                    + 'formations and inclusions are recorded for each horizon.',
            ],
        },
        sources: ['pochvoznanie'],
    },

    // ── Състав и почвен живот ────────────────────────────────────────────
    {
        id: 'humus',
        group: 'composition',
        title: { bg: 'Хумус: колко и какъв', en: 'Humus: how much and what kind' },
        summary: {
            bg: 'Хумусът е тъмното, трайно органично вещество на почвата. От него зависят структурата, '
                + 'водата, храненето на растенията и почвеният живот.',
            en: 'Humus is the dark, lasting organic matter of soil. Structure, water, plant nutrition and '
                + 'soil life all depend on it.',
        },
        points: {
            bg: [
                'Органичната част е смес от пресни и полуразложени остатъци и хумус. Хумусът се разгражда '
                    + 'бавно и постепенно отдава азот, фосфор, сяра и други елементи.',
                'Ценен е „зрелият“ хумус, свързан с калций: той дава водоустойчива троховидна структура и '
                    + 'неутрална реакция. Киселият хумус под гора подкиселява почвата.',
                'Съдържание в орницата (по Артинова): над 5% — много високо; 3,1–5% — високо; 2,1–3% — средно; '
                    + '1–2% — ниско; под 1% — много ниско.',
                'По данни на учебника най-много хумус в орницата у нас имат мелиорираните ливадно-блатни почви '
                    + '(5–10%), след тях черноземите и тъмносивите горски (2–4%), смолниците (2–3%) и '
                    + 'алувиално-ливадните (2–2,5%); останалите обработваеми почви — под 1,5%.',
                'След разораване хумусът намалява. Загуба над 30–40% от началното количество води до рязък '
                    + 'спад на плодородието.',
                'Как се пази: всички растителни остатъци се заорават и стърнищата не се палят; периодично '
                    + 'оборски тор, компост и зелено торене; люцерна, еспарзета или райграс в сеитбообращението; '
                    + 'варуване на киселите и гипсуване на алкалните почви; без излишно разрохкване; борба с '
                    + 'ерозията.',
                'Хумусът задържа хранителни катиони многократно повече от глината, затова от него зависи и '
                    + 'колко от тора почвата пази от измиване.',
            ],
            en: [
                'The organic part is a mix of fresh and part-decayed residues and humus. Humus breaks down '
                    + 'slowly and gradually releases nitrogen, phosphorus, sulphur and other elements.',
                'The valuable kind is "mature" humus bound to calcium: it gives water-stable crumb structure and '
                    + 'a neutral reaction. The acid humus formed under forest acidifies the soil.',
                'Content in the topsoil (after Artinova): over 5% — very high; 3.1–5% — high; 2.1–3% — medium; '
                    + '1–2% — low; under 1% — very low.',
                'According to the textbook, the most humus in Bulgarian topsoil is in reclaimed meadow-bog soils '
                    + '(5–10%), then chernozems and dark grey forest soils (2–4%), smolnitsi (2–3%) and '
                    + 'alluvial-meadow soils (2–2.5%); other arable soils — under 1.5%.',
                'Humus declines after ploughing. Losing more than 30–40% of the original amount brings a sharp '
                    + 'drop in fertility.',
                'How to keep it: plough in all crop residues and never burn stubble; manure, compost and green '
                    + 'manure from time to time; lucerne, sainfoin or ryegrass in the rotation; lime acid soils and '
                    + 'gypsum alkaline ones; no needless loosening; control erosion.',
                'Humus holds nutrient cations many times better than clay, so it also decides how much fertiliser '
                    + 'the soil keeps from leaching away.',
            ],
        },
        sources: ['pochvoznanie'],
    },
    {
        id: 'texture',
        group: 'composition',
        title: { bg: 'Механичен състав: леки и тежки почви', en: 'Texture: light and heavy soils' },
        summary: {
            bg: 'Съотношението на пясък, прах и глина решава водата, въздуха, обработката и кои култури '
                + 'виреят.',
            en: 'The mix of sand, silt and clay decides water, air, tillage and which crops thrive.',
        },
        points: {
            bg: [
                'У нас почвите се класират по физичната глина — частиците под 0,01 мм (класификацията на '
                    + 'Качински): песъчливи (под 10%), глинесто-песъчливи (10–20%), песъчливо-глинести леки, '
                    + 'средни и тежки (20–30, 30–45, 45–60%) и глинести (над 60%).',
                'Пясъкът пропуска водата бързо, не задържа влага и храна и не лепне. Глината задържа много вода, '
                    + 'лепне, набъбва, при изсъхване се напуква и прави кора и се затопля бавно — „студени“ почви.',
                'За повечето култури най-благоприятни са песъчливо-глинестите почви.',
                'Ориентири от учебника: ръж, картофи, фъстъци, бостан, еспарзета и череши — на песъчливи и '
                    + 'глинесто-песъчливи; овес, ечемик, соя, слънчоглед, фасул, домати, ябълки, круши, лозя, тютюн — '
                    + 'на леко и средно песъчливо-глинести; пшеница, царевица, захарно цвекло, сливи, праскови, '
                    + 'вишни — и на глинести, ако са добре оструктурени; ориз, царевица и люцерна понасят и '
                    + 'безструктурна глина.',
                'При лозята най-високи добиви има при 25–30% физична глина; с по-малко глина гроздето е '
                    + 'по-сладко и по-малко кисело.',
                'Песъчливите почви се подобряват с оборски тор, компост и глинести материали; тежките глинести — '
                    + 'с органични торове и инертни материали като пясък или сгурия.',
                'Гледа се целият профил: при натрупана под орницата глина (текстурен коефициент над 2) водата и '
                    + 'корените трудно слизат надолу. Почва с камъни по повече от 10% от повърхността не е за '
                    + 'обработка.',
            ],
            en: [
                'Bulgaria classes soils by physical clay — particles under 0.01 mm (Kachinsky\'s scheme): sandy '
                    + '(under 10%), loamy sand (10–20%), light, medium and heavy sandy loam (20–30, 30–45, 45–60%) '
                    + 'and clay (over 60%).',
                'Sand lets water through fast, holds little moisture or nutrient and is not sticky. Clay holds '
                    + 'much water, sticks, swells, cracks and crusts as it dries and warms slowly — "cold" soils.',
                'For most crops sandy loams are the most favourable.',
                'Pointers from the textbook: rye, potatoes, peanuts, melons, sainfoin and cherries — on sandy and '
                    + 'loamy-sand soils; oats, barley, soya, sunflower, beans, tomatoes, apples, pears, vines, '
                    + 'tobacco — on light and medium sandy loams; wheat, maize, sugar beet, plums, peaches, sour '
                    + 'cherries — on clays too if well structured; rice, maize and lucerne tolerate structureless '
                    + 'clay.',
                'Vines yield most at 25–30% physical clay; with less clay the grapes are sweeter and less acid.',
                'Sandy soils improve with manure, compost and clayey material; heavy clays with organic '
                    + 'fertiliser and inert material such as sand or cinder.',
                'Look at the whole profile: where clay has built up under the topsoil (texture ratio over 2), '
                    + 'water and roots go down with difficulty. Soil with stones over more than 10% of its surface '
                    + 'is not for tillage.',
            ],
        },
        sources: ['pochvoznanie'],
    },

    // ── Химични свойства ─────────────────────────────────────────────────
    {
        id: 'exchange-capacity',
        group: 'chemistry',
        title: { bg: 'Как почвата задържа хранителните елементи', en: 'How soil holds nutrients' },
        summary: {
            bg: 'Глината и хумусът задържат и разменят катиони — калций, магнезий, калий, амоний. Това е '
                + 'складът, от който растенията се хранят и който пази торовете от измиване.',
            en: 'Clay and humus hold and exchange cations — calcium, magnesium, potassium, ammonium. This is '
                + 'the store plants feed from and what keeps fertiliser from washing out.',
        },
        points: {
            bg: [
                'Капацитетът (сорбционният капацитет) се мери в мекв на 100 г почва; при повечето почви не '
                    + 'надвишава 50–60, а най-висок у нас е при смолниците. Хумусът задържа много повече от '
                    + 'минералните частици.',
                'Песъчливите почви с малко хумус имат малък капацитет: торът лесно се измива и трябва да се '
                    + 'внася на части.',
                'Благоприятно е обменните катиони да са приблизително: калций 60–85%, магнезий 10–15%, калий '
                    + '3–5%, натрий под 3% и водород под 20%.',
                'Наситеност с бази над 75% от капацитета — наситена почва; под това — ненаситена, склонна към '
                    + 'вкисляване.',
                'Натрий над 20% от капацитета разрушава структурата и вдига pH — белег на солонцовите почви.',
                'Дълго торене с физиологично кисели торове (например амониев сулфат) измества калция с водород '
                    + 'и вкислява ненаситените почви.',
                'Капацитетът и обменните водород, алуминий и натрий от анализа са основата за изчисляване на '
                    + 'варуването и гипсуването.',
            ],
            en: [
                'Capacity (cation exchange capacity) is measured in meq per 100 g of soil; for most soils it does '
                    + 'not exceed 50–60, and in Bulgaria it is highest in smolnitsi. Humus holds far more than the '
                    + 'mineral particles.',
                'Sandy soils low in humus have little capacity: fertiliser washes out easily and should go on in '
                    + 'several passes.',
                'A favourable balance of exchangeable cations is roughly: calcium 60–85%, magnesium 10–15%, '
                    + 'potassium 3–5%, sodium under 3% and hydrogen under 20%.',
                'Base saturation over 75% of capacity — a saturated soil; below that — unsaturated and prone to '
                    + 'acidify.',
                'Sodium over 20% of capacity breaks down structure and raises pH — the mark of sodic (solonetz) '
                    + 'soils.',
                'Years of physiologically acid fertilisers (ammonium sulphate, for example) replace calcium with '
                    + 'hydrogen and acidify unsaturated soils.',
                'Capacity and the exchangeable hydrogen, aluminium and sodium from the analysis are the basis for '
                    + 'calculating liming and gypsum.',
            ],
        },
        sources: ['pochvoznanie'],
    },
    {
        id: 'ph-liming',
        group: 'chemistry',
        title: { bg: 'Реакция (pH) и варуване', en: 'Soil reaction (pH) and liming' },
        summary: {
            bg: 'pH казва колко кисела или алкална е почвата. Повечето култури и хранителни елементи са '
                + 'най-добре около pH 6,5; киселата почва се варува.',
            en: 'pH tells how acid or alkaline a soil is. Most crops and nutrients do best around pH 6.5; acid '
                + 'soil is limed.',
        },
        points: {
            bg: [
                'Класове (по FAO, pH във вода): 3–4 — много силно кисела; 4,1–5 — силно кисела; 5,1–6 — средно; '
                    + '6,1–6,9 — слабо кисела; 7 — неутрална; 7,1–8,2 — слабо алкална; над 8,2 — средно до силно '
                    + 'алкална.',
                'В кисела почва фосфорът и молибденът стават недостъпни, нитратите се образуват трудно, липсват '
                    + 'калций и магнезий, а под pH 4,5–5 алуминият става отровен.',
                'В карбонатна, алкална почва желязото, манганът, цинкът и медта се свързват — затова царевицата '
                    + 'и соята на карбонатни черноземи пожълтяват (хлороза); може да липсват и фосфор и бор.',
                'Вкисляват: обилните валежи под гора, дългото торене с физиологично кисели азотни торове и '
                    + 'киселинните дъждове.',
                'Варуването е бързото лечение: смлян варовик, негасена вар, сатурачна вар; фосфоритното брашно '
                    + 'също неутрализира и дава фосфор. Количеството се смята по хидролитичната или обменната '
                    + 'киселинност от анализа.',
                'По данни на учебника у нас варуване изискват около 3,5 млн. дка — най-вече лесивираните канелени '
                    + 'и сиво-кафяви горски почви и псевдоподзолистите. На тях не се ползват физиологично кисели '
                    + 'торове.',
                'Варуването подобрява и структурата: калцият е „циментът“, който свързва хумуса с глината.',
            ],
            en: [
                'Classes (FAO, pH in water): 3–4 — very strongly acid; 4.1–5 — strongly acid; 5.1–6 — moderately; '
                    + '6.1–6.9 — slightly acid; 7 — neutral; 7.1–8.2 — slightly alkaline; over 8.2 — moderately to '
                    + 'strongly alkaline.',
                'In acid soil phosphorus and molybdenum become unavailable, nitrate forms poorly, calcium and '
                    + 'magnesium run short, and below pH 4.5–5 aluminium turns toxic.',
                'In calcareous, alkaline soil iron, manganese, zinc and copper are locked up — which is why maize '
                    + 'and soya yellow (chlorosis) on calcareous chernozems; phosphorus and boron may run short '
                    + 'too.',
                'Acidifying: heavy rainfall under forest, years of physiologically acid nitrogen fertiliser, and '
                    + 'acid rain.',
                'Liming is the quick cure: ground limestone, quicklime, sugar-factory lime; rock phosphate also '
                    + 'neutralises and adds phosphorus. The amount is worked out from the hydrolytic or '
                    + 'exchangeable acidity in the analysis.',
                'According to the textbook about 3.5 million decares in Bulgaria need liming — above all the '
                    + 'leached cinnamonic and grey-brown forest soils and the planosols. Physiologically acid '
                    + 'fertilisers are avoided on them.',
                'Liming also improves structure: calcium is the "cement" that binds humus to clay.',
            ],
        },
        sources: ['pochvoznanie'],
    },
    {
        id: 'alkalinity-gypsum',
        group: 'chemistry',
        title: { bg: 'Алкални почви и гипсуване', en: 'Alkaline soils and gypsum' },
        summary: {
            bg: 'Когато натрият измести калция, почвата става силно алкална, лепкава и без структура. Лекува '
                + 'се с гипс след дренаж.',
            en: 'When sodium displaces calcium, soil turns strongly alkaline, sticky and structureless. The '
                + 'cure is gypsum after drainage.',
        },
        points: {
            bg: [
                'Силната алкалност идва от сода (натриев карбонат) и обменен натрий; дори малко сода е отровна '
                    + 'за растенията.',
                'Такива почви (солонци и солонцовати) набъбват и не пропускат вода, а изсъхнали стават твърди и '
                    + 'напукани.',
                'Гипсът замества натрия с калций. У нас най-често се ползва фосфогипс — отпадък от '
                    + 'производството на фосфорни торове, около 75% гипс.',
                'Преди гипсуването се прави дренаж, а след него почвата се промива с прясна вода, за да излезе '
                    + 'образуваният натриев сулфат — иначе натрият се връща.',
                'Количеството гипс се смята по обменния натрий и свободната сода от анализа.',
                'По данни на учебника у нас гипсуване изискват около 200 хил. дка солонци и солонцовати почви. '
                    + 'Подробно — в темата «Засолени почви».',
            ],
            en: [
                'Strong alkalinity comes from soda (sodium carbonate) and exchangeable sodium; even a little soda '
                    + 'is toxic to plants.',
                'Such soils (solonetz and sodic soils) swell and block water, and once dry turn hard and cracked.',
                'Gypsum replaces sodium with calcium. In Bulgaria phosphogypsum is used most — a by-product of '
                    + 'phosphate fertiliser making, about 75% gypsum.',
                'Drainage comes before the gypsum, and afterwards the soil is flushed with fresh water to carry '
                    + 'away the sodium sulphate formed — otherwise the sodium returns.',
                'The amount of gypsum is worked out from the exchangeable sodium and free soda in the analysis.',
                'According to the textbook about 200,000 decares of solonetz and sodic soils in Bulgaria need '
                    + 'gypsum. More in the topic «Saline soils».',
            ],
        },
        sources: ['pochvoznanie'],
    },

    // ── Физични свойства ─────────────────────────────────────────────────
    {
        id: 'structure',
        group: 'physics',
        title: { bg: 'Структура: троховидната почва', en: 'Structure: crumbly soil' },
        summary: {
            bg: 'Ценна е структурата от трохички 0,25–10 мм, които не се разпадат във вода. Тя дава '
                + 'едновременно вода и въздух на корените.',
            en: 'The valuable structure is crumbs of 0.25–10 mm that do not fall apart in water. It gives roots '
                + 'water and air at the same time.',
        },
        points: {
            bg: [
                'Трохичките се „циментират“ от пресен хумус, свързан с калций, и от корените и почвения живот.',
                'Структурата се губи механично (дъжд по гола почва, машини, обработка при неподходяща влажност, '
                    + 'фрезоване), химично (натрий, амоний и калий изместват калция) и биологично (хумусът се '
                    + 'разгражда по-бързо, отколкото се образува).',
                'В обработваемата почва разрушаването надделява над изграждането — затова грижата за '
                    + 'структурата е постоянна.',
                'Възстановяване: многогодишни треви в сеитбообращението, повече растителни остатъци, оборски '
                    + 'тор и зелено торене, достатъчно калций (варуване на кисели, гипсуване на алкални почви), '
                    + 'обработка само при подходяща влажност.',
                'Безструктурната, разпрашена почва прави кора след дъжд, попива зле и лесно се ерозира — '
                    + 'особено на склон и при вятър.',
                'Химичните структурообразуватели действат 3–8 години, но са твърде скъпи за полето — разчита се '
                    + 'на агротехниката.',
            ],
            en: [
                'The crumbs are "cemented" by fresh humus bound to calcium and by roots and soil life.',
                'Structure is lost mechanically (rain on bare soil, machinery, tillage at the wrong moisture, '
                    + 'rotary tilling), chemically (sodium, ammonium and potassium displace calcium) and '
                    + 'biologically (humus breaks down faster than it forms).',
                'In arable soil breakdown outpaces build-up — so caring for structure never stops.',
                'Restoring it: perennial grasses in the rotation, more crop residue, manure and green manure, '
                    + 'enough calcium (lime acid soils, gypsum alkaline ones), tillage only at the right moisture.',
                'Structureless, powdery soil crusts after rain, takes in water poorly and erodes easily — '
                    + 'especially on slopes and in wind.',
                'Chemical soil conditioners last 3–8 years but are too costly for fields — farming practice is '
                    + 'what is relied on.',
            ],
        },
        sources: ['pochvoznanie'],
    },
    {
        id: 'compaction-tillage',
        group: 'physics',
        title: { bg: 'Уплътняване и кога да се обработва', en: 'Compaction and when to till' },
        summary: {
            bg: 'Плътността на орницата решава дали корените ще имат въздух и вода. Почвата се обработва '
                + 'само във „физическа зрялост“.',
            en: 'Topsoil density decides whether roots get air and water. Soil is worked only when it is '
                + '"physically ripe".',
        },
        points: {
            bg: [
                'Обемна плътност на орницата: около 1,0–1,1 г/см³ — прясно разорана нормална почва; 1,1–1,3 — '
                    + 'уплътнена; 1,3–1,4 — силно уплътнена.',
                'За повечето едногодишни култури най-добре е 1,0–1,3 г/см³. Над 1,43 почвата не диша, '
                    + 'биологичната активност пада и се отделят вредни газове.',
                'Изследвания у нас: всеки 0,1 г/см³ уплътняване в кореновия слой вдига недостъпната влага с '
                    + 'около 1% и сваля добивите от зърнени с 10–15%.',
                'За овощни горната граница е около 1,3 при глинести и 1,4 при песъчливи почви, за лозя — около '
                    + '1,35; при 1,5 добивът от лозите пада наполовина, а над 1,7 те загиват. Оризът и люцерната '
                    + 'понасят по-плътна почва.',
                'Физическа зрялост е влажността, при която почвата се рони на трохички, без да лепне, да се маже '
                    + 'или да се кърти на буци. Тогава съпротивлението е най-малко, а обработката — най-добра.',
                'Напролет първи узряват песъчливите почви, после песъчливо-глинестите, последни — глинестите и '
                    + 'солонцоватите. Най-тежки за обработка у нас са смолниците.',
                'Против уплътняването: по-леки машини, по-ниско налягане в гумите, движение само по просъхнала '
                    + 'почва и по-малко минавания.',
            ],
            en: [
                'Topsoil bulk density: about 1.0–1.1 g/cm³ — freshly ploughed normal soil; 1.1–1.3 — compacted; '
                    + '1.3–1.4 — strongly compacted.',
                'For most annual crops 1.0–1.3 g/cm³ is best. Above 1.43 the soil cannot breathe, biological '
                    + 'activity drops and harmful gases form.',
                'Bulgarian studies: every 0.1 g/cm³ of compaction in the root zone raises unavailable moisture by '
                    + 'about 1% and cuts cereal yields by 10–15%.',
                'For orchards the upper limit is about 1.3 on clay and 1.4 on sandy soils, for vines about 1.35; '
                    + 'at 1.5 vine yield halves and above 1.7 vines die. Rice and lucerne tolerate denser soil.',
                'Physical ripeness is the moisture at which soil crumbles without sticking, smearing or breaking '
                    + 'into clods. Resistance is lowest then and the work is best.',
                'In spring sandy soils ripen first, then sandy loams, and clays and sodic soils last. The hardest '
                    + 'to work in Bulgaria are smolnitsi.',
                'Against compaction: lighter machinery, lower tyre pressure, driving only on soil that has dried '
                    + 'out, fewer passes.',
            ],
        },
        sources: ['pochvoznanie'],
    },
    {
        id: 'water',
        group: 'physics',
        title: { bg: 'Водата в почвата', en: 'Water in the soil' },
        summary: {
            bg: 'Не цялата вода в почвата е на разположение на растенията. Важни са колко вода почвата '
                + 'задържа и под каква влажност растенията вехнат.',
            en: 'Not all the water in soil is available to plants. What matters is how much the soil holds '
                + 'and the moisture below which plants wilt.',
        },
        points: {
            bg: [
                'Пределна полска влагоемкост (ППВ) — колко вода почвата задържа, след като излишъкът се оттече. '
                    + 'Влажност на завяхване (ВЗ) — под нея растението не може да вземе вода.',
                'Продуктивната влага е водата между двете. Дава се в мм воден стълб за слоя 0–100 см, за да се '
                    + 'сравнява с валежите: 1 мм на декар е 1 тон вода.',
                'По ППВ и ВЗ се определят поливната норма и срокът за поливане.',
                'Песъчливите почви бързо пропускат и бързо отдават водата; глинестите я задържат дълго, но част '
                    + 'от нея е силно свързана и недостъпна.',
                'Кората след дъжд засилва изпарението; рохкав повърхностен слой, мулч и растителни остатъци го '
                    + 'намаляват.',
                'Типове воден режим: промивен (водата стига до подпочвените води и излужва), непромивен '
                    + '(сухите степни почви като черноземите — в дълбочина остава сух слой), периодично промивен '
                    + 'и изпарителен (при плитки солени подпочвени води — засоляване).',
                'Добрата структура е и най-добрият резервоар: попива зимно-пролетната влага и я пази за лятото.',
            ],
            en: [
                'Field capacity — how much water soil holds once the excess has drained. Wilting point — the '
                    + 'moisture below which a plant cannot take up water.',
                'Available water is what lies between them. It is given in mm of water for the 0–100 cm layer so '
                    + 'it compares with rainfall: 1 mm over a decare is 1 tonne of water.',
                'Field capacity and wilting point set the irrigation amount and timing.',
                'Sandy soils take in and give up water fast; clays hold it long, but part of it is tightly bound '
                    + 'and unavailable.',
                'A crust after rain speeds evaporation; a loose surface layer, mulch and crop residues reduce it.',
                'Water regimes: leaching (water reaches groundwater and washes out bases), non-leaching (dry '
                    + 'steppe soils such as chernozems — a dry layer stays at depth), periodically leaching and '
                    + 'evaporative (shallow salty groundwater — salinisation).',
                'Good structure is also the best reservoir: it soaks up winter and spring moisture and keeps it '
                    + 'for summer.',
            ],
        },
        sources: ['pochvoznanie'],
    },
    {
        id: 'air-heat',
        group: 'physics',
        title: { bg: 'Въздух и топлина в почвата', en: 'Air and warmth in the soil' },
        summary: {
            bg: 'Корените и полезните микроорганизми дишат. Затова почвата има нужда от въздух и топлина — а '
                + 'и двете зависят от водата и структурата.',
            en: 'Roots and useful microorganisms breathe, so soil needs air and warmth — and both depend on '
                + 'water and structure.',
        },
        points: {
            bg: [
                'Корените спират да растат, когато кислородът в почвения въздух падне под 15%, а при 9–12% растат '
                    + 'бавно. В горните 20 см въздухът се сменя почти изцяло за час; по-дълбоко — бавно.',
                'Безструктурните и тежките почви имат лош въздушен режим; при преовлажняване започват '
                    + 'редукционни процеси — сиво-сини петна и вредни газове.',
                'Аерацията се подобрява със структура, органично вещество, варуване или гипсуване, обработка при '
                    + 'подходяща влажност, постепенно удълбочаване на орницата, а при заблатени почви — дренаж.',
                'Тъмните, богати на хумус и сухите почви се затоплят по-бързо („топли“ почви); мокрите, глинестите '
                    + 'и торфените — бавно („студени“).',
                'Мулчът изглажда колебанията на температурата и пази от измръзване; тъмен мулч стопля, светъл '
                    + 'охлажда. Снегът пази почвата: при −30 °C гола почва е около −20 °C на повърхността, а под '
                    + '30 см сняг — около −4 °C.',
                'Полезащитни пояси, снегозадържане и регулиране на водата са полевите начини да се влияе на '
                    + 'топлината на почвата.',
            ],
            en: [
                'Roots stop growing when oxygen in the soil air falls below 15%, and grow slowly at 9–12%. In the '
                    + 'top 20 cm the air is replaced almost entirely within an hour; deeper, slowly.',
                'Structureless and heavy soils are poorly aerated; when waterlogged, reducing processes set in — '
                    + 'grey-blue mottles and harmful gases.',
                'Aeration improves with structure, organic matter, liming or gypsum, tillage at the right '
                    + 'moisture, gradual deepening of the topsoil, and drainage on waterlogged soils.',
                'Dark, humus-rich and dry soils warm faster ("warm" soils); wet, clay and peat soils slowly '
                    + '("cold").',
                'Mulch evens out temperature swings and guards against frost; dark mulch warms, light mulch '
                    + 'cools. Snow protects soil: at −30 °C bare ground is about −20 °C at the surface, under 30 cm of '
                    + 'snow about −4 °C.',
                'Shelterbelts, snow retention and managing water are the field ways to influence soil '
                    + 'temperature.',
            ],
        },
        sources: ['pochvoznanie'],
    },

    // ── Плодородие и торене ──────────────────────────────────────────────
    {
        id: 'fertility',
        group: 'fertility',
        title: { bg: 'Плодородие: какво трябва на почвата', en: 'Fertility: what soil needs' },
        summary: {
            bg: 'Почвата е плодородна, когато през целия сезон дава на растението едновременно вода, храна, '
                + 'въздух и топлина — без пречки за корените.',
            en: 'Soil is fertile when, all season long, it gives the plant water, food, air and warmth at once '
                + '— with nothing in the roots\' way.',
        },
        points: {
            bg: [
                'Факторите действат заедно и не се заменят един с друг; добивът се определя от този, който е в '
                    + 'недостиг.',
                'Природното плодородие създава почвообразуването, антропогенното — торенето, обработката и '
                    + 'мелиорациите; ефективното плодородие е сборът им.',
                'Плодородната почва има добър хранителен, воден, въздушен и топлинен режим; реакция близо до '
                    + 'неутралната; висок обменен капацитет, наситен главно с калций; достатъчна дълбочина за '
                    + 'корените.',
                'Пречещи фактори: плътна глина или кора под орницата, пясък или чакъл, много соли, токсичен '
                    + 'алуминий в кисела почва, липса на въздух, болести, неприятели и плевели.',
                'Плодородие и продуктивност са различни неща: черноземът е много плодороден, но в суха година '
                    + 'без поливане дава нисък добив.',
                'Окултуряването е дълга работа: варуване или гипсуване, дренаж и промиване на засолените почви, '
                    + 'защита от ерозия, сеитбообращение, торене (и с микроелементи) и подходящо напояване.',
            ],
            en: [
                'The factors act together and cannot replace one another; yield is set by whichever is short.',
                'Soil formation creates natural fertility; fertilising, tillage and land improvement add the '
                    + 'man-made part; effective fertility is the sum of both.',
                'Fertile soil has good nutrient, water, air and heat regimes; a reaction near neutral; a high '
                    + 'exchange capacity filled mainly with calcium; enough depth for roots.',
                'What gets in the way: dense clay or a pan under the topsoil, sand or gravel, a lot of salt, toxic '
                    + 'aluminium in acid soil, lack of air, diseases, pests and weeds.',
                'Fertility and productivity are different: chernozem is very fertile but in a dry year without '
                    + 'irrigation gives a low yield.',
                'Building fertility is long work: lime or gypsum, drain and flush saline soils, protect against '
                    + 'erosion, rotate crops, fertilise (micronutrients included) and irrigate sensibly.',
            ],
        },
        sources: ['pochvoznanie'],
    },

    // ── Почвите на България ──────────────────────────────────────────────
    {
        id: 'bg-soil-groups',
        group: 'bulgarian-soils',
        title: { bg: 'Почвите на България: общ преглед', en: 'Bulgaria\'s soils: an overview' },
        summary: {
            bg: 'Българската класификация следва тази на FAO: четири групи и дванадесет класа почви. Ето '
                + 'кои се срещат на полето и къде.',
            en: 'The Bulgarian classification follows FAO\'s: four groups and twelve classes of soil. Here is '
                + 'which ones farms meet, and where.',
        },
        points: {
            bg: [
                'Автоморфни (без преовлажняване): плитки и неразвити почви; хумусно-акумулативни — '
                    + 'планинско-ливадни, рендзини, черноземи, смолници; канелени и планински кафяви горски; '
                    + 'лесивирани — канелени и сиво-кафяви горски, жълтоземи.',
                'Хидроморфни: алувиални и алувиално-ливадни по реките, ливадно-блатни, торфено-блатни и '
                    + 'псевдоподзолисти (повърхностно преовлажнени).',
                'Засолени: солончаци и солонци. Антропогенни: риголвани, градински, насипни и оризищни почви.',
                'Най-разпространени обработваеми почви: черноземите в Северна България, сиво-кафявите горски '
                    + 'в Предбалкана и Лудогорието, смолниците и канелените горски в Южна България, алувиалните '
                    + 'по долините на реките.',
                'За стопанството почвите са събрани в 11 агропроизводствени групи (Йолевски и Хаджиянакиев, '
                    + '1976): почви от една група искат сходна обработка, торене и мелиорации.',
                'Коя е почвата на парцела показва почвената карта; по-точно — почвено проучване и агрохимичен '
                    + 'анализ. Всеки основен тип има своя тема тук.',
            ],
            en: [
                'Automorphic (not waterlogged): shallow and undeveloped soils; humus-accumulating — mountain '
                    + 'meadow soils, rendzinas, chernozems, smolnitsi; cinnamonic and mountain brown forest soils; '
                    + 'leached (lessivé) — cinnamonic and grey-brown forest soils, yellow soils.',
                'Hydromorphic: alluvial and alluvial-meadow soils along rivers, meadow-bog, peat-bog, and planosols '
                    + '(waterlogged at the surface).',
                'Saline: solonchaks and solonetz. Man-made: deep-trenched, garden, fill and rice-paddy soils.',
                'The most widespread arable soils: chernozems in northern Bulgaria, grey-brown forest soils in '
                    + 'the Pre-Balkan and Ludogorie, smolnitsi and cinnamonic forest soils in southern Bulgaria, '
                    + 'alluvial soils in the river valleys.',
                'For farming, soils are gathered into 11 agro-production groups (Yolevski and Hadzhiyanakiev, '
                    + '1976): soils in one group need similar tillage, fertilising and improvement.',
                'Which soil a parcel has is shown on the soil map; more precisely, by a soil survey and an '
                    + 'agrochemical analysis. Each main type has its own topic here.',
            ],
        },
        sources: ['pochvoznanie'],
    },
    {
        id: 'chernozems',
        group: 'bulgarian-soils',
        title: { bg: 'Черноземи', en: 'Chernozems' },
        summary: {
            bg: 'Главната почва на Северна България — дълбока, хумусна, с отлична структура. Слабостите ѝ са '
                + 'сушата и изтощената орница.',
            en: 'Northern Bulgaria\'s main soil — deep, humus-rich, with excellent structure. Its weak points are '
                + 'drought and a worn-out topsoil.',
        },
        points: {
            bg: [
                'По данни на учебника заемат около 21 млн. дка (около 19% от страната) — Дунавската равнина, '
                    + 'Южнодобруджанското и Лудогорското плато; образувани са главно върху льос.',
                'Подтипове: карбонатни (с карбонати близо до повърхността), излужени и деградирани — по-на юг, към '
                    + 'горските почви. Хумусният слой е дълбок — 40–80 см и повече, а хумусът е зрял, свързан с '
                    + 'калций.',
                'Валежите са около 500–600 мм, затова пролетните култури с дълъг сезон често страдат от суша. '
                    + 'Льосовите черноземи пропускат водата бързо и лесно се размиват.',
                'Ограничения: изхабена орница с по-малко хумус, разпрашена структура, водна и ветрова ерозия, '
                    + 'обедняване на храни, недостиг на вода.',
                'Мерки: оборски тор и зелено торене, заораване на всички остатъци, без палене на стърнищата, '
                    + 'многогодишни треви в сеитбообращението, дълбока оран само от време на време (честото '
                    + 'разрохкване изгаря хумуса), противоерозионни мерки, снегозадържане.',
                'Торене: редовно азот и фосфор, умерено калий; физиологично киселите торове не ги вкисляват. При '
                    + 'карбонатните често липсват желязо и цинк — соята и царевицата страдат от цинкова хлороза.',
                'Поливане: най-добре дъждуване, иначе къси бразди с малка струя; каналите се облицоват, защото '
                    + 'льосът се размива. Подходящи за почти всички полски култури, лозя, ябълки, череши, вишни, '
                    + 'кайсии и круши, а при поливане — и за зеленчуци.',
            ],
            en: [
                'According to the textbook they cover about 21 million decares (about 19% of the country) — the '
                    + 'Danubian Plain and the South Dobrudzha and Ludogorie plateaus; formed mainly on loess.',
                'Subtypes: calcareous (carbonates near the surface), leached and degraded — further south, towards '
                    + 'the forest soils. The humus layer is deep — 40–80 cm or more — and the humus mature and '
                    + 'calcium-bound.',
                'Rainfall is about 500–600 mm, so long-season spring crops often suffer drought. Loess chernozems '
                    + 'let water through fast and wash away easily.',
                'Limits: a worn topsoil with less humus, powdery structure, water and wind erosion, nutrient '
                    + 'depletion, too little water.',
                'Remedies: manure and green manure, ploughing in all residues, no stubble burning, perennial '
                    + 'grasses in the rotation, deep ploughing only now and then (frequent loosening burns humus), '
                    + 'erosion control, snow retention.',
                'Fertilising: nitrogen and phosphorus regularly, potassium in moderation; physiologically acid '
                    + 'fertilisers do not acidify them. Calcareous ones often lack iron and zinc — soya and maize '
                    + 'suffer zinc chlorosis.',
                'Irrigation: sprinklers are best, otherwise short furrows with a gentle stream; line the canals, '
                    + 'because loess washes out. Suited to nearly all field crops, vines, apples, cherries, sour '
                    + 'cherries, apricots and pears, and with irrigation to vegetables.',
            ],
        },
        sources: ['pochvoznanie'],
    },
    {
        id: 'smolnitsi',
        group: 'bulgarian-soils',
        title: { bg: 'Смолници', en: 'Smolnitsi (vertisols)' },
        summary: {
            bg: 'Тежки черни глинести почви на Тракия и котловините. Много плодородни, но лепкави, '
                + 'напукващи се и трудни за обработка.',
            en: 'Heavy black clay soils of Thrace and the basins. Very fertile, but sticky, cracking and hard to '
                + 'work.',
        },
        points: {
            bg: [
                'По данни на учебника — около 6 млн. дка (5,5% от страната): Горнотракийската низина, '
                    + 'Тунджанската хълмиста област, Бургаската низина, Софийско, Брезнишко, Радомирско, '
                    + 'Кюстендилско и части от Северозападна България.',
                'Имат най-високия обменен капацитет у нас и около 2–3% хумус. Набъбват при намокряне и се '
                    + 'напукват дълбоко при изсъхване; най-голямо съпротивление при обработка.',
                'Обработват се само при подходяща влажност: основна оран около 25 см и редовни повърхностни '
                    + 'обработки, за да не се напукват бързо.',
                'Структурата се пази с органично торене и сеитбообращение; помагат инертни материали (пясък, '
                    + 'сгурия), а при силно излужените — умерено варуване.',
                'Азотът трудно се измива поради тежкия състав, затова се понасят по-високи азотни норми; редовно '
                    + 'фосфор, умерено калий; може да липсва бор.',
                'Поливането започва, преди почвата да се напука: дъждуване или дълги бразди с бавна струя и '
                    + 'по-дълго време. Около 1 млн. дка в Северозапада се преовлажняват напролет и искат дълбоко '
                    + 'разрохкване, понякога и дренаж.',
                'Подходящи за зърнени, фуражни и окопни култури, в Тракия — за памук и твърда пшеница. По-малко '
                    + 'подходящи за тютюн, захарно цвекло и повечето зеленчуци и овощни; по-леките смолници в '
                    + 'Бургаско — и за лозя.',
            ],
            en: [
                'According to the textbook about 6 million decares (5.5% of the country): the Upper Thracian '
                    + 'Plain, the Tundzha hill country, the Burgas lowland, the Sofia, Breznik, Radomir and '
                    + 'Kyustendil areas and parts of north-western Bulgaria.',
                'They have the highest exchange capacity in Bulgaria and about 2–3% humus. They swell when wet and '
                    + 'crack deeply when dry; the hardest soils to work.',
                'Work them only at the right moisture: main ploughing to about 25 cm and regular shallow '
                    + 'cultivation so they do not crack fast.',
                'Structure is kept with organic fertiliser and rotation; inert material (sand, cinder) helps, and '
                    + 'on strongly leached ones moderate liming.',
                'Nitrogen hardly leaches from such heavy soil, so higher nitrogen rates are tolerated; phosphorus '
                    + 'regularly, potassium in moderation; boron may run short.',
                'Start irrigating before the soil cracks: sprinklers, or long furrows with a slow stream and longer '
                    + 'runs. About 1 million decares in the north-west get waterlogged in spring and need deep '
                    + 'loosening, sometimes drainage.',
                'Suited to cereals, fodder and row crops, in Thrace to cotton and durum wheat. Less suited to '
                    + 'tobacco, sugar beet and most vegetables and fruit; the lighter smolnitsi around Burgas also '
                    + 'to vines.',
            ],
        },
        sources: ['pochvoznanie'],
    },
    {
        id: 'cinnamonic',
        group: 'bulgarian-soils',
        title: { bg: 'Канелени горски почви', en: 'Cinnamonic forest soils' },
        summary: {
            bg: 'Почвите на Южна България под бивши дъбови гори — от карбонатни и плодородни до лесивирани, '
                + 'кисели и ерозирани.',
            en: 'Southern Bulgaria\'s soils under former oak forest — from calcareous and fertile to leached, '
                + 'acid and eroded.',
        },
        points: {
            bg: [
                'Карбонатните и излужените канелени почви са малко — петна в Софийско, Петричко, Пловдивско, '
                    + 'Сливенско и другаде; имат тъмен хумусен слой и високо плодородие.',
                'Най-разпространени са лесивираните канелени горски почви — из цяла Южна България, по '
                    + 'по-високите и наклонени терени. Под орницата имат плътен глинест хоризонт; много площи са '
                    + 'плитки и ерозирани.',
                'Мерки: органично торене и сеитбообращение, обработка при подходяща влажност, противоерозионни '
                    + 'мерки на склоновете.',
                'Орницата се удълбочава постепенно — по 3–4 см годишно, с големи количества оборски тор. Изваден '
                    + 'наведнъж, плътният глинест слой („мъртвицата“) влошава почвата за години.',
                'Лесивираните са кисели: варуване и без физиологично кисели торове; азот и фосфор, умерено калий, '
                    + 'понякога цинк, молибден и бор.',
                'Поливане: най-добре дъждуване; при бразди — дълги, с бавна струя, преди почвата да се напука.',
                'Подходящи за зърнени, бобови, слънчоглед, тютюн, памук на юг; за много сортове лози — за червени '
                    + 'и бели вина, а на ерозираните — за пенливи и десертни; за сливи, круши и орехи.',
            ],
            en: [
                'Calcareous and leached cinnamonic soils are few — patches around Sofia, Petrich, Plovdiv, Sliven '
                    + 'and elsewhere; they have a dark humus layer and high fertility.',
                'The most widespread are the lessivé cinnamonic forest soils — across southern Bulgaria, on '
                    + 'higher and sloping ground. A dense clay horizon lies under the topsoil; much of the area is '
                    + 'shallow and eroded.',
                'Remedies: organic fertiliser and rotation, tillage at the right moisture, erosion control on '
                    + 'slopes.',
                'Deepen the topsoil gradually — 3–4 cm a year, with large amounts of manure. Brought up all at '
                    + 'once, the dense clay layer harms the soil for years.',
                'The lessivé ones are acid: lime them and avoid physiologically acid fertilisers; nitrogen and '
                    + 'phosphorus, potassium in moderation, sometimes zinc, molybdenum and boron.',
                'Irrigation: sprinklers are best; furrows long, with a slow stream, before the soil cracks.',
                'Suited to cereals, pulses, sunflower, tobacco, cotton in the south; to many vine varieties — red '
                    + 'and white wines, and sparkling and dessert wines on eroded ground; to plums, pears and '
                    + 'walnuts.',
            ],
        },
        sources: ['pochvoznanie'],
    },
    {
        id: 'grey-forest',
        group: 'bulgarian-soils',
        title: { bg: 'Сиво-кафяви горски почви', en: 'Grey-brown forest soils' },
        summary: {
            bg: 'Почвите на Предбалкана и Лудогорието — преходът от черноземите към планинските горски почви. '
                + 'По-бедни на хумус и склонни към вкисляване.',
            en: 'The soils of the Pre-Balkan and Ludogorie — the transition from chernozems to mountain forest '
                + 'soils. Poorer in humus and prone to acidifying.',
        },
        points: {
            bg: [
                'Широко разпространени в Северна България — на юг от черноземите до 700–800 м надморска '
                    + 'височина и в Лудогорието. Голяма част е под гори; по данни на учебника се обработват около '
                    + '3,9 млн. дка, от тях около 1,4 млн. дка са ерозирани и плитки.',
                'Тъмносиво-кафявите (по-хумусни) са по-плодородни; лесивираните имат светъл, беден горен слой и '
                    + 'плътен глинест хоризонт отдолу.',
                'Ограничения: малко и влошен хумус, разпрашена орница, водна ерозия, вкисляване от торенето, '
                    + 'недостиг на храни и на влага в някои периоди.',
                'Мерки: угнил оборски тор, компост, зелено торене, заораване на остатъците (без палене), '
                    + 'сеитбообращение, противоерозионни мерки.',
                'Орницата се удълбочава постепенно — по 3–4 см годишно с оборски тор.',
                'Варуване и без физиологично кисели торове; редовно азот и фосфор, умерено калий.',
            ],
            en: [
                'Widespread in northern Bulgaria — south of the chernozems up to 700–800 m altitude, and in '
                    + 'Ludogorie. Much is under forest; according to the textbook about 3.9 million decares are '
                    + 'cultivated, about 1.4 million of them eroded and shallow.',
                'The dark grey-brown (more humus-rich) ones are more fertile; the lessivé ones have a pale, poor '
                    + 'top layer and dense clay beneath.',
                'Limits: little and degraded humus, powdery topsoil, water erosion, acidification from '
                    + 'fertilising, shortage of nutrients and, at times, of moisture.',
                'Remedies: well-rotted manure, compost, green manure, ploughing in residues (no burning), '
                    + 'rotation, erosion control.',
                'Deepen the topsoil gradually — 3–4 cm a year with manure.',
                'Lime them and avoid physiologically acid fertilisers; nitrogen and phosphorus regularly, potassium '
                    + 'in moderation.',
            ],
        },
        sources: ['pochvoznanie'],
    },
    {
        id: 'planosols',
        group: 'bulgarian-soils',
        title: { bg: 'Псевдоподзолисти почви', en: 'Planosols' },
        summary: {
            bg: 'Бедни почви с песъчлив горен слой върху непропусклива глина: напролет са подгизнали, през '
                + 'лятото засъхват.',
            en: 'Poor soils with a sandy top layer over impermeable clay: waterlogged in spring, parched in '
                + 'summer.',
        },
        points: {
            bg: [
                'По данни на учебника — около 4 млн. дка (3,6% от страната): Предбалкана, подножието на Средна '
                    + 'гора и Източна Стара планина, Странджа, Сакар и Дервентските възвишения.',
                'Имат най-рязката разлика в глината между горния и долния слой у нас: глината отдолу задържа '
                    + 'водата отгоре, с оглеяване до около 70 см. Природното им плодородие е много ниско.',
                'Първо се спира преовлажняването. Най-ефикасно е дълбокото разрохкване без обръщане на '
                    + 'пластовете: водата слиза надолу през зимата и се връща капилярно през лятото. При силно '
                    + 'преовлажняване — и закрит тръбен дренаж.',
                'След това: варуване, оборски тор и минерални торове по анализ, сеитбообращение, постепенно '
                    + 'удълбочаване на орницата.',
                'Без мелиорация вървят само невзискателни култури — ръж, овес, детелина. След нея — зърнени, в '
                    + 'Южна България и тютюн, в Предбалкана сливи, касис и малини. Не са за лозя и зеленчуци.',
            ],
            en: [
                'According to the textbook about 4 million decares (3.6% of the country): the Pre-Balkan, the foot '
                    + 'of Sredna Gora and the eastern Balkan range, Strandzha, Sakar and the Dervent hills.',
                'They have the sharpest clay difference between top and lower layer in Bulgaria: the clay below '
                    + 'holds water above it, with gleying to about 70 cm. Their natural fertility is very low.',
                'First stop the waterlogging. Deep loosening without turning the layers works best: water goes down '
                    + 'in winter and rises back by capillarity in summer. Where waterlogging is severe, add tile '
                    + 'drainage.',
                'Then: lime, manure and mineral fertiliser according to the analysis, rotation, gradual deepening '
                    + 'of the topsoil.',
                'Unimproved, only undemanding crops do — rye, oats, clover. Improved — cereals, tobacco in the '
                    + 'south, plums, blackcurrants and raspberries in the Pre-Balkan. Not for vines or vegetables.',
            ],
        },
        sources: ['pochvoznanie'],
    },
    {
        id: 'alluvial',
        group: 'bulgarian-soils',
        title: { bg: 'Алувиални и ливадни почви по реките', en: 'Alluvial and meadow soils along rivers' },
        summary: {
            bg: 'Почвите в заливните тераси на реките — леки и сравнително плодородни, но застрашени от '
                + 'разливи и летни засушавания.',
            en: 'The soils of river floodplains — light and fairly fertile, but at risk from floods and summer '
                + 'drought.',
        },
        points: {
            bg: [
                'Алувиалните почви са млади, на пластове речен нанос край коритата. Алувиално-ливадните са '
                    + 'по-навътре в терасата, с подпочвени води близо до повърхността, повече хумус (2–2,5%) и '
                    + 'глина — по-плодородни.',
                'Пазят се с мерки срещу ерозия в целия водосбор и с диги срещу големите разливи.',
                'Хумусът в обработваемите алувиални почви е малко — нужно е органично торене; редовно азот и '
                    + 'фосфор, умерено калий, според това дали почвата е карбонатна или кисела.',
                'Високите азотни количества тук лесно замърсяват подпочвените води с нитрати.',
                'През лятото изсъхват и се нуждаят от поливане: най-добре дъждуване; при бразди — къси, по-често, '
                    + 'с малки норми, за да не се вдигнат подпочвените води и почвата да не се заблати или засоли. '
                    + 'Каналите се облицоват.',
                'При тези мерки на тях вървят почти всички култури, включително зеленчуци.',
            ],
            en: [
                'Alluvial soils are young, in layers of river sediment beside the channels. Alluvial-meadow soils '
                    + 'lie further into the terrace, with groundwater near the surface, more humus (2–2.5%) and clay '
                    + '— more fertile.',
                'They are protected by erosion control across the whole catchment and by dykes against big floods.',
                'Cultivated alluvial soils hold little humus — organic fertiliser is needed; nitrogen and '
                    + 'phosphorus regularly, potassium in moderation, depending on whether the soil is calcareous '
                    + 'or acid.',
                'High nitrogen amounts here easily pollute groundwater with nitrate.',
                'They dry out in summer and need irrigation: sprinklers are best; furrows short, more often, with '
                    + 'small amounts, so groundwater does not rise and the soil does not waterlog or salt up. Line '
                    + 'the canals.',
                'With these measures nearly every crop does well on them, vegetables included.',
            ],
        },
        sources: ['pochvoznanie'],
    },
    {
        id: 'saline',
        group: 'bulgarian-soils',
        title: { bg: 'Засолени почви: солончаци и солонци', en: 'Saline soils: solonchaks and solonetz' },
        summary: {
            bg: 'Почви с много соли или натрий — малко у нас, но почти безплодни без мелиорация. Лекуват се с '
                + 'дренаж, промиване и гипс.',
            en: 'Soils with a lot of salt or sodium — few in Bulgaria, but nearly barren without reclamation. '
                + 'The cure is drainage, flushing and gypsum.',
        },
        points: {
            bg: [
                'Солончаците имат над 1% лесноразтворими соли в горния слой (над 0,7%, ако солта е сода). У нас '
                    + 'идват от плитки солени подпочвени води: Несебърската и Старооряховската низина, около '
                    + 'Бургаските езера, крайдунавските низини.',
                'Солонците имат над 20% обменен натрий в плътния глинест хоризонт — силно алкални, лепкави и без '
                    + 'структура; главно в Южна България.',
                'Мелиорация на солончаците: дренаж под 2,5–3 м, подравняване и промиване с прясна вода наесен, '
                    + 'по клетки, при нужда повторено; един сезон ориз също промива.',
                'Мелиорация на солонците: дренаж до 2,5–3 м и гипсуване (суров гипс или фосфогипс), после '
                    + 'промиване. Повече — в «Алкални почви и гипсуване».',
                'Първите години — солеустойчиви култури: ечемик, пшеница, овес, сорго, рапица, памук, захарно и '
                    + 'кръмно цвекло, нахут, люцерна, ливадни треви, ориз; обилно оборски тор.',
                'При поливане излишната вода не бива да стига до подпочвените води — иначе засоляването се '
                    + 'връща.',
            ],
            en: [
                'Solonchaks have over 1% soluble salts in the top layer (over 0.7% when the salt is soda). In '
                    + 'Bulgaria they come from shallow salty groundwater: the Nesebar and Staro Oryahovo lowlands, '
                    + 'around the Burgas lakes, the Danube lowlands.',
                'Solonetz soils have over 20% exchangeable sodium in the dense clay horizon — strongly alkaline, '
                    + 'sticky and structureless; mainly in southern Bulgaria.',
                'Reclaiming solonchaks: drainage below 2.5–3 m, levelling and flushing with fresh water in autumn, '
                    + 'in bunded cells, repeated as needed; a season of rice also flushes.',
                'Reclaiming solonetz: drainage to 2.5–3 m and gypsum (raw gypsum or phosphogypsum), then '
                    + 'flushing. More in «Alkaline soils and gypsum».',
                'In the first years — salt-tolerant crops: barley, wheat, oats, sorghum, rapeseed, cotton, sugar '
                    + 'and fodder beet, chickpea, lucerne, meadow grasses, rice; plenty of manure.',
                'When irrigating, surplus water must not reach the groundwater — or the salt comes back.',
            ],
        },
        sources: ['pochvoznanie'],
    },

    // ── Опазване ─────────────────────────────────────────────────────────
    {
        id: 'erosion-bulgaria',
        group: 'protection',
        title: { bg: 'Ерозията: видове, степени, борба', en: 'Erosion: kinds, degrees, control' },
        summary: {
            bg: 'Водата и вятърът отнасят най-ценния, хумусния слой. По данни на учебника у нас средно и силно '
                + 'ерозирани са около 17 млн. дка.',
            en: 'Water and wind carry off the most valuable, humus layer. According to the textbook about 17 '
                + 'million decares in Bulgaria are moderately or severely eroded.',
        },
        points: {
            bg: [
                'Водната ерозия е площна (отмива се тънък слой), струйчеста и ровинна; расте с наклона и '
                    + 'дължината на склона и върху гола почва. Твърде силна поливна струя също ерозира.',
                'Степени: слабо ерозирани — отнесена е малка част от хумусния хоризонт; средно — над половината '
                    + 'му; силно — целият хумусен хоризонт; много силно — до скалата.',
                'Ветровата ерозия у нас засяга най-вече равнините по Дунав и Добруджа рано напролет, при сухо '
                    + 'време и вятър 10–17 м/с; около 30% от обработваемата земя е потенциално застрашена.',
                'Срещу водната ерозия: парцели с дългата страна по хоризонталите, обработка, сеитба и прибиране '
                    + 'по хоризонталите, тревни буферни ивици, растителна покривка през по-голямата част от '
                    + 'годината, обработка без обръщане с остатъци на повърхността, бразди за задържане на оттока.',
                'Срещу вятъра: поясно отглеждане, редове от високостъблени култури срещу вятъра и ветрозащитни '
                    + 'горски пояси напречно на опасните ветрове.',
                'На стръмни терени — тераси: широки за полски култури, тесни за лозя и овощни.',
                'Задължителните правила за покривка и обработка на склонове са в темите «Ерозия и почвена '
                    + 'покривка» и «Склонове и води».',
            ],
            en: [
                'Water erosion is sheet (a thin layer washes off), rill and gully; it grows with slope gradient and '
                    + 'length and on bare soil. Too strong an irrigation stream erodes as well.',
                'Degrees: slightly eroded — a small part of the humus horizon is gone; moderately — over half of '
                    + 'it; severely — the whole humus horizon; very severely — down to rock.',
                'In Bulgaria wind erosion hits mainly the Danube plains and Dobrudzha in early spring, in dry '
                    + 'weather with winds of 10–17 m/s; about 30% of arable land is potentially at risk.',
                'Against water erosion: plots with the long side along the contours, tillage, sowing and harvest '
                    + 'along the contours, grass buffer strips, plant cover for most of the year, non-inversion '
                    + 'tillage leaving residue on the surface, furrows that hold runoff.',
                'Against wind: strip cropping, rows of tall crops across the wind, and shelterbelts planted across '
                    + 'the damaging winds.',
                'On steep ground — terraces: wide ones for field crops, narrow ones for vines and orchards.',
                'The mandatory rules on cover and tillage on slopes are in the topics «Erosion and soil cover» and '
                    + '«Slopes and water».',
            ],
        },
        sources: ['pochvoznanie'],
    },
    {
        id: 'contamination',
        group: 'protection',
        title: { bg: 'Замърсяване на почвата', en: 'Soil contamination' },
        summary: {
            bg: 'Тежки метали, киселинни дъждове, пластмаса и прекомерно торене замърсяват почвата. Част от '
                + 'вредите се смекчават, другаде трябва друга култура.',
            en: 'Heavy metals, acid rain, plastic and over-fertilising contaminate soil. Some damage can be '
                + 'eased; elsewhere a different crop is needed.',
        },
        points: {
            bg: [
                'Тежките метали — олово, кадмий, мед, цинк, арсен, живак — идват от рудодобива, металургията и '
                    + 'отпадъчните води; учебникът сочи замърсени площи около Пловдив, Кърджали и Средногорието. '
                    + 'През растенията те минават в животните и хората.',
                'По данни на учебника около 3 млн. дка у нас са вкислени от киселинни дъждове и кисели азотни '
                    + 'торове, а около 300 хил. дка са замърсени.',
                'Кадмий и флуор могат да дойдат и с фосфорните торове, нитратите — с прекомерното азотно торене.',
                'При слабо замърсяване с тежки метали варуването ги свързва. При силно — само технически култури '
                    + '(лен, коноп, памук) или култури за семе, а най-замърсените места се залесяват или в тях се '
                    + 'садят растения, които извличат металите.',
                'Пластмасовите опаковки от торове и препарати се събират, не се заорават.',
                'Азотът се дозира по анализ, за да не стигат нитрати до водите (виж «Азотни торове»), а '
                    + 'препаратите се ползват само по етикета.',
            ],
            en: [
                'Heavy metals — lead, cadmium, copper, zinc, arsenic, mercury — come from mining, metal works and '
                    + 'wastewater; the textbook names contaminated land around Plovdiv, Kardzhali and Srednogorie. '
                    + 'Through crops they pass into animals and people.',
                'According to the textbook about 3 million decares in Bulgaria are acidified by acid rain and acid '
                    + 'nitrogen fertilisers, and about 300,000 decares are contaminated.',
                'Cadmium and fluorine can also come with phosphate fertilisers; nitrate with excessive nitrogen.',
                'Where heavy-metal contamination is light, liming binds the metals. Where heavy — only industrial '
                    + 'crops (flax, hemp, cotton) or seed crops, and the worst spots are afforested or planted with '
                    + 'plants that draw the metals out.',
                'Plastic bags from fertilisers and products are collected, never ploughed in.',
                'Nitrogen is set from the analysis so nitrate does not reach water (see «Nitrogen fertilisers»), '
                    + 'and products are used only as their label says.',
            ],
        },
        sources: ['pochvoznanie'],
    },

    // ── Оценка на земята ─────────────────────────────────────────────────
    {
        id: 'bonitet',
        group: 'valuation',
        title: { bg: 'Бонитет и категория на земята', en: 'Soil rating (bonitet) and land category' },
        summary: {
            bg: 'Бонитетът сравнява почвите по продуктивност за дадена култура в балове от 0 до 100. На него '
                + 'стъпват категорията и кадастралната оценка на земята.',
            en: 'The bonitet rating compares soils by productivity for a given crop, on a scale of 0 to 100. '
                + 'Land category and cadastral valuation rest on it.',
        },
        points: {
            bg: [
                'Почвата се оценява по седем показателя: физична глина, дебелина на хумусния хоризонт, дебелина '
                    + 'на профила, текстурен коефициент, pH, ниво на подпочвените води и хумус. За всеки има бал от '
                    + '0 до 100 по таблици за съответната култура.',
                'Средният бал се коригира с коефициенти за климата (влага и топлина) и за каменистост, ерозия, '
                    + 'засоляване, заблатяване и напояване — така се получава полското бонитетно число.',
                'По бала земите са в 10 класа (по 10 бала) и в групи: много добри (над 80), добри (60–80), средни '
                    + '(40–60), лоши (20–40) и непригодни (под 20).',
                'Кадастърът на земеделските земи за всяко землище събира почвената карта, агропроизводствените '
                    + 'групи, бонитета по култури, икономическата и паричната оценка, кадастралната книга и карта.',
                'Тази оценка служи за цената и наема на земята, за данъците и за това кои площи имат нужда от '
                    + 'мелиорации.',
                'Категорията на конкретен парцел е в документите на общинската служба по земеделие и в '
                    + 'кадастъра.',
            ],
            en: [
                'The soil is scored on seven indicators: physical clay, humus horizon depth, profile depth, texture '
                    + 'ratio, pH, groundwater level and humus. Each gets 0–100 points from tables for the crop in '
                    + 'question.',
                'The average is corrected by factors for climate (moisture and warmth) and for stoniness, erosion, '
                    + 'salinity, waterlogging and irrigation — giving the field bonitet number.',
                'By score, land falls into 10 classes (10 points each) and groups: very good (over 80), good '
                    + '(60–80), medium (40–60), poor (20–40) and unsuitable (under 20).',
                'The agricultural land cadastre for each village area gathers the soil map, the agro-production '
                    + 'groups, the rating by crop, the economic and money valuation, and the cadastral register and '
                    + 'map.',
                'This valuation feeds land prices and rents, taxes, and which areas need improvement works.',
                'A particular parcel\'s category is in the municipal agriculture office\'s documents and the '
                    + 'cadastre.',
            ],
        },
        sources: ['pochvoznanie'],
    },
];
