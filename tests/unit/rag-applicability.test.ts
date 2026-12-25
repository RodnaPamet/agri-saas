/**
 * What a question is about, and which tagged passages may answer it (A4.1).
 * Two tables per reader: what must be recognised, and what must not. A false
 * match here removes right passages from every answer, so the second table
 * matters as much as the first.
 */
import { readFileSync } from 'fs';
import path from 'path';
import {
    cropsNamedIn,
    oblastsNamedIn,
    readCropTag,
    regionTagApplies,
    stagesNamedIn,
} from '@/app-layer/ai/rag/applicability';
import { GLOBAL_CORPUS } from '../../scripts/rag/corpus';

describe('cropsNamedIn', () => {
    it.each([
        ['Кога да засея пшеницата?', ['wheat']],
        ['Пшенични класове с петна', ['wheat']],
        ['Болести по ечемика в зимата', ['barley']],
        ['Ечемичена слама', ['barley']],
        ['Царевичният молец', ['maize']],
        ['When is maize ready?', ['maize']],
        ['Is my corn ready?', ['maize']],
        ['СЛЪНЧОГЛЕДЪТ клюма', ['sunflower']],
        ['kak da seq pshenica', ['wheat']],
        ['Рапицата измръзна', ['rapeseed']],
        ['Oilseed rape after frost', ['rapeseed']],
        ['Ръжта полегна', ['rye']],
        ['Соята няма бобчета', ['soybean']],
        ['Мана по лозята', ['vines']],
        ['Мога ли да сея слънчоглед след царевица?', ['maize', 'sunflower']],
        ['Див овес в пшеницата', ['wheat']],
        ['Памукова нощенка по царевицата', ['maize']],
        ['wheat aphids in spring', ['wheat']], // the crop, not a species name
        ['Въшки по памука', ['cotton']],
        ['Царевичен стъблопробивач', ['maize']],
        // Everyday words and plurals (2026-12-25): each one lost its passages.
        ['Кога да сея жито след слънчоглед?', ['wheat', 'sunflower']],
        ['Житото пожълтя', ['wheat']],
        ['koga da seq jito sled slanchogled', ['wheat', 'sunflower']],
        ['Кукурузът изсъхна, а пшеницата не', ['maize', 'wheat']],
        ['Сортове ечемици', ['barley']],
        ['Мана по лозите', ['vines']],
        ['Pruning vines', ['vines']],
        ['Полегнали ръжи', ['rye']],
        // The cereals beside another crop; the other groups stay as they were.
        ['Кога се сеят житата след слънчоглед?', ['sunflower', 'wheat', 'barley', 'maize', 'oats', 'rye', 'triticale', 'rice']],
        ['Пшеница след бобови култури', ['wheat']],
    ])('%s', (question, crops) => {
        expect(cropsNamedIn(question).sort()).toEqual([...crops].sort());
    });

    it.each([
        ['Как да разпозная ръжда по листата?'], // rust, not rye
        ['Проверих в corner-а на полето'],
        ['Колко влага трябва да има зърното?'],
        ['Как да се боря с див овес?'], // the weed
        ['wild oats control'],
        // Pests named after one crop and found on others.
        ['Как да се боря с памуковата нощенка?'],
        ['Памукова листна въшка – кога да пръскам?'],
        ['cotton bollworm threshold'],
        ['bird cherry-oat aphid'],
        ['Сив царевичен хоботник'],
        ['Оризова гъгрица в склада'],
        ['Тютюнев трипс'],
        ['Какво показва NDVI?'],
        ['Какво е основата за решение?'],
        // Near misses of the words above, and a group with no crop beside it.
        ['Кои животни пасат стърнище?'],
        ['Житейски съвет за млад фермер'],
        ['Къде е лозунгът на кооператива?'],
        ['Is this advice viable?'],
        ['Болести по житните култури'],
        ['Кога се сеят житата?'],
    ])('names no crop: %s', (question) => {
        expect(cropsNamedIn(question)).toEqual([]);
    });
});

