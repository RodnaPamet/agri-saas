/**
 * The windows that were held back until a second Bulgarian source spoke
 * (RodnaPamet/agrent-ios#641), after the last search of 2026-12-28.
 *
 * Two halves. What a source confirmed is in the calendar with its sources; what
 * none confirmed was left out for good by the owner, and must not come back
 * from the technology card alone. The search itself, with the figures and the
 * places looked in, is in
 * `docs/implementation-notes/2026-12-28-agro-calendar-last-search.md`.
 */
import { CALENDAR } from '@/lib/agro/calendar/load';

const windows = new Map(
    CALENDAR.crops.flatMap((c) => c.windows.map((w) => [w.id, w] as const)),
);
const cropsByKey = new Map(CALENDAR.crops.map((c) => [c.key, c] as const));

/** Any citation of МЗХ's weekly «Оперативен анализ», and never the card. */
const isBulletin = (source: string) => source.startsWith('mzh-oa-');

describe('what the last search confirmed', () => {
    it.each([
        // [window id, from, to, the card is cited too because it agrees in part]
        ['watermelon.plant', '05-01', '05-30', true],
        ['watermelon.harvest', '07-10', '08-30', true],
        ['melon.plant', '05-01', '05-30', true],
        ['melon.harvest', '07-10', '08-30', true],
        ['raspberry.harvest', '06-20', '09-30', true],
        // The card has these in May and June, which the bulletins contradict
        // outright, so it is not cited for them.
        ['pea.harvest', '06-25', '08-20', false],
        ['lentil.harvest', '07-10', '08-25', false],
    ])('%s is %s – %s, resting on two bulletins or more', (id, from, to, withCard) => {
        const w = windows.get(id);
        expect(w).toBeDefined();
        expect([w?.from, w?.to, w?.region]).toEqual([from, to, 'both']);

        const cited = [w!.cite, ...(w!.alsoCite ?? [])].map((c) => c.source);
        // One bulletin shows one date. A window needs its beginning and its end.
        expect(new Set(cited.filter(isBulletin)).size).toBeGreaterThanOrEqual(2);
        expect(cited.some((s) => s.startsWith('mzh-tk-'))).toBe(withCard);
    });

    it.each(['watermelon.plant', 'melon.plant'])('%s tells the reader the card has April too', (id) => {
        // One page of the card gives April for the machine and May for the
        // hands. Quoting only the row that agrees would hide the other.
        const note = windows.get(id)?.note;
        expect(note?.bg).toMatch(/1–30 април.*1–30 май/);
        expect(note?.en).toMatch(/1–30 April.*1–30 May/);
    });
});

describe('what no source confirmed stays out', () => {
    it.each(['chestnut', 'broad-bean', 'vetch'])('%s has no harvest window', (key) => {
        const crop = cropsByKey.get(key);
        // The crop itself is there: without this the filter below would be
        // empty for a renamed key too.
        expect(crop).toBeDefined();
        expect(crop?.windows.filter((w) => w.kind === 'harvest')).toEqual([]);
    });

    it('chickpea, lupin and green beans are not in the calendar at all', () => {
        const named = CALENDAR.crops
            .filter((c) => /нахут|лупин|зелен фасул/i.test(c.name.bg))
            .map((c) => c.key);
        expect(named).toEqual([]);
        // The same reading of the names does find a crop that is there.
        expect(CALENDAR.crops.some((c) => /зелен грах/i.test(c.name.bg))).toBe(true);
    });
});
