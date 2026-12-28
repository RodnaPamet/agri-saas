/**
 * The ЕГН and ЕИК numbers somebody typed into a person's free text (#3765).
 *
 * The «Аренда» register has no field for either, and stores no ЕГН by design
 * (owner 2026-10-24, 2026-12-20). A farmer may still have put one in the name
 * or the notes, and then two entries with different numbers are two people.
 *
 * Compared in memory only. A number found here is never stored, logged or put
 * in an error.
 */
import { isValidEik, looksLikeEgn } from '@/lib/bg-identifiers';

function identityNumbers(text: string): Set<string> {
    const found = new Set<string>();
    for (const run of text.match(/\d+/g) ?? []) {
        // A branch's 13 digits begin with its company's own 9.
        if (isValidEik(run)) found.add(run.slice(0, 9));
    }
    // An ЕГН is also typed with a gap: «750101 1234».
    for (const stretch of text.split(/\p{L}+/u)) {
        const groups = stretch.match(/\d+/g) ?? [];
        groups.forEach((_, from) => {
            let joined = '';
            for (let i = from; i < groups.length && joined.length < 10; i += 1) joined += groups[i];
            if (looksLikeEgn(joined)) found.add(joined);
        });
    }
    return found;
}

/** Both texts carry a number, and no number is in both. */
export function carryDifferentIdentityNumbers(a: string, b: string): boolean {
    const mine = identityNumbers(a);
    const theirs = identityNumbers(b);
    return mine.size > 0 && theirs.size > 0 && ![...mine].some((n) => theirs.has(n));
}
