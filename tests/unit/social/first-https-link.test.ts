/**
 * The first https link of a message (#4079).
 *
 * The server refuses the whole message when `linkUrl` is not a valid https
 * address, so every address this returns is also put through the schema the
 * route uses. That is the half a card must never break.
 */
import { SendDirectMessageSchema } from '@/lib/schemas';
import { firstHttpsLink } from '@/lib/messaging/first-https-link';

const CASES: Array<[string, string, string]> = [
    ['alone', 'https://example.bg/ceni', 'https://example.bg/ceni'],
    ['in a Cyrillic sentence, full stop', 'Виж https://example.bg/ceni.', 'https://example.bg/ceni'],
    ['a comma and more words', 'https://example.bg/ceni, после пиши', 'https://example.bg/ceni'],
    ['a comma with no space after the host', 'https://example.bg,виж', 'https://example.bg/'],
    ['in round brackets', '(виж https://example.bg/ceni)', 'https://example.bg/ceni'],
    ['in brackets with a full stop', '(https://example.bg/ceni).', 'https://example.bg/ceni'],
    ['in square brackets', '[https://example.bg/a]', 'https://example.bg/a'],
    ['in Bulgarian quotes', '„https://example.bg/a“', 'https://example.bg/a'],
    ['in guillemets', '«https://example.bg/a»', 'https://example.bg/a'],
    ['a bracket the address opened', 'https://example.bg/a_(b)', 'https://example.bg/a_(b)'],
    ['question mark of the sentence', 'Видя ли https://example.bg/a?', 'https://example.bg/a'],
    ['a real query', 'https://example.bg/a?b=1&c=2!', 'https://example.bg/a?b=1&c=2'],
    ['a Cyrillic path', 'https://example.bg/пшеница', 'https://example.bg/%D0%BF%D1%88%D0%B5%D0%BD%D0%B8%D1%86%D0%B0'],
    ['a Cyrillic host', 'https://пример.бг/a', 'https://xn--e1afmkfd.xn--90ae/a'],
    ['capitals', 'HTTPS://Example.bg/A', 'https://example.bg/A'],
    ['on its own line', 'цена\nhttps://example.bg/a\nдобре', 'https://example.bg/a'],
    ['the first of two', 'https://example.bg/1 https://example.bg/2', 'https://example.bg/1'],
    ['after an http one', 'http://example.bg/1 https://example.bg/2', 'https://example.bg/2'],
    ['after a bare IP', 'https://127.0.0.1/a https://example.bg/2', 'https://example.bg/2'],
    ['after one with a password in it', 'https://bank.bg@example.com/a https://example.bg/2', 'https://example.bg/2'],
    ['after one too long to send', `https://example.bg/${'a'.repeat(2000)} https://example.bg/2`, 'https://example.bg/2'],
];

describe('firstHttpsLink', () => {
    it.each(CASES)('%s', (_name, text, expected) => {
        const link = firstHttpsLink(text);
        expect(link).toBe(expected);
        expect(SendDirectMessageSchema.safeParse({ body: 'x', linkUrl: link }).success).toBe(true);
    });

    it.each([
        ['no link at all', 'Имам 20 тона пшеница.'],
        ['http only', 'http://example.bg/a'],
        ['a name without a scheme', 'виж agrent.bg'],
        ['the scheme alone', 'https:// и нищо'],
        ['a host with no dot', 'https://localhost/a'],
        ['an address that grows too long once written out', `https://example.bg/${'ж'.repeat(400)}`],
        ['empty', ''],
    ])('%s is no link', (_name, text) => {
        expect(firstHttpsLink(text)).toBeNull();
    });

    it('the schema it is held against does refuse a bad one', () => {
        expect(SendDirectMessageSchema.safeParse({ body: 'x', linkUrl: 'http://example.bg/a' }).success).toBe(false);
    });
});
