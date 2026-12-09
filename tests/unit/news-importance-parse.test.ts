/**
 * The model's news scores are trusted only for ids it was given, as integers
 * in 0–100, once each (#3473).
 */
import { parseImportance } from '@/app-layer/ai/news-importance';

describe('parseImportance', () => {
    const ids = new Set(['a', 'b', 'c']);

    it('keeps the scores for ids in the batch', () => {
        const out = parseImportance({ scores: [{ id: 'a', score: 90 }, { id: 'b', score: 10 }] }, ids);
        expect([...out]).toEqual([['a', 90], ['b', 10]]);
    });

    it('drops an id the batch did not contain — a headline cannot score another', () => {
        const out = parseImportance({ scores: [{ id: 'zzz', score: 100 }, { id: 'a', score: 5 }] }, ids);
        expect([...out]).toEqual([['a', 5]]);
    });

    it('clamps and rounds, and keeps only the first score for an id', () => {
        const out = parseImportance({ scores: [{ id: 'a', score: 140 }, { id: 'b', score: -3 }, { id: 'c', score: 49.6 }, { id: 'a', score: 1 }] }, ids);
        expect(out.get('a')).toBe(100);
        expect(out.get('b')).toBe(0);
        expect(out.get('c')).toBe(50);
    });

    it('ignores anything that is not a number, and a malformed answer is empty', () => {
        expect(parseImportance({ scores: [{ id: 'a', score: '90' }, { id: 'b' }] }, ids).size).toBe(0);
        expect(parseImportance(null, ids).size).toBe(0);
        expect(parseImportance({ scores: 'many' }, ids).size).toBe(0);
    });
});
