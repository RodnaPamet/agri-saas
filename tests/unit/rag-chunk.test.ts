/**
 * Paragraph-level HTML chunker (S6, KB agronomy structure PR).
 *
 * Pure function — no mocks needed. Covers: paragraph/heading/list-item
 * boundaries, tag stripping, whitespace collapse, empty input, text with no
 * block tags (Markdown), and that a long block is divided, never cut short.
 */
import { chunkHtmlByParagraph, MAX_CHUNK_CHARS } from '@/app-layer/ai/rag/chunk';

describe('chunkHtmlByParagraph', () => {
    it('returns [] for empty / null / undefined / whitespace-only input', () => {
        expect(chunkHtmlByParagraph('')).toEqual([]);
        expect(chunkHtmlByParagraph(null)).toEqual([]);
        expect(chunkHtmlByParagraph(undefined)).toEqual([]);
        expect(chunkHtmlByParagraph('   \n\t  ')).toEqual([]);
    });

    it('splits on paragraph boundaries, one chunk per <p>', () => {
        const html = '<p>Wear gloves before mixing.</p><p>Apply within the label window.</p>';
        expect(chunkHtmlByParagraph(html)).toEqual([
            'Wear gloves before mixing.',
            'Apply within the label window.',
        ]);
    });

    it('splits on headings, list items, and blockquotes too', () => {
        const html =
            '<h2>Pre-spray checklist</h2><ul><li>Check wind speed</li><li>Check re-entry interval</li></ul>' +
            '<blockquote>Never spray within 3m of a water source.</blockquote>';
        expect(chunkHtmlByParagraph(html)).toEqual([
            'Pre-spray checklist',
            'Check wind speed',
            'Check re-entry interval',
            'Never spray within 3m of a water source.',
        ]);
    });

    it('strips inline tags and collapses internal whitespace within a block', () => {
        const html = '<p>Apply  <strong>2.5 L/ha</strong>   of\nproduct.</p>';
        expect(chunkHtmlByParagraph(html)).toEqual(['Apply 2.5 L/ha of product.']);
    });

    it('drops empty blocks (e.g. an empty trailing <p></p>)', () => {
        const html = '<p>Only real content.</p><p></p><p>   </p>';
        expect(chunkHtmlByParagraph(html)).toEqual(['Only real content.']);
    });

    it('keeps text with neither block tags nor blank lines as one chunk', () => {
        expect(chunkHtmlByParagraph('Just plain text, no wrapper tags.\nStill the same paragraph.')).toEqual([
            'Just plain text, no wrapper tags. Still the same paragraph.',
        ]);
    });

    describe('a Markdown article', () => {
        const step = (n: number) => `${n}. Стъпка ${n}: ${'проверете дюзите и налягането преди работа; '.repeat(4)}край ${n}.`;

        it('divides at blank lines and keeps every step', () => {
            const steps = Array.from({ length: 60 }, (_, i) => step(i + 1));
            const chunks = chunkHtmlByParagraph(`## Подготовка на пръскачката\n\n${steps.join('\n\n')}\n`);
            // The whole article is over 10,000 characters: it used to be one
            // passage of its first 4,000, and the last steps were found by nobody.
            expect(chunks).toEqual(['## Подготовка на пръскачката', ...steps]);
        });

        it('reads Windows line ends and blank lines holding spaces', () => {
            expect(chunkHtmlByParagraph('Първо.\r\n\r\nВторо.\n  \t\nТрето.\n\n\n\nЧетвърто.')).toEqual([
                'Първо.', 'Второ.', 'Трето.', 'Четвърто.',
            ]);
        });

        it('keeps text in signs that is no tag HTML has', () => {
            expect(chunkHtmlByParagraph('ниво a<b, c>d край')).toEqual(['ниво a<b, c>d край']);
            expect(chunkHtmlByParagraph('Виж <https://agrent.bg/x> край')).toEqual(['Виж <https://agrent.bg/x> край']);
            expect(chunkHtmlByParagraph('<p class="x">а <strong>б</strong><br/>в <a href="/y">г</a></p>')).toEqual(['а б в г']);
        });

        it('keeps a comparison sign: a digit starts no tag', () => {
            expect(chunkHtmlByParagraph('Не пръскайте при <5 °C или при вятър >5 m/s.')).toEqual([
                'Не пръскайте при <5 °C или при вятър >5 m/s.',
            ]);
        });
    });

    describe('a block longer than one passage', () => {
        const whole = (chunks: string[]) => chunks.join(' ');

        it.each([
            ['an HTML paragraph', (t: string) => `<p>${t}</p><p>Последно.</p>`, ' Последно.'],
            ['Markdown on single lines', (t: string) => t.replace(/ (?=Ред)/g, '\n'), ''],
        ])('divides %s at a sentence and loses nothing', (_name, wrap, tail) => {
            const text = Array.from({ length: 300 }, (_, i) => `Ред ${i + 1} е с доза 300 мл. на декар при 20 л вода.`).join(' ');
            const chunks = chunkHtmlByParagraph(wrap(text));
            expect(chunks.length).toBeGreaterThan(3);
            expect(whole(chunks)).toBe(text + tail);
            for (const c of chunks) expect(c.length).toBeLessThanOrEqual(MAX_CHUNK_CHARS);
            // Never between an amount and what it is counted per.
            for (const c of chunks.slice(0, -1)) expect(c).toMatch(/вода\.$/);
        });

        it('divides at a word where there is no sentence end', () => {
            const text = Array.from({ length: 1500 }, (_, i) => `дума${i}`).join(' ');
            const chunks = chunkHtmlByParagraph(`<p>${text}</p>`);
            expect(chunks.length).toBeGreaterThan(1);
            expect(whole(chunks)).toBe(text);
        });

        it('divides an unbroken run at the limit, never through a surrogate pair', () => {
            const text = `x${'🌾'.repeat(5000)}`;
            const chunks = chunkHtmlByParagraph(`<p>${text}</p>`);
            expect(chunks.join('')).toBe(text);
            for (const c of chunks) expect(c.isWellFormed()).toBe(true);
        });

        it('writes no passage of exactly 4000 characters, the mark of one the old code cut', () => {
            for (const n of [3999, 4000, 4001, 8000, 12000]) {
                const chunks = chunkHtmlByParagraph(`<p>${'x'.repeat(n)}</p>`);
                expect(chunks.join('')).toHaveLength(n);
                expect(chunks.map((c) => c.length)).not.toContain(4000);
            }
        });

        it('takes no noticeable time on a very long article', () => {
            const started = performance.now();
            for (const t of ['x'.repeat(400_000), 'а. '.repeat(130_000), '<a'.repeat(100_000), '\n '.repeat(130_000), '\r\n'.repeat(130_000)]) {
                chunkHtmlByParagraph(t);
            }
            expect(performance.now() - started).toBeLessThan(3000);
        });
    });

    it('is idempotent to call — same input always produces the same output', () => {
        const html = '<p>One.</p><p>Two.</p>';
        expect(chunkHtmlByParagraph(html)).toEqual(chunkHtmlByParagraph(html));
    });
});
