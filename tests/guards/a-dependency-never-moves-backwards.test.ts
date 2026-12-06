/**
 * No declared dependency version moves BACKWARDS without saying so (#3411).
 *
 * ## The regression this exists for
 *
 * #3249 bumped `@testing-library/jest-dom` 7.0.1 → 8.0.0 and merged. An hour
 * later #3410 merged and took `package.json` and `package-lock.json` WHOLESALE
 * from dependabot's branch — whose manifest predated #3249 — so main went back
 * to `^7.0.1`. CI was green on that commit, and so was every local check: five
 * dependency guards, `typecheck`, 917 guard suites and the lint ceiling. All of
 * them pass identically under either version, so none could see it.
 *
 * ## Why no existing guard can
 *
 * Every other dependency guard here answers a question about the tree AS IT
 * STANDS — does each override still do an override's job, does the doc agree
 * with `package.json`, does the lockfile keep its `libc` entries, does
 * `@smithy/core` resolve once. A downgrade leaves every one of those answers
 * correct. The property nobody checked is RELATIVE TO THE BASE.
 *
 * ## Why it will recur without this
 *
 * Structural rather than careless. Dependabot regroups constantly (#3257 →
 * #3377 → #3393 in one day), so any branch of its own is a snapshot of
 * whatever main was when it was cut, and taking that manifest wholesale is the
 * natural way to own a bump. `merge:main` does not save you either: its
 * lockfile path re-applies only the declared-dependency delta, which is
 * exactly what a stale donor manifest gets wrong.
 *
 * ## What it does NOT do
 *
 * It is a ratchet against the PR's BASE, so it prevents the NEXT occurrence
 * and is blind to one already on main — once the regression is the baseline,
 * there is no movement to see. That is why the PR adding this guard also
 * restores `jest-dom` to 8: the guard alone would have left main on 7 for
 * ever and simply refused to let it go lower.
 *
 * Proved that way round too, rather than assumed: with `RATCHET_BASE_SHA` set
 * to the commit before #3410, a HEAD reverted to `^7.0.1` reports
 * `devDependencies/@testing-library/jest-dom: ^8.0.0 -> ^7.0.1`, and the
 * restored HEAD passes.
 */
import * as fs from 'fs';
import * as path from 'path';

import { baseSha, commitPresent, readFileAtSha, REPO_ROOT, requireBase } from '../helpers/ratchet-base';

/**
 * Packages allowed to move down, with the reason.
 *
 * A deliberate rollback of a bad bump is legitimate, and so is holding a
 * package while its blocker is resolved. Empty today: #3408 held `pdfkit` at
 * `^0.20.2` against a donor offering `^0.21.0`, which is NOT a downgrade
 * relative to main and must not be reported as one — the distinction this
 * guard has to get right.
 *
 * An entry is a decision with a date in it, not a parking space.
 */
const MAY_MOVE_BACKWARDS: Readonly<Record<string, string>> = {};

/** The three places a version is declared. `overrides` can nest; only strings are read. */
const SECTIONS = ['dependencies', 'devDependencies', 'overrides'] as const;

/**
 * The lowest version a range admits, as comparable parts.
 *
 * Parsed rather than string-compared, because the orderings disagree: `^8.0.0`
 * → `^7.0.1` is a downgrade while `~3.41.0` → `~3.41.1` and `^1.2.2` →
 * `^1.2.4` are not, and a lexical compare calls `^10` lower than `^9`.
 *
 * Returns null for anything that is not a plain floor — `$name` aliases
 * (`"$react"`), `*`, a git or file URL, a `||` union, a range with an upper
 * bound (`">=2.2.16 <2.2.25"`). Those are compared by STRING EQUALITY only, so
 * a change to one is never reported as a direction.
 */
