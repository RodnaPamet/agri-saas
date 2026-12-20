/**
 * P10.5 — the referral code grammar. A code is the ONLY thing in a link that
 * gets posted in public Viber groups, so it must carry nothing and parse
 * strictly: anything without its shape is answered exactly like an unknown
 * code, everywhere.
 */
import {
    generateReferralCode,
    normaliseReferralCode,
    REFERRAL_CODE_ALPHABET,
    REFERRAL_CODE_LENGTH,
    referralUrl,
} from '@/lib/referrals/code';

describe('generateReferralCode', () => {
    it('draws ten characters from the unambiguous alphabet, lower case', () => {
        for (let i = 0; i < 200; i += 1) {
            const code = generateReferralCode();
            expect(code).toHaveLength(REFERRAL_CODE_LENGTH);
            for (const ch of code) expect(REFERRAL_CODE_ALPHABET).toContain(ch);
            expect(code).toBe(code.toLowerCase());
        }
    });

    it('excludes the characters a farmer would misread (0 O 1 I L U)', () => {
        expect(REFERRAL_CODE_ALPHABET).not.toMatch(/[0o1ilu]/);
    });

    it('does not repeat in a thousand draws (≈2^49 space)', () => {
        const seen = new Set(Array.from({ length: 1000 }, generateReferralCode));
        expect(seen.size).toBe(1000);
    });

    it('round-trips through normalise', () => {
        const code = generateReferralCode();
        expect(normaliseReferralCode(code)).toBe(code);
        expect(normaliseReferralCode(`  ${code.toUpperCase()} `)).toBe(code);
    });
});

describe('normaliseReferralCode', () => {
    it.each([
        ['wrong length', 'k7q2m9xdh'],
        ['too long', 'k7q2m9xdh44'],
        ['a forbidden letter', 'k7q2m9xdh0'],
        ['a path segment', '../admin'],
        ['an email', 'ivan@x.bg'],
        ['a non-string', 12345],
        ['null', null],
        ['an absurdly long string', 'k'.repeat(10_000)],
    ])('refuses %s', (_label, input) => {
        expect(normaliseReferralCode(input)).toBeNull();
    });
});

describe('referralUrl', () => {
    it('is the origin plus /r/{code}, whatever trailing slashes the base carries', () => {
        expect(referralUrl('k7q2m9xdh4', 'https://app.agrent.bg/')).toBe('https://app.agrent.bg/r/k7q2m9xdh4');
        expect(referralUrl('k7q2m9xdh4', 'https://app.agrent.bg')).toBe('https://app.agrent.bg/r/k7q2m9xdh4');
    });
});
