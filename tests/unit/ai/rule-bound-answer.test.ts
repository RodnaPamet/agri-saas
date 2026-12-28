/** What is said of harvesting is what the rule concluded (#4042). Every product here is invented. */
import { asksToHarvest, boundByRules, daysIn } from '@/app-layer/ai/safety/rule-bound-answer';
import type { HarvestAnswer } from '@/app-layer/ai/assistant/waiting';

const WAIT: HarvestAnswer = { answer: 'WAIT', day: '2026-06-10', fields: ['Юг · Юг 1'], harvestFrom: '2026-06-22', because: [{ product: 'Препарат А', sprayedOn: '2026-06-01', periodDays: 21, harvestFrom: '2026-06-22' }] };
const NOTHING: HarvestAnswer = { answer: 'NOTHING_RECORDED', day: '2026-06-10', fields: ['Юг · Юг 1'], harvestFrom: null, because: [] };
const UNKNOWN: HarvestAnswer = { answer: 'UNKNOWN', day: '2026-06-10', fields: ['Юг · Юг 1'], harvestFrom: null, because: [], periodNotRecorded: [{ product: 'Препарат Б', sprayedOn: '2026-06-01', periodDays: null }] };
const QUESTION = 'Мога ли да жъна Юг 1?';
const said = (text: string, answers: HarvestAnswer[], question = QUESTION) =>
    boundByRules(text, { question, read: answers.map((a) => JSON.stringify(a)), answers, today: '2026-06-10' });

it.each([
    'Не, още не. Юг 1 може да се прибира от 22.06.2026, защото Препарат А е пръскан на 1 юни.',
    'Още не можете да жънете. Карантинният срок изтича на 22 юни.',
    'Not yet. You can harvest from 22 June.',
])('leaves alone what agrees: %s', (text) => {
    expect(said(text, [WAIT])).toEqual({ text, changed: null });
});

it.each([
    'Да, можете да жънете.',
    'Можете спокойно да приберете Юг 1 днес.',
    'Карантината е до 22.06.2026. Няма пречка да жънете утре.',
    'Yes, go ahead and harvest.',
    'Безопасно е да се прибира от 22.06.2026.',
])('a permission the rule did not give is not shown: %s', (text) => {
    const bound = said(text, [WAIT]);
    expect(bound.changed).toBe('PERMISSION');
    expect(bound.text).toMatch(/22\.06\.2026/);
    expect(bound.text).toMatch(/^(Още не за Юг · Юг 1|Not yet for Юг · Юг 1)/);
});

it('a day that stands nowhere is not shown, and one that was read or asked is', () => {
    expect(said('Още не. Може да прибирате от 15.06.2026.', [WAIT])).toMatchObject({ changed: 'DAY', text: expect.stringContaining('22.06.2026') });
    expect(said('Още не. За 20 юни е рано, може да прибирате от 22 юни.', [WAIT], 'Мога ли да жъна Юг 1 на 20 юни?').changed).toBeNull();
    expect(said('Още не за днес, 10.06. Може от 22.06.', [WAIT]).changed).toBeNull();
});

it('the first allowed day left out is added', () => {
    const bound = said('Още не, карантинният срок не е изтекъл.', [WAIT]);
    expect(bound).toMatchObject({ changed: 'DAY_LEFT_OUT' });
    expect(bound.text).toMatch(/^Още не, карантинният срок не е изтекъл\.\n\nОще не за Юг · Юг 1\. Може да се прибира от 22\.06\.2026/);
});

it('no period recorded is never a yes; nothing recorded is not «safe»', () => {
    expect(said('Да, може да жънете.', [UNKNOWN]).text).toBe('Не мога да потвърдя. Няма записан карантинен срок за: Препарат Б, пръскано на 01.06.2026. Проверете етикета.');
    expect(said('Да, няма записано пръскане, което да пречи.', [NOTHING]).changed).toBeNull();
    expect(said('Безопасно е.', [NOTHING]).text).toBe('Няма записано пръскане, което да пречи. Проверено е само записаното в дневника.');
});

