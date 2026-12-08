/**
 * Access key codes (#3463): «AGR-7KQ2-M9XD».
 *
 * Pure, so the page, the route and the tests share one grammar.
 *
 * ── the alphabet ──
 *
 * Digits and capital letters a farmer can read off a phone message and type
 * back without guessing: no 0/O, 1/I/L, and no U (Crockford's rule, so no
 * accidental words). 29 symbols, eight of them: about 39 bits — far beyond
 * guessing behind a rate limit of ten tries per quarter-hour.
 *
 * ── what a person types is forgiven ──
 *
 * Lower case, spaces, missing or extra dashes, the «AGR» prefix left off, and
 * Cyrillic letters that look like Latin ones (a Bulgarian keyboard left on:
 * «АВЕКМНРСТХУ», and «З» for 3). O, I, L and U are never guessed at: they are
 * not in the alphabet, so a key containing one is simply not a key.
 */
import { randomInt } from 'node:crypto';

export const ACCESS_KEY_ALPHABET = '23456789ABCDEFGHJKMNPQRSTVWXYZ';
export const ACCESS_KEY_PREFIX = 'AGR';
const GROUP = 4;
const GROUPS = 2;

/** Cyrillic capitals that look like a Latin one on the key. */
const CYRILLIC_LOOKALIKES: Record<string, string> = {
    А: 'A', В: 'B', Е: 'E', К: 'K', М: 'M', Н: 'H', Р: 'P', С: 'C', Т: 'T', Х: 'X', У: 'Y', З: '3',
};

/** A fresh code, from the operating system's random source. */
export function generateAccessKeyCode(): string {
    const groups: string[] = [];
    for (let g = 0; g < GROUPS; g += 1) {
        let part = '';
        for (let i = 0; i < GROUP; i += 1) {
            part += ACCESS_KEY_ALPHABET[randomInt(ACCESS_KEY_ALPHABET.length)];
        }
        groups.push(part);
    }
    return [ACCESS_KEY_PREFIX, ...groups].join('-');
}

/**
 * What a person typed, as the stored code — or null when it cannot be one.
 * Null is answered exactly like an unknown key, so the shape tells nothing.
 */
export function normaliseAccessKeyCode(input: unknown): string | null {
    if (typeof input !== 'string' || input.length > 64) return null;
    let chars = '';
    for (const raw of input.toUpperCase()) {
        const c = CYRILLIC_LOOKALIKES[raw] ?? raw;
        if (/[A-Z0-9]/.test(c)) chars += c;
    }
    if (chars.startsWith(ACCESS_KEY_PREFIX) && chars.length === ACCESS_KEY_PREFIX.length + GROUP * GROUPS) {
        chars = chars.slice(ACCESS_KEY_PREFIX.length);
    }
    if (chars.length !== GROUP * GROUPS) return null;
    for (const c of chars) {
        if (!ACCESS_KEY_ALPHABET.includes(c)) return null;
    }
    return [ACCESS_KEY_PREFIX, chars.slice(0, GROUP), chars.slice(GROUP)].join('-');
}