describe('readCropTag', () => {
    const ask = (question: string, tag: string) => readCropTag(tag, cropsNamedIn(question), question);
    it.each([
        ['ръжда по пшеницата', 'Wheat', 'asked'],
        ['ръжда по пшеницата', 'пшеница', 'asked'],
        ['ръжда по пшеницата', 'Житни', 'asked'],
        ['ръжда по пшеницата', 'Всички култури', 'asked'],
        ['сорт Енола, пшеница', 'Енола', 'asked'],
        ['ръжда по царевицата', 'Wheat', 'other'],
        ['ръжда по пшеницата', 'Маслодайни', 'other'],
        ['слънчоглед', 'Oilseed rape', 'other'],
        ['ръжда по пшеницата', 'Памук', 'other'],
        // Groups of crops.
        ['торене на пшеница', 'Есенници', 'asked'],
        ['торене на пшеница', 'Зимни култури', 'asked'],
        ['торене на рапица', 'Есенни', 'asked'],
        ['торене на царевица', 'Есенници', 'other'],
        ['торене на пшеница', 'winter crops', 'asked'],
        ['торене на царевица', 'Пролетни култури', 'asked'],
        ['торене на рапица', 'Пролетници', 'other'],
        ['царевица', 'Окопни', 'asked'],
        ['торене на пшеница', 'Окопни', 'other'],
        ['торене на пшеница', 'Полски култури', 'asked'],
        ['царевица', 'Field crops', 'asked'],
        ['мана по лозята', 'Полски култури', 'other'],
        ['царевица', 'Фуражни', 'asked'],
        ['царевица', 'Фуражни култури', 'asked'],
        ['слънчоглед', 'Фуражни', 'other'],
        ['домати', 'Зеленчуци', 'asked'],
        ['ръжда по пшеницата', 'Зеленчуци', 'other'],
        // A season or a use beside a crop does not widen it.
        ['торене на ечемик', 'Зимна пшеница', 'other'],
        ['торене на ечемик', 'Winter wheat', 'other'],
        ['торене на ечемик', 'Фуражна царевица', 'other'],
        // Another crop we hold no words for.
        ['ръжда по пшеницата', 'Ябълки', 'other'],
        ['ръжда по пшеницата', 'Захарно цвекло', 'other'],
        ['слънчоглед', 'Маслодайна роза', 'other'],
        ['пшеница след фасул', 'Фасул', 'asked'],
        // Unknown to us: a variety, a topic. It used to keep the article out of
        // every question naming a crop, and nothing told the farm.
        ['ръжда по пшеницата', 'Енола', 'unknown'],
        ['ръжда по пшеницата', 'Растителна защита', 'unknown'],
        ['ръжда по пшеницата', 'Жито', 'asked'],
        ['ръжда по пшеницата', 'Жита', 'asked'],
        ['мана по слънчогледа', 'Жито', 'other'],
        ['мана по слънчогледа', 'Жита', 'other'],
        ['мана по лозата', 'Лози', 'asked'],
        ['downy mildew on grapes', 'Vines', 'asked'],
        ['ръжда по пшеницата', 'Лози', 'other'],
        ['ръжда по пшеницата', 'Ечемици', 'other'],
        ['ръжда по пшеницата', 'Животни', 'unknown'],
    ])('%s / %s → %s', (question, tag, reading) => {
        expect(ask(question, tag)).toBe(reading);
    });
});

describe('stagesNamedIn', () => {
    it.each([
        ['Какво е BBCH 39?', [{ min: 39, max: 39 }]],
        ['от BBCH 30 до 39', [{ min: 30, max: 39 }]],
        ['BBCH 0–9', [{ min: 0, max: 9 }]],
        ['пшеницата е на фаза 39', [{ min: 39, max: 39 }]],
        ['във фазите от 80 до 89', [{ min: 80, max: 89 }]],
        ['at growth stage 65', [{ min: 65, max: 65 }]],
        ['BBCH 30 или 39', [{ min: 30, max: 39 }]],
        ['BBCH 39, 5 л вода', [{ min: 39, max: 39 }]],
        // A list is every stage in it, not the first.
        ['BBCH 31, 39 и 59', [{ min: 31, max: 31 }, { min: 39, max: 39 }, { min: 59, max: 59 }]],
        ['BBCH 31/39', [{ min: 31, max: 31 }, { min: 39, max: 39 }]],
        ['BBCH 31-32, 39-49', [{ min: 31, max: 32 }, { min: 39, max: 49 }]],
        ['във фаза 30, 31 или 32 на пшеницата', [{ min: 30, max: 30 }, { min: 31, max: 31 }, { min: 32, max: 32 }]],
        ['BBCH 39, 15 л вода', [{ min: 39, max: 39 }]],
        ['BBCH 39, 10-12 листа', [{ min: 39, max: 39 }]],
        ['BBCH 39, 2026 г.', [{ min: 39, max: 39 }]],
        ['ББЧ 61 и после BBCH 85', [{ min: 61, max: 61 }, { min: 85, max: 85 }]],
    ])('%s', (question, ranges) => {
        expect(stagesNamedIn(question)).toEqual(ranges);
    });
    it.each([
        ['фаза 3-ти лист'],
        ['във фаза 4-6 лист'],
        ['фаза 10 листа'],
        ['фаза 50% цъфтеж'],
        // The first number of a count is not a stage either.
        ['Царевицата е във фаза 10-12 лист'],
        ['BBCH 12-14 листа'],
        ['фаза 10 до 12 лист'],
        ['фаза 10 и 12 лист'],
        ['фаза 12 същински листа'],
        ['фаза 20 см'],
        ['фаза 30-40 см височина'],
        ['в стадий 10-15 дни след поникване'],
        ['фаза 10-150 дни'],
        ['stage 10-15 days after emergence'],
        ['Преди 39 дни пръсках'],
        ['фаза 2024'],
    ])('no stage: %s', (question) => {
        expect(stagesNamedIn(question)).toEqual([]);
    });
});

