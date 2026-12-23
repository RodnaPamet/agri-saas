/**
 * `isTermsPending` / `RETIRED_TERMS_VERSIONS` (#3846): a person who accepted
 * a retired Terms version is asked again; the current version is never
 * retired, or the person who just accepted would be held for ever; and a
 * version this build does not know PASSES, so a rollback holds nobody.
 */
import {
    FIRST_TERMS_VERSION,
    isTermsChange,
    isTermsPending,
    RETIRED_TERMS_VERSIONS,
    TERMS_VERSION,
} from '@/lib/legal/terms';

const at = new Date('2026-01-01T00:00:00Z');

describe('isTermsPending', () => {
    it('the current version is never retired', () => {
        expect(RETIRED_TERMS_VERSIONS).not.toContain(TERMS_VERSION);
        expect(isTermsPending({ acceptedTermsAt: at, acceptedTermsVersion: TERMS_VERSION })).toBe(false);
    });

    it('never accepted is pending, and is not a change', () => {
        for (const row of [null, undefined, { acceptedTermsAt: null, acceptedTermsVersion: null }]) {
            expect(isTermsPending(row)).toBe(true);
            expect(isTermsChange(row)).toBe(false);
        }
    });

    it('a version this build does not know PASSES (a rollback holds nobody)', () => {
        expect(isTermsPending({ acceptedTermsAt: at, acceptedTermsVersion: '2099-01-01-future' })).toBe(false);
    });

    it('a missing version reads as the first version', () => {
        expect(isTermsPending({ acceptedTermsAt: at, acceptedTermsVersion: null })).toBe(
            RETIRED_TERMS_VERSIONS.includes(FIRST_TERMS_VERSION),
        );
    });

    it('nothing is retired yet, so nobody is asked before the launch version', () => {
        // Every production acceptance is 2026-10-07-draft (2026-12-23). The
        // launch version (naming «Агрент ООД») is the next move; until then
        // nobody is re-asked, so nobody is asked twice.
        expect(RETIRED_TERMS_VERSIONS).toEqual([]);
        for (const v of ['2026-10-07-draft', '2026-12-21-draft']) {
            expect(isTermsPending({ acceptedTermsAt: at, acceptedTermsVersion: v })).toBe(false);
        }
    });
});

describe('once versions are retired (the launch move)', () => {
    const RETIRED = ['2026-10-07-draft', '2026-12-21-draft'];

    it('an acceptance of a retired version is pending, and is a change', () => {
        for (const v of RETIRED) {
            const row = { acceptedTermsAt: at, acceptedTermsVersion: v };
            expect(isTermsPending(row, RETIRED)).toBe(true);
            expect(isTermsChange(row, RETIRED)).toBe(true);
        }
    });

    it('the new version, and any version this list does not know, pass', () => {
        for (const v of ['2027-01-15-agrent', '2099-01-01-future']) {
            expect(isTermsPending({ acceptedTermsAt: at, acceptedTermsVersion: v }, RETIRED)).toBe(false);
        }
    });

    it('a missing version is retired with the first version', () => {
        expect(isTermsPending({ acceptedTermsAt: at, acceptedTermsVersion: null }, RETIRED)).toBe(true);
    });
});
