import { looksLikeEgn } from '@/lib/bg-identifiers';
import { compareIdentityNumbers } from '@/lib/arenda/identity-numbers';

// Made-up numbers with valid checksums.
const EGN_1 = '7501010010';
const EGN_2 = '8002020016';
const EIK_1 = '111111113';
const EIK_2 = '222222226';
const gap = (egn: string, by: string) => `${egn.slice(0, 6)}${by}${egn.slice(6)}`;

const compare = (a: string, b: string, phones: [string, string] = ['', '']) =>
    compareIdentityNumbers({ text: a, phone: phones[0] }, { text: b, phone: phones[1] });

describe('two texts about one person, and the numbers in them (#3765)', () => {
    it.each([
        ['two ЕГН', EGN_1, `ЕГН ${EGN_2}`],
        ['an ЕГН typed with a gap', gap(EGN_1, ' '), EGN_2],
        ['two ЕИК', `ЕИК ${EIK_1}`, `BG${EIK_2}`],
        ['ЕИК typed with gaps', 'ЕИК 111 111 113', 'ЕИК: 222 222 226'],
        ['two ЕГН beside one shared ЕИК', `ЕГН ${EGN_1}, ЕИК ${EIK_1}`, `ЕГН ${EGN_2}, ЕИК ${EIK_1}`],
        ['a mistyped ЕГН, named as one', 'ЕГН 7501010011', EGN_1],
    ])('differ: %s', (_, a, b) => {
        expect(compare(a, b)).toBe('differ');
        expect(compare(b, a)).toBe('differ');
    });

    it('differ: an ЕГН in the phone field', () => {
        expect(compare('', '', [EGN_1, EGN_2])).toBe('differ');
    });

    it('unlike: an ЕГН on one and an ЕИК on the other', () => {
        expect(compare(EGN_1, EIK_1)).toBe('unlike');
        expect(compare(EIK_1, EGN_1)).toBe('unlike');
        // Something to compare settles it.
        expect(compare(`${EGN_1}, ЕИК ${EIK_1}`, EIK_1)).toBe('fine');
    });

    it.each([
        ['the same ЕГН', EGN_1, `ЕГН: ${gap(EGN_1, '-')}`],
        ['a company and its branch', EIK_1, `ЕИК ${EIK_1}0012`],
        ['only one has a number', EGN_1, 'Синт Синтев'],
        ['neither has', 'тел. 0888 123 456', 'бл. 12, вх. 3'],
        ['one of several is shared', `${EGN_1}, пълномощник ${EGN_2}`, EGN_2],
    ])('fine: %s', (_, a, b) => {
        expect(compare(a, b)).toBe('fine');
        expect(compare(b, a)).toBe('fine');
    });

    it('fine: the periods of two contracts, though their digits run together into an ЕГН', () => {
        const periods = ['Договор 01.10.2024 - 30.09.2029', 'Договор 01.10.2019 – 30.09.2024'];
        // The trap is real: these digits pass as a number.
        expect(looksLikeEgn('0110202430')).toBe(true);
        expect(compare(periods[0], periods[1])).toBe('fine');
        for (const period of periods) expect(compare(period, EGN_1)).toBe('fine');
        expect(compare(`${periods[0]}, ${EGN_1}`, `2024-10-01 ${EGN_2}`)).toBe('differ');
    });

    it('fine: two phones, whatever their nine digits come to', () => {
        expect(compare('', '', [EIK_1, EIK_2])).toBe('fine');
        expect(compare('', EGN_1, ['0888123456', ''])).toBe('fine');
    });
});
