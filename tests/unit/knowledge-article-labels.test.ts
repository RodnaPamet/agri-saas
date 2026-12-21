/**
 * «База знания» in the reader's language (owner, 2026-12-20): the stored
 * English metadata named in Bulgarian, and only the reader's own copy of an
 * article that exists in both languages.
 */
import {
    categoryLabel,
    cropTagsLabel,
    inReaderLanguage,
    sourceLabel,
    translationGroup,
} from '@/lib/knowledge/article-labels';
import bgMessages from '../../messages/bg/app.json';

/** A translator over one subtree of the real Bulgarian catalogue. */
function translator(root: Record<string, unknown>) {
    const read = (key: string): unknown =>
        key.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], root);
    const t = (key: string) => String(read(key) ?? key);
    t.has = (key: string) => typeof read(key) === 'string';
    return t;
}

const messages = bgMessages as unknown as { knowledge: { labels: Record<string, unknown> }; crops: Record<string, unknown> };
const tLabels = translator(messages.knowledge.labels);
const tCrops = translator(messages.crops);

describe('the stored metadata, named in Bulgarian', () => {
    it('names the seeded categories, source and crops', () => {
        expect(categoryLabel(tLabels, 'Growing Guide')).toBe('Ръководство за отглеждане');
        expect(categoryLabel(tLabels, 'Satellite Imagery')).toBe('Спътникови снимки');
        expect(sourceLabel(tLabels, 'Agri-SaaS agronomy desk (original)')).toBe('Агрономи на Agrent');
        expect(cropTagsLabel(tCrops, ['Sunflower', 'Wheat'])).toBe('Слънчоглед, Пшеница');
    });

    it('shows a value it has no name for as it is, never hidden', () => {
        expect(categoryLabel(tLabels, 'Моя категория')).toBe('Моя категория');
        expect(sourceLabel(tLabels, 'ИЗК Садово')).toBe('ИЗК Садово');
        expect(cropTagsLabel(tCrops, ['Лавандула'])).toBe('Лавандула');
    });
});

describe("the reader's own copy", () => {
    const rows = [
        { id: 1, slug: 'growing-guide-wheat-bg', language: 'bg' },
        { id: 2, slug: 'growing-guide-wheat-en', language: 'en' },
        { id: 3, slug: 'satellite-ndvi-en', language: 'en' },
        { id: 4, slug: 'farm-sop-sprayer', language: 'en' },
        { id: 5, slug: 'old-note', language: null },
    ];

    it('drops the other-language copy only where a copy in the reader language exists', () => {
        expect(inReaderLanguage(rows, 'bg').map((r) => r.id)).toEqual([1, 3, 4, 5]);
        expect(inReaderLanguage(rows, 'en').map((r) => r.id)).toEqual([2, 3, 4, 5]);
    });

    it('groups copies by slug without the language suffix', () => {
        expect(translationGroup('growing-guide-wheat-bg')).toBe('growing-guide-wheat');
        expect(translationGroup('satellite-ndvi-en')).toBe('satellite-ndvi');
        expect(translationGroup('benign-slug')).toBe('benign-slug');
    });
});
