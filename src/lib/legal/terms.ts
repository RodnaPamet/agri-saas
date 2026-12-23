/**
 * The terms version, and the one place it is spelled (P3.1).
 *
 * Three artefacts read this constant: the `/terms` page renders it, the
 * registration route stores it on the user who accepted, and the consent
 * notice shows a returning user which version they agreed to. If any of
 * those restated the value instead, a terms change would leave a user
 * recorded as having accepted a version they never saw — the kind of
 * drift the privacy page avoids by importing the retention constants the
 * sweep job runs on rather than writing "24 months" in prose.
 *
 * ── it is a DATE plus `-draft`, and the suffix is load-bearing ──
 *
 * These terms have not been through legal review (see the page's own
 * banner). The suffix means a stored consent record says so too: a row
 * reading `2026-10-07-draft` cannot later be mistaken for acceptance of
 * a reviewed document, which is exactly what a bare `1` or `1.0` would
 * allow once a reviewed version exists.
 *
 * ── changing it ──
 *
 * Bump this when the MEANING changes — a new obligation, a different
 * moderation rule, a changed liability position. Do not bump it for a
 * typo or a clearer sentence: every bump is a thing you are saying every
 * existing user has not yet agreed to, and a version history full of
 * copy-edits makes the one that mattered unfindable.
 *
 * `acceptedTermsVersion` is a plain string rather than an enum precisely
 * so an old row stays readable after this constant moves on. Nothing
 * reads it back as "current" — compare against this value explicitly if
 * you need to know whether a user is behind.
 *
 * ── history ──
 *
 * `2026-10-07-draft` → `2026-12-21-draft`: the minimum-age clause (OD33,
 * 18+). A meaning change — a new condition of using the service — which is
 * the bar above. At the time bumping did NOT re-hold anyone at
 * `/accept-terms` (nothing compared the stored version); existing accounts
 * were asked about the new clause by the age declaration's own hold,
 * `auth.age-confirmation`. Since #3846 a bump DOES re-hold, through
 * `ACCEPTED_TERMS_VERSIONS` below.
 */
export const TERMS_VERSION = '2026-12-21-draft';

/**
 * The versions an earlier acceptance still satisfies (#3846).
 *
 * A person whose `acceptedTermsVersion` is not in this list is held at
 * `/accept-terms` exactly like one who never accepted, and the screen says the
 * terms changed. That is what the Terms promise («ще Ви попитаме»), and it
 * was not true until #3846: nothing compared the stored version.
 *
 * ── why a list and not `=== TERMS_VERSION` ──
 *
 * Today's accounts accepted `2026-10-07-draft` or `2026-12-21-draft`, and the
 * next version is the one naming «Агрент ООД», due at the national launch.
 * Comparing with `TERMS_VERSION` alone would ask the `2026-10-07-draft`
 * people now and again at that launch. The 12-21 change (18+) is asked by the
 * age declaration's own hold, so it needs no second acceptance; both stay
 * listed until the launch version, and then each person is asked ONCE.
 *
 * ── changing it ──
 *
 * When `TERMS_VERSION` moves for a MEANING change, this becomes
 * `[TERMS_VERSION]` in the same diff: every earlier acceptance is then
 * re-asked. Keep an old version here only by a decision that its acceptance
 * covers the new text. `TERMS_VERSION` itself is always a member;
 * `tests/unit/terms-version-pending.test.ts` holds that, because a list
 * without it would hold everybody for ever, including the person who just
 * accepted.
 */
export const ACCEPTED_TERMS_VERSIONS: readonly string[] = ['2026-10-07-draft', TERMS_VERSION];

/**
 * The first version ever served. An acceptance stored with NO version is read
 * as this one: no writer leaves that shape (registration, `/accept-terms` and
 * the staging seed all write both columns), but a row that has it accepted
 * SOMETHING, and the first version is the oldest it could have been. So it is
 * asked again exactly when that version leaves `ACCEPTED_TERMS_VERSIONS`,
 * once, like everybody else on it, rather than now and again at the next bump.
 */
export const FIRST_TERMS_VERSION = '2026-10-07-draft';

/** The stored acceptance, as the `User` row holds it. */
export interface StoredTermsAcceptance {
    acceptedTermsAt: Date | null | undefined;
    acceptedTermsVersion: string | null | undefined;
}

/**
 * Whether a person must accept the terms before going on: never accepted, or
 * accepted a version no longer in `ACCEPTED_TERMS_VERSIONS` (a missing version
 * reads as `FIRST_TERMS_VERSION`).
 */
export function isTermsPending(row: StoredTermsAcceptance | null | undefined): boolean {
    if (row?.acceptedTermsAt == null) return true;
    return !ACCEPTED_TERMS_VERSIONS.includes(row.acceptedTermsVersion ?? FIRST_TERMS_VERSION);
}

/**
 * The same rule as a Prisma `where` on `User`, for the write that records an
 * acceptance: it may replace only a row `isTermsPending` would hold. One
 * spelling beside the function, so the two cannot disagree; the NULL-version
 * arm is explicit because `notIn` never matches NULL in SQL.
 */
export function termsPendingWhere(): {
    OR: Array<
        | { acceptedTermsAt: null }
        | { acceptedTermsVersion: { notIn: string[] } }
        | { acceptedTermsVersion: null }
    >;
} {
    const or: ReturnType<typeof termsPendingWhere>['OR'] = [
        { acceptedTermsAt: null },
        { acceptedTermsVersion: { notIn: [...ACCEPTED_TERMS_VERSIONS] } },
    ];
    if (!ACCEPTED_TERMS_VERSIONS.includes(FIRST_TERMS_VERSION)) {
        or.push({ acceptedTermsVersion: null });
    }
    return { OR: or };
}

/**
 * Whether the hold is about a CHANGE: the person accepted an earlier version.
 * The screen reads this to say «условията са променени» rather than asking as
 * if for the first time.
 */
export function isTermsChange(row: StoredTermsAcceptance | null | undefined): boolean {
    return row?.acceptedTermsAt != null && isTermsPending(row);
}

/**
 * Whether these terms have been reviewed by a lawyer.
 *
 * Read by the page to decide whether to render the draft banner, so the
 * banner disappears with ONE edit here when a reviewed version lands,
 * rather than needing somebody to remember to delete markup. A reviewed
 * document with a banner saying it is unreviewed is as wrong as the
 * reverse.
 */
export const TERMS_ARE_LEGALLY_REVIEWED = false;
