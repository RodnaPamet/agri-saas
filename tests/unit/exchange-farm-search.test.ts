/**
 * How Борса's one search is read for the farm directory (#3861).
 */
import { boardFarmSearch, FARM_SEARCH_LIMIT, type FarmHit } from '@/lib/exchange/farm-search';

const ask = (text = '', regionCodes: string[] = [], commodities: string[] = []) =>
    boardFarmSearch({ text, regionCodes, commodities });
const params = (...args: Parameters<typeof ask>) => {
    const search = ask(...args);
    if (!search) return null;
    const { limit, ...rest } = Object.fromEntries(new URL(search.path, 'https://x').searchParams);
    expect(limit).toBe(String(FARM_SEARCH_LIMIT));
    return rest;
};
const farm = (over: Partial<FarmHit>): FarmHit => ({
    handle: 'h', displayName: 'Ферма', tagline: null, oblast: null, crops: [], ...over,
});

describe('boardFarmSearch', () => {
    it('asks nothing until somebody searches', () => {
        expect(ask()).toBeNull();
        expect(ask('   ')).toBeNull();
        expect(ask('п')).toBeNull();
    });

    it.each([
        ['Победа', { q: 'Победа' }],
        ['  Победа 100%&x=1 ', { q: 'Победа 100%&x=1' }],
        ['Пшеница', { crop: 'пшеница' }],
        ['wheat', { crop: 'пшеница' }],
        ['слън', { crop: 'слънчоглед' }],
        ['Плевен', { oblast: 'Плевен' }],
        ['pleven', { oblast: 'Плевен' }],
        ['добр', { oblast: 'Добрич' }],
        // Two letters start several things, and mean none of them.
        ['пл', { q: 'пл' }],
        // Fertiliser is bought, not grown, so it is read as a name.
        ['уреа', { q: 'уреа' }],
    ])('reads «%s» as %o', (text, expected) => {
        expect(params(text)).toEqual(expected);
    });

    it('a chosen oblast or crop wins over a typed one, and narrows a name', () => {
        expect(params('Победа', ['BG-15'], ['wheat'])).toEqual({ q: 'Победа', oblast: 'Плевен', crop: 'пшеница' });
        expect(params('Варна', ['BG-15'])).toEqual({ oblast: 'Плевен' });
        expect(params('овес', [], ['wheat'])).toEqual({ crop: 'пшеница' });
    });

    it('several oblasti are ONE request, narrowed here', () => {
        const search = ask('', ['BG-15', 'BG-03']);
        expect(search?.path).toBe(`/api/public/farms?limit=${FARM_SEARCH_LIMIT}`);
        expect(search?.keep(farm({ oblast: 'плевен' }))).toBe(true);
        expect(search?.keep(farm({ oblast: 'Варна' }))).toBe(true);
        expect(search?.keep(farm({ oblast: 'Русе' }))).toBe(false);
        expect(search?.keep(farm({ oblast: null }))).toBe(false);
    });

    it('several crops are ONE request, narrowed here', () => {
        const search = ask('', [], ['wheat', 'oats']);
        expect(search?.keep(farm({ crops: ['Овес'] }))).toBe(true);
        expect(search?.keep(farm({ crops: ['Ръж'] }))).toBe(false);
    });

    it('only an input chosen: no farm grows it, so nothing is asked', () => {
        expect(ask('Победа', [], ['diesel'])).toBeNull();
    });
});