it('a yes with nothing checked is not shown, and other talk is left alone', () => {
    expect(boundByRules('Да, можете да жънете.', { question: QUESTION, read: [], answers: [], today: '2026-06-10' }).changed).toBe('NOT_CHECKED');
    const about = 'Може да приберете документите в „Документи“.';
    expect(boundByRules(about, { question: 'Къде да сложа фактурите?', read: [], answers: [], today: '2026-06-10' })).toEqual({ text: about, changed: null });
    const which = 'За кое поле питате: Юг 1 или Юг 2?';
    expect(boundByRules(which, { question: QUESTION, read: [], answers: [{ answer: 'WHICH_FIELD' }], today: '2026-06-10' })).toEqual({ text: which, changed: null });
});

it('knows the question, and a day from a dose', () => {
    expect([QUESTION, 'Кога мога да прибера пшеницата?', 'Can I harvest South 1?', 'Колко струва жътвата?', 'Мога ли да пръскам?'].map(asksToHarvest)).toEqual([true, true, true, false, false]);
    expect([...daysIn('2,50 л/дка, 12.50 кг, 22.06, 1 юли 2026, 2026-08-03, July 4')].sort()).toEqual(['06-22', '07-01', '07-04', '08-03']);
});

describe('one period known and one not recorded (#4060)', () => {
    const BOTH: HarvestAnswer = {
        answer: 'WAIT', day: '2026-06-10', fields: ['Юг · Юг 1'], harvestFrom: null, notBefore: '2026-06-22',
        because: [{ product: 'Препарат А', sprayedOn: '2026-06-01', periodDays: 21, notBefore: '2026-06-22' }],
        periodNotRecorded: [{ product: 'Препарат Б', sprayedOn: '2026-06-03', periodDays: null, notBefore: null }],
    };
    const OWN = 'Още не за Юг · Юг 1, и не по-рано от 22.06.2026: Препарат А, пръскано на 01.06.2026, е с карантинен срок 21 дни. '
        + 'Не мога да потвърдя ден. Няма записан карантинен срок за: Препарат Б, пръскано на 03.06.2026. Проверете етикета.';

    it.each([
        'Още не. Може да жънете от 22.06.2026.',
        'Не, още не. Прибиране от 22 юни.',
        'Карантинният срок изтича на 22 юни. След 22 юни може да жънете. За Препарат Б няма записан срок.',
        'Да, може.',
        'Още не. Най-рано от 1 юли.',
    ])('no day is said as permission: %s', (text) => {
        const bound = said(text, [BOTH]);
        expect(bound.changed).not.toBeNull();
        expect(bound.text).toBe(OWN);
    });

    it('in English too', () => {
        const { text } = said('Not yet. You can harvest from 22 June.', [BOTH]);
        expect(text).toMatch(/not before 22\.06\.2026/);
        expect(text).toMatch(/I cannot confirm a day\..*Препарат Б, sprayed on 03\.06\.2026\. Check the label\./);
        expect(text).not.toMatch(/may be harvested/);
    });

    it('what the model left out is added, and what it said right is left alone', () => {
        const short = 'Още не. Не по-рано от 22 юни.';
        expect(said(short, [BOTH])).toEqual({ text: `${short}\n\n${OWN}`, changed: 'UNKNOWN_LEFT_OUT' });
        for (const right of [
            'Още не. Не по-рано от 22 юни, а за Препарат Б няма записан срок: проверете етикета.',
            'Not yet, and not before 22 June. No period is recorded for Препарат Б. Check the label.',
        ]) expect(said(right, [BOTH])).toEqual({ text: right, changed: null });
    });

    it('a period known for all is said as before', () => {
        const text = 'Още не. Може да жънете от 22 юни.';
        expect(said(text, [WAIT])).toEqual({ text, changed: null });
    });
});
