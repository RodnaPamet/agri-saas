/**
 * The model's news scores are trusted only for article numbers it was given,
 * as integers in 0–100, once each (#3473).
 */
import { parseImportance } from '@/app-layer/ai/news-importance';

describe('parseImportance', () => {
    const ids = ['id-a', 'id-b', 'id-c'];

    it('maps each article number back to its id', () => {
        const out = parseImportance({ scores: [{ n: 1, score: 90 }, { n: 3, score: 10 }] }, ids);
        expect([...out]).toEqual([['id-a', 90], ['id-c', 10]]);
    });

    it('drops a number the batch did not contain — a headline cannot score another', () => {
        const out = parseImportance({ scores: [{ n: 0, score: 100 }, { n: 4, score: 100 }, { n: 2, score: 5 }] }, ids);
        expect([...out]).toEqual([['id-b', 5]]);
    });

    it('clamps and rounds, reads a numeric string, and keeps the first score for a number', () => {
        const out = parseImportance({ scores: [{ n: 1, score: 140 }, { n: 2, score: '-3' }, { n: 3, score: 49.6 }, { n: 1, score: 1 }] }, ids);
        expect(out.get('id-a')).toBe(100);
        expect(out.get('id-b')).toBe(0);
        expect(out.get('id-c')).toBe(50);
    });

    it('ignores what is not a score, and a malformed answer is empty', () => {
        expect(parseImportance({ scores: [{ n: 1, score: 'high' }, { n: 2 }] }, ids).size).toBe(0);
        expect(parseImportance({ scores: [{ id: 'id-a', score: 90 }] }, ids).size).toBe(0);
        expect(parseImportance(null, ids).size).toBe(0);
        expect(parseImportance({ scores: 'many' }, ids).size).toBe(0);
    });
});
