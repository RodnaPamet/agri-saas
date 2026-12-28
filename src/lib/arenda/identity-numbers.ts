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

/** Named for what it is, a number counts even mistyped: it is still not the other one. */
const NAMED_EGN = /(?:егн|egn)\D{0,5}((?:\d[\s-]?){9}\d)(?!\d)/giu;
const NAMED_EIK = /(?:еик|булстат|eik|bulstat)\D{0,5}((?:\d[\s-]?){8}\d)/giu;
/** «01.10.2024», «2024-10-01»: a contract's period in the notes is no number of a person. */
const DATE = /(?<!\d)(?:\d{1,2}[./-]\d{1,2}[./-](?:\d{4}|\d{2})|\d{4}[./-]\d{1,2}[./-]\d{1,2})(?!\d)/g;
/** Whole, or with one gap where the date of birth ends: «750101 1234». */
const BARE_EGN = /(?<!\d)(\d{6})[ \u00a0-]?(\d{4})(?!\d)/g;
const digitsOf = (v: string) => v.replace(/\D/g, '');

export interface PersonText {
    /** Name, address and notes. */
    text: string;
    /** Searched for an ЕГН only: nine digits of a phone may well pass as an ЕИК. */
    phone: string;
}

function egnsIn({ text, phone }: PersonText): Set<string> {
    const found = new Set([...text.matchAll(NAMED_EGN)].map((m) => digitsOf(m[1])));
    for (const m of `${text}\n${phone}`.replace(DATE, ' / ').matchAll(BARE_EGN)) {
        if (looksLikeEgn(m[1] + m[2])) found.add(m[1] + m[2]);
    }
    return found;
}

/** Whether an ЕГН was typed into a text that is about to be printed. */
export const carriesEgn = (text: string) => egnsIn({ text, phone: '' }).size > 0;

function eiksIn({ text }: PersonText): Set<string> {
    // A branch's 13 digits begin with its company's own 9.
    const found = new Set([...text.matchAll(NAMED_EIK)].map((m) => digitsOf(m[1])));
    for (const run of text.match(/\d+/g) ?? []) if (isValidEik(run)) found.add(run.slice(0, 9));
    return found;
}

/**
 * - `differ`: both carry an ЕГН, or both an ЕИК, and none of that kind is in both.
 * - `unlike`: one carries only an ЕГН and the other only an ЕИК. That can be a
 *   sole trader entered both ways, so it is for the farmer to say.
 */
export function compareIdentityNumbers(a: PersonText, b: PersonText): 'differ' | 'unlike' | 'fine' {
    const [egnA, egnB, eikA, eikB] = [egnsIn(a), egnsIn(b), eiksIn(a), eiksIn(b)];
    const apart = (x: Set<string>, y: Set<string>) => x.size > 0 && y.size > 0 && ![...x].some((n) => y.has(n));
    if (apart(egnA, egnB) || apart(eikA, eikB)) return 'differ';
    const comparable = (egnA.size > 0 && egnB.size > 0) || (eikA.size > 0 && eikB.size > 0);
    return !comparable && egnA.size + eikA.size > 0 && egnB.size + eikB.size > 0 ? 'unlike' : 'fine';
}
