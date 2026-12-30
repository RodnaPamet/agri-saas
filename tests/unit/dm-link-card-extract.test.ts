/**
 * What a linked page's title and description are read as, and how long the
 * reading takes on a page built to have none.
 *
 * The page is somebody else's and is read in the web process, so the time
 * matters as much as the answer: the patterns this replaced took seconds on
 * the pages below and minutes on larger ones.
 */
import { _extractCardText, LINK_CARD_MAX_BYTES } from '@/app-layer/usecases/direct-message-link-cards';

jest.mock('@/lib/security/safe-fetch', () => ({ fetchPublicUrl: jest.fn() }));

describe('link card text', () => {
    it('reads Open Graph before the title, in either attribute order and quote', () => {
        expect(_extractCardText(
            '<head><title>Страница</title><meta property="og:title" content="Цени на пшеница">'
            + "<META content='Описание' NAME='description'></head>",
        )).toEqual({ title: 'Цени на пшеница', description: 'Описание' });
    });

    it('prefers og: over twitter: wherever each stands, and falls back to <title>', () => {
        expect(_extractCardText(
            '<meta name="twitter:title" content="T"><meta property="og:title" content="O">',
        ).title).toBe('O');
        expect(_extractCardText('<title lang="bg">Само заглавие</title>')).toEqual({
            title: 'Само заглавие', description: null,
        });
    });

    it('takes the first value a name gives and passes over an empty one', () => {
        expect(_extractCardText(
            '<meta property="og:title" content=""><meta property="og:title" content="A">'
            + '<meta property="og:title" content="B">',
        ).title).toBe('A');
    });

    it('finds nothing in a page with none, and in a tag that never closes', () => {
        expect(_extractCardText('<p>нищо</p>')).toEqual({ title: null, description: null });
        expect(_extractCardText('<meta property="og:title" content="x"')).toEqual({ title: null, description: null });
        expect(_extractCardText('<title><b>x</b></title>').title).toBeNull();
    });

    it('reads a value that holds a `>`, a long one, and one with no quotes', () => {
        expect(_extractCardText('<meta property="og:title" content="<b>a > b</b>">').title).toBe('<b>a > b</b>');
        expect(_extractCardText(`<meta property="og:title" content="${'я'.repeat(5000)}">`).title).toHaveLength(5000);
        expect(_extractCardText('<meta name=description content=кратко>').description).toBe('кратко');
    });

    it('passes over a tag longer than any real one', () => {
        const long = `<meta data-x="${'a'.repeat(20_000)}" property="og:title" content="скрито">`;
        expect(_extractCardText(`${long}<meta property="og:title" content="видимо">`).title).toBe('видимо');
    });

    // The pages that took the replaced patterns from 8 seconds to over an hour
    // at this size. A second is far above what one pass needs and far below
    // what a search that reads the page once per tag takes.
    it.each([
        '<meta ',
        '<meta name=',
        '<meta content="" ',
        '<meta content="a" name',
        '<title',
        '<title>',
        '<meta x="y" y=\'',
        '<meta a="',
        '<meta a ',
        '<title a="b" ',
    ])('reads a full page of %j within a second', (piece) => {
        const page = piece.repeat(Math.ceil(LINK_CARD_MAX_BYTES / piece.length));
        const started = performance.now();
        const found = _extractCardText(page);
        expect(performance.now() - started).toBeLessThan(1000);
        expect(found).toEqual({ title: null, description: null });
    });
});
