/**
 * Our topics for МЗХ's publications (#3390, owner 2026-12-06): what each rule
 * catches, that a document can carry several or none, and that the catalogue
 * is the owner's four, in order.
 */
import { MZH_SERIES } from '@/lib/sources/mzh-listings';
import { MZH_TOPIC_KEYS, mzhTopics, mzhTopicsFor } from '@/lib/sources/mzh-topics';

const doc = (series: string, title: string | null, summary: string | null = null) => ({ series, title, summary });

describe('MZH topics', () => {
    it('is the owner’s four, in the order to offer them, named from the catalogue in both locales', async () => {
        expect(MZH_TOPIC_KEYS).toEqual(['subsidies', 'technology', 'markets', 'legislation']);
        expect(await mzhTopics('bg')).toEqual([
            { key: 'subsidies', label: 'Субсидии и плащания' },
            { key: 'technology', label: 'Технологии и растениевъдство' },
            { key: 'markets', label: 'Пазари и анализи' },
            { key: 'legislation', label: 'Законодателство' },
        ]);
        // Named in English too, never falling back to the key.
        for (const topic of await mzhTopics('en')) expect(topic.label).not.toBe(topic.key);
    });

    it.each([
        ['coupled-support', 'subsidies'],
        ['technology-card', 'technology'],
        ['integrated-production', 'technology'],
        ['operativen-analiz', 'markets'],
        ['agraren-doklad', 'markets'],
        // #3399.
        ['naredba', 'legislation'],
        ['proekt-na-akt', 'legislation'],
        ['support-news', 'subsidies'],
    ])('the series %s implies %s', (series, topic) => {
        // Positive control: every series named here is one the discovery
        // watches, so a renamed series fails here rather than tagging nothing.
        expect(MZH_SERIES).toContain(series);
        expect(mzhTopicsFor(doc(series, null))).toEqual([topic]);
    });

    it('finds a topic by an inflected stem, in the title or the summary, any case', () => {
        expect(mzhTopicsFor(doc('news', 'Срокове за ПЛАЩАНИЯ по схемите'))).toEqual(['subsidies']);
        expect(mzhTopicsFor(doc('news', 'Съобщение', 'Проект на наредба за изменение'))).toEqual(['legislation']);
        expect(mzhTopicsFor(doc('news', 'Цените на зърното през ноември'))).toEqual(['markets']);
    });

    it('gives several where several apply, in catalogue order', () => {
        expect(mzhTopicsFor(doc('coupled-support', 'Наредба за обвързано подпомагане'))).toEqual([
            'subsidies',
            'legislation',
        ]);
    });

    it('gives none where no rule recognises the document', () => {
        expect(mzhTopicsFor(doc('news', 'Министърът посети изложение'))).toEqual([]);
        expect(mzhTopicsFor(doc('news', null, null))).toEqual([]);
    });
});
