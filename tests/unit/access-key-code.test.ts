/**
 * The access key grammar (#3463): what is made, and what a person may type.
 */
import {
    ACCESS_KEY_ALPHABET,
    generateAccessKeyCode,
    normaliseAccessKeyCode,
} from '@/lib/access-keys/code';

describe('making a key', () => {
    it('is «AGR-XXXX-XXXX» from the unambiguous alphabet', () => {
        for (let i = 0; i < 200; i += 1) {
            const code = generateAccessKeyCode();
            expect(code).toMatch(/^AGR-[2-9A-Z]{4}-[2-9A-Z]{4}$/);
            for (const c of code.slice(4).replace('-', '')) expect(ACCESS_KEY_ALPHABET).toContain(c);
        }
    });

    it('never uses a letter that reads as another', () => {
        for (const c of '01ILOU') expect(ACCESS_KEY_ALPHABET).not.toContain(c);
    });

    it('does not repeat in a batch of a thousand', () => {
        const seen = new Set(Array.from({ length: 1000 }, generateAccessKeyCode));
        expect(seen.size).toBe(1000);
    });

    it('a made key reads back as itself (control)', () => {
        const code = generateAccessKeyCode();
        expect(normaliseAccessKeyCode(code)).toBe(code);
    });
});

describe('what a person types is forgiven', () => {
    it.each([
        ['agr-7kq2-m9xd', 'lower case'],
        ['AGR 7KQ2 M9XD', 'spaces'],
        ['AGR7KQ2M9XD', 'no dashes'],
        ['7KQ2-M9XD', 'no prefix'],
        ['  agr--7kq2--m9xd  ', 'extra dashes and spaces'],
        ['АGR-7КQ2-М9ХD', 'Cyrillic А, К, М and Х'],
    ])('%s (%s)', (typed) => {
        expect(normaliseAccessKeyCode(typed)).toBe('AGR-7KQ2-M9XD');
    });

    it.each([
        ['AGR-7KQ2-M9X', 'too short'],
        ['AGR-7KQ2-M9XDD', 'too long'],
        ['AGR-7KQ0-M9XD', 'a zero'],
        ['AGR-7KQO-M9XD', 'a letter O'],
        ['', 'empty'],
    ])('%s is not a key (%s)', (typed) => {
        expect(normaliseAccessKeyCode(typed)).toBeNull();
    });

    it('anything but a string is not a key', () => {
        expect(normaliseAccessKeyCode(undefined)).toBeNull();
        expect(normaliseAccessKeyCode(12345678)).toBeNull();
        expect(normaliseAccessKeyCode('A'.repeat(65))).toBeNull();
    });
});