describe('regions', () => {
    it('reads an oblast by its Bulgarian or English name', () => {
        expect(oblastsNamedIn('Кога се сее в област Добрич?')).toEqual(['BG-08']);
        expect(oblastsNamedIn('sowing dates in Stara Zagora')).toEqual(['BG-24']);
        expect(oblastsNamedIn('Кога се сее на добра почва?')).toEqual([]);
    });
    it('keeps out only a tag that plainly names another oblast', () => {
        const asked = oblastsNamedIn('Добрич');
        expect(regionTagApplies('Добрич', asked)).toBe(true);
        expect(regionTagApplies('Добруджа', asked)).toBe(true);
        expect(regionTagApplies('Хасково', asked)).toBe(false);
    });
});

describe('the reviewed questions', () => {
    // A recogniser that dropped a labelled passage would lower recall for good:
    // the filter runs before ranking. Every labelled passage must stay eligible.
    it.each(['retrieval-recall', 'retrieval-recall-holdout', 'retrieval-english', 'retrieval-fresh-holdout'])('%s keeps every labelled passage', (name) => {
        const file = path.join(__dirname, `../../scripts/ai/eval/datasets/${name}.json`);
        const { cases } = JSON.parse(readFileSync(file, 'utf8')) as {
            cases: Array<{ id: string; question: string; relevantRefs: string[] }>;
        };
        const byRef = new Map(GLOBAL_CORPUS.map((p) => [p.sourceRef, p]));
        const lost: string[] = [];
        let narrowed = 0;
        for (const c of cases) {
            const crops = cropsNamedIn(c.question);
            const stages = stagesNamedIn(c.question);
            if (crops.length > 0) narrowed += 1;
            for (const ref of c.relevantRefs) {
                const p = byRef.get(ref)!;
                const cropOk =
                    crops.length === 0 ||
                    !p.cropTags?.length ||
                    p.cropTags.some((tag) => readCropTag(tag, crops, c.question) === 'asked');
                const stageOk =
                    stages.length === 0 ||
                    p.bbchStageMin == null ||
                    stages.some((s) => p.bbchStageMin! <= s.max && p.bbchStageMax! >= s.min);
                if (!cropOk || !stageOk) lost.push(`${c.id}: ${ref}`);
            }
        }
        expect(lost).toEqual([]);
        // Not an empty check: most of the questions really are narrowed.
        expect(narrowed).toBeGreaterThan(cases.length / 2);
    });
});

it('a rotation question in everyday words keeps the passages of both crops', () => {
    const kept = (question: string) => {
        const crops = cropsNamedIn(question);
        return GLOBAL_CORPUS.filter((p) => !p.cropTags?.length || p.cropTags.some((tag) => readCropTag(tag, crops, question) === 'asked')).length;
    };
    expect(kept('Кога да сея жито след слънчоглед?')).toBe(kept('Кога да сея пшеница след слънчоглед?'));
    expect(kept('Кога да сея слънчоглед?')).toBeLessThan(kept('Кога да сея жито след слънчоглед?'));
});

it('stays fast on text built to make the patterns backtrack', () => {
    const started = Date.now();
    for (const text of ['фаза '.repeat(4000), `bbch${' '.repeat(20000)}x`, 'див '.repeat(5000), `фаз${'а'.repeat(20000)}`,
        `bbch 31${', 39'.repeat(5000)}`, `bbch 31${' '.repeat(20000)}`, `bbch 31, ${' '.repeat(20000)}39x`, 'житни '.repeat(4000), 'бобови пшеница '.repeat(2000)]) {
        stagesNamedIn(text);
        cropsNamedIn(text);
        oblastsNamedIn(text);
    }
    expect(Date.now() - started).toBeLessThan(3000);
});
