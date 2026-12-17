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