export function floorOf(range: unknown): [number, number, number] | null {
    if (typeof range !== 'string') return null;
    const m = /^[~^]?(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$/.exec(range.trim());
    if (!m) return null;
    return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** True when `after` admits a strictly lower floor than `before`. */
export function movedBackwards(before: unknown, after: unknown): boolean {
    const a = floorOf(before);
    const b = floorOf(after);
    if (!a || !b) return false;
    for (let i = 0; i < 3; i++) {
        if (a[i] !== b[i]) return b[i] < a[i];
    }
    return false;
}

/** Flatten the declared versions of one manifest to `section/name` → range. */
export function declaredVersions(pkg: Record<string, unknown>): Record<string, string> {
    const out: Record<string, string> = {};
    for (const section of SECTIONS) {
        const block = pkg[section];
        if (typeof block !== 'object' || block === null) continue;
        for (const [name, value] of Object.entries(block as Record<string, unknown>)) {
            if (typeof value === 'string') out[`${section}/${name}`] = value;
            // A nested override (`{"next-auth": {"next": "$next"}}`) declares
            // versions for somebody else's tree. Read those too — a stale
            // donor reverts them exactly the same way.
            else if (typeof value === 'object' && value !== null) {
                for (const [inner, innerValue] of Object.entries(value as Record<string, unknown>)) {
                    if (typeof innerValue === 'string') out[`${section}/${name}/${inner}`] = innerValue;
                }
            }
        }
    }
    return out;
}

describe('a dependency never moves backwards (#3411)', () => {
    const sha = baseSha();
    const haveBase = sha !== null && commitPresent(sha);

    it('the base is resolvable, or this environment says it may not be', () => {
        /*
         * "I could not look" and "there is nothing there" are different facts,
         * and reading the first as a pass is how a ratchet goes dark. CI sets
         * `RATCHET_DELTA_REQUIRE_BASE=1`, where an unreadable base is a hard
         * failure; a local run without `origin/main` fetched skips instead and
         * says so.
         */
        if (requireBase()) {
            expect(`base resolvable: ${haveBase}`).toBe('base resolvable: true');
            return;
        }
        console.log(
            `[dependency-direction] base ${sha ?? '(unresolved)'}; `
                + `${haveBase ? 'comparing' : 'SKIPPED — no base in this checkout'}`,
        );
        expect(typeof haveBase).toBe('boolean');
    });

    it('no declared version is lower than at the base', () => {
        if (!haveBase) {
            console.log('[dependency-direction] no base — nothing compared');
            return;
        }
        const baseRaw = readFileAtSha(sha!, 'package.json');
        expect(`base package.json readable: ${baseRaw !== null}`).toBe(
            'base package.json readable: true',
        );
        const before = declaredVersions(JSON.parse(baseRaw!) as Record<string, unknown>);
        const after = declaredVersions(
            JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as Record<
                string,
                unknown
            >,
        );

        const regressions = Object.keys(before)
            .filter((key) => key in after)
            .filter((key) => movedBackwards(before[key], after[key]))
            .filter((key) => !(key.split('/').slice(1).join('/') in MAY_MOVE_BACKWARDS))
            .map((key) => `  ${key}: ${before[key]} -> ${after[key]}`);

        // The denominator, so a comparison that stopped selecting is visible.
        console.log(
            `[dependency-direction] ${Object.keys(before).length} declared version(s) at the base, `
                + `${Object.keys(after).length} at HEAD`,
        );
        expect(Object.keys(before).length).toBeGreaterThan(50);

        if (regressions.length > 0) {
            throw new Error(
                `${regressions.length} declared version(s) move BACKWARDS from the base.\n\n`
                    + `${regressions.join('\n')}\n\n`
                    + 'This is usually a manifest taken wholesale from a dependabot branch '
                    + 'cut before something else merged (#3411). Re-apply the delta instead, '
                    + 'or add the package to MAY_MOVE_BACKWARDS in this file with a reason '
                    + 'if the rollback is deliberate.',
            );
        }
    });

    it('every MAY_MOVE_BACKWARDS entry carries a reason long enough to be one', () => {
        for (const [name, why] of Object.entries(MAY_MOVE_BACKWARDS)) {
            expect(`${name}: ${why.length > 60}`).toBe(`${name}: true`);
        }
    });

    describe('the comparison has teeth', () => {
        it('reports the regression this guard was written for', () => {
            // The actual values from #3410, so the case cannot drift into
            // something hypothetical.
            expect(movedBackwards('^8.0.0', '^7.0.1')).toBe(true);
        });

        it('does NOT report the two widenings that happened the same day', () => {
            // `~3.41.0` → `~3.41.1` (#3410) and `^1.2.2` → `^1.2.4` (#3411's
            // own PR). A guard that fired on these would be unusable.
            expect(movedBackwards('~3.41.0', '~3.41.1')).toBe(false);
            expect(movedBackwards('^1.2.2', '^1.2.4')).toBe(false);
        });

        it('compares NUMERICALLY, not lexically', () => {
            // `"10" < "9"` as strings. A lexical compare calls this a
            // downgrade and blocks every bump past a single digit.
            expect(movedBackwards('^9.0.0', '^10.0.0')).toBe(false);
            expect(movedBackwards('^10.0.0', '^9.0.0')).toBe(true);
            expect(movedBackwards('^1.9.0', '^1.10.0')).toBe(false);
        });

        it('says nothing about a range it cannot read as a floor', () => {
            // `$name` aliases, unions and upper-bounded ranges are real here —
            // `"$react"`, `">=2.2.16 <2.2.25"` for nwsapi. Guessing a
            // direction for those would invent findings.
            for (const r of ['$react', '*', '>=2.2.16 <2.2.25', '^1 || ^2', 'file:../x']) {
                expect(`${r}: ${movedBackwards(r, '^1.0.0')}`).toBe(`${r}: false`);
                expect(`${r} reverse: ${movedBackwards('^9.0.0', r)}`).toBe(`${r} reverse: false`);
            }
        });

        it('a HOLD against a donor is not a downgrade — the #3408 case', () => {
            // #3408 kept `pdfkit` at `^0.20.2` where the donor offered
            // `^0.21.0`. Relative to the BASE nothing moved, so nothing is
            // reported. This is why the comparison is base-to-HEAD and never
            // donor-to-HEAD.
            expect(movedBackwards('^0.20.2', '^0.20.2')).toBe(false);
        });

        it('reads nested override versions, which a donor reverts too', () => {
            const flat = declaredVersions({
                overrides: { 'next-auth': { next: '^16.4.6' }, uuid: '^11.1.1' },
            });
            expect(flat['overrides/next-auth/next']).toBe('^16.4.6');
            expect(flat['overrides/uuid']).toBe('^11.1.1');
        });

        it('finds the real manifest sections — not an empty comparison', () => {
            const real = declaredVersions(
                JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as Record<
                    string,
                    unknown
                >,
            );
            const sections = new Set(Object.keys(real).map((k) => k.split('/')[0]));
            expect([...sections].sort()).toEqual(['dependencies', 'devDependencies', 'overrides']);
        });
    });
});
