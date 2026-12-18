/**
 * The RAG keyword branch's terms (roadmap A4, owner decision 2026-12-18).
 *
 * `keywordTerms` is what turns a farmer's question into the words the keyword
 * branch matches on. Before it, the branch matched the whole question as one
 * substring and found nothing for any natural question (keyword-only
 * recall@5 0.000 over the 44 retrieval-recall questions).
 */
import {
    keywordTerms,
    MAX_TERMS,
    MIN_TERM_LENGTH,
    STOP_WORDS,
    TERM_PREFIX_LENGTH,
} from '@/app-layer/ai/rag/keyword-terms';

describe('keywordTerms', () => {
    it('splits a Bulgarian question into its content words, lower-cased', () => {
        expect(keywordTerms('Кога да пръскам Пшеницата за ръжда?')).toEqual(['пръск', 'пшени', 'ръжда']);
    });

    it('splits on punctuation, dashes and quotes, and keeps digits as words', () => {
        expect(keywordTerms('„Фаза“ 39-та: BBCH, NDVI…')).toEqual(['фаза', 'bbch', 'ndvi']);
        expect(keywordTerms('норма 120 кг/ха')).toEqual(['норма', '120']);
    });

    it(`drops words shorter than ${MIN_TERM_LENGTH} letters`, () => {
        expect(keywordTerms('да се на от ли ще по pH N')).toEqual([]);
    });

    it('drops Bulgarian and English stop words, whatever their case', () => {
        expect(keywordTerms('Как Кога Колко Трябва ли Мога ли това')).toEqual([]);
        expect(keywordTerms('How and WHEN with the')).toEqual([]);
        // The list holds only lower-case words of a matchable length.
        for (const w of STOP_WORDS) {
            expect(w).toBe(w.toLocaleLowerCase('bg'));
        }
    });

    it('drops repeats, including two words the prefix cut makes equal', () => {
        expect(keywordTerms('ръжда ръжда Ръжда')).toEqual(['ръжда']);
        // "пшеница" and "пшеницата" are both "пшени" after the cut.
        expect(keywordTerms('пшеница пшеницата')).toEqual(['пшени']);
    });

    it('cuts a long word to its prefix so another inflection still matches', () => {
        expect(TERM_PREFIX_LENGTH).toBe(5);
        expect(keywordTerms('сеитбата')).toEqual(['сеитб']);
        // A word of the prefix length or shorter is kept whole.
        expect(keywordTerms('ръжда сея')).toEqual(['ръжда', 'сея']);
    });

    it('the measurement option overrides the cut without changing the default', () => {
        expect(keywordTerms('пшеницата', { prefixLength: null })).toEqual(['пшеницата']);
        expect(keywordTerms('пшеницата', { prefixLength: 7 })).toEqual(['пшеница']);
        expect(keywordTerms('пшеницата')).toEqual(['пшени']);
    });

    it(`caps at ${MAX_TERMS} terms, keeping the LONGEST words, in question order`, () => {
        // Ten content words; the two shortest (three letters each) are dropped.
        const q = 'вредители ферментация оранжерия торене напояване сеитба жътва листа рев бук';
        const out = keywordTerms(q, { prefixLength: null });
        expect(out).toHaveLength(MAX_TERMS);
        expect(out).toEqual(['вредители', 'ферментация', 'оранжерия', 'торене', 'напояване', 'сеитба', 'жътва', 'листа']);
    });

    it('breaks a length tie at the cap by first occurrence', () => {
        const q = 'аааа бббб вввв гггг дддд ееее жжжж зззз ииии';
        expect(keywordTerms(q)).toEqual(['аааа', 'бббб', 'вввв', 'гггг', 'дддд', 'ееее', 'жжжж', 'зззз']);
    });

    it('returns [] for an empty or punctuation-only query', () => {
        expect(keywordTerms('')).toEqual([]);
        expect(keywordTerms('   ?!… — ')).toEqual([]);
    });
});
