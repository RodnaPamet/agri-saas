/**
 * `isTermsPending` / `ACCEPTED_TERMS_VERSIONS` (#3846): a person who accepted
 * an older Terms version is asked again, and the current version always
 * counts, or the person who just accepted would be held for ever.
 */
import {
    ACCEPTED_TERMS_VERSIONS,
    FIRST_TERMS_VERSION,
    isTermsChange,
    isTermsPending,
    TERMS_VERSION,
} from '@/lib/legal/terms';

const at = new Date('2026-01-01T00:00:00Z');

describe('isTermsPending', () => {
    it('the current version is always accepted', () => {
        expect(ACCEPTED_TERMS_VERSIONS).toContain(TERMS_VERSION);
        expect(isTermsPending({ acceptedTermsAt: at, acceptedTermsVersion: TERMS_VERSION })).toBe(false);
    });

    it('never accepted is pending, and is not a change', () => {
        for (const row of [null, undefined, { acceptedTermsAt: null, acceptedTermsVersion: null }]) {
            expect(isTermsPending(row)).toBe(true);
            expect(isTermsChange(row)).toBe(false);
        }
    });

    it('a version no longer listed is pending, and is a change', () => {
        const row = { acceptedTermsAt: at, acceptedTermsVersion: 'retired-version' };
        expect(isTermsPending(row)).toBe(true);
        expect(isTermsChange(row)).toBe(true);
    });

    it('a missing version reads as the first version', () => {
        expect(isTermsPending({ acceptedTermsAt: at, acceptedTermsVersion: null })).toBe(
            !ACCEPTED_TERMS_VERSIONS.includes(FIRST_TERMS_VERSION),
        );
    });

    it('every version ever served is accepted today, so nobody is asked twice', () => {
        // The two values TERMS_VERSION has held. The launch version (naming
        // «Агрент ООД») is the next move; until then nobody is re-asked.
        for (const v of ['2026-10-07-draft', '2026-12-21-draft']) {
            expect(isTermsPending({ acceptedTermsAt: at, acceptedTermsVersion: v })).toBe(false);
        }
    });
});
