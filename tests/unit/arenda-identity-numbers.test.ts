import { carryDifferentIdentityNumbers as differ } from '@/lib/arenda/identity-numbers';

// Made-up numbers with valid checksums.
const EGN_1 = '7501010010';
const EGN_2 = '8002020016';
const EIK_1 = '111111113';
const EIK_2 = '222222226';

describe('two texts about one person, and the numbers in them (#3765)', () => {
    it.each([
        ['two ЕГН', EGN_1, `ЕГН ${EGN_2}`],
        ['an ЕГН typed with a gap', `${EGN_1.slice(0, 6)} ${EGN_1.slice(6)}`, EGN_2],
        ['two ЕИК', `ЕИК ${EIK_1}`, `BG${EIK_2}`],
        ['an ЕГН and an ЕИК', EGN_1, EIK_1],
    ])('differ: %s', (_, a, b) => {
        expect(differ(a, b)).toBe(true);
        expect(differ(b, a)).toBe(true);
    });

    it.each([
        ['the same ЕГН', EGN_1, `ЕГН: ${EGN_1.slice(0, 6)}-${EGN_1.slice(6)}`],
        ['only one has a number', EGN_1, 'Синт Синтев'],
        ['neither has', 'тел. 0888 123 456', 'бл. 12, вх. 3'],
        ['one of several is shared', `${EGN_1}, пълномощник ${EGN_2}`, EGN_2],
        ['a phone is not an identity', '0888123456', EGN_1],
    ])('do not: %s', (_, a, b) => {
        expect(differ(a, b)).toBe(false);
        expect(differ(b, a)).toBe(false);
    });
});
