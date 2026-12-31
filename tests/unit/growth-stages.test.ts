/** The growth stages of a crop, as chosen, said and stored (#4123). */
import { growthStagesOf, stageLabelsOf, stageSaid } from '@/lib/agro/growth-stages';
import { CROP_VALUES } from '@/lib/agriculture/crop-options';

const EVERY = [...CROP_VALUES, 'Пшеница - мека', 'Ръж', 'Картофи', 'Лозя - винени', 'Ябълки', 'Череши', 'Домати', 'Захарно цвекло', 'Лавандула', 'Нещо друго'];

it('every list goes forward through the scale and fits the column', () => {
    for (const crop of EVERY) {
        const stages = growthStagesOf(crop);
        expect(stages.length).toBeGreaterThan(5);
        for (const one of stages) expect(one.from <= one.to && one.from >= 0 && one.to <= 99).toBe(true);
        for (let i = 1; i < stages.length; i++) expect([crop, stages[i].from > stages[i - 1].to]).toEqual([crop, true]);
        expect(new Set(stageLabelsOf(crop)).size).toBe(stages.length);
        for (const label of stageLabelsOf(crop)) expect(label.length).toBeLessThanOrEqual(64);
    }
});

it('a crop has its own stages, by the name of the catalogue or of an import', () => {
    expect(stageLabelsOf('Wheat')).toContain('Братене (BBCH 21–29)');
    expect(stageLabelsOf('Пшеница - мека')).toEqual(stageLabelsOf('Wheat'));
    expect(stageLabelsOf('Maize')).toContain('Изметляване (BBCH 51–59)');
    expect(stageLabelsOf('Maize').join()).not.toContain('Братене');
    expect(stageLabelsOf('Canola')).toContain('Жълт бутон (BBCH 59)');
    expect(stageLabelsOf('Лозя - винени')).toContain('Грахово зърно (BBCH 75)');
    // Not one of the lists: the scale's own stages, and never none.
    expect(stageLabelsOf('Лавандула')).toEqual(stageLabelsOf(null));
});

it.each([
    ['Wheat', 'братене', 'Братене (BBCH 21–29)'],
    ['Wheat', 'във фаза братене', 'Братене (BBCH 21–29)'],
    ['Wheat', 'фенофаза вретенене', 'Вретенене (BBCH 30–36)'],
    ['Wheat', 'Братене (BBCH 21–29)', 'Братене (BBCH 21–29)'],
    ['Wheat', 'млечна зрелост', 'Млечна зрялост (BBCH 71–77)'],
    ['Maize', 'пълен цъфтеж', 'Цъфтеж (BBCH 61–69)'],
    // A code of their own is kept, and named.
    ['Wheat', 'BBCH 25', 'Братене (BBCH 25)'],
    ['Wheat', '31-32', 'Вретенене (BBCH 31–32)'],
    ['Wheat', 'ВВСН 25', 'ВВСН 25'],
    ['Wheat', 'BBCH 29-31', 'BBCH 29–31'],
    ['Wheat', 'BBCH 5', 'Преди поникване (BBCH 05)'],
    // What is not one stage of this crop stays as said.
    ['Maize', 'братене', 'братене'],
    ['Ябълки', 'бутон', 'бутон'],
    ['Wheat', '3-ти лист', '3-ти лист'],
    ['Wheat', 'зрялост', 'зрялост'],
])('%s, «%s» is written «%s»', (crop, said, written) => expect(stageSaid(crop, said)).toBe(written));
