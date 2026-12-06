/**
 * Every READ rate-limit tier charges HEAD, through the one shared predicate.
 *
 * ── The regression this exists for ──────────────────────────────────
 *
 * Next implements HEAD on a route exporting only GET by running the GET
 * handler in full (`methods.HEAD = handlers.GET`), dropping only the body. All
 * three read tiers tested `method !== 'GET'`, and the mutation tier covers
 * POST/PUT/PATCH/DELETE, so a HEAD had NO budget on any tier — each one doing
 * the GET's database reads, and on the cadastre routes an outbound walk of a
 * third party's portal from the production VM's address (#3315).
 *
 * ── Why a guard and not just the three unit tests ───────────────────
 *
 * The unit tests assert what each tier answers TODAY. They cannot see a
 * FOURTH tier added next to them with its own inline `method !== 'GET'` — and
 * the gap this fixes existed in three copies of exactly that line, which is
 * the #1664 class: two spellings of one rule make the divergence a disclosure
 * rather than a wrong sentence.
 *
 * So the property here is structural and about the SHAPE: a read tier may not
 * spell a method check itself, it must call `isThrottledReadMethod`. The
 * population is DERIVED from `src/lib/rate-limit/` rather than listed, so a
 * new tier is in scope the moment the file exists.
 */
import * as fs from 'fs';
import * as path from 'path';

import { blankNonCode } from '../helpers/blank-non-code';
import { collectSourceFiles, REPO_ROOT } from '../helpers/collect-files';
import { isThrottledReadMethod } from '@/lib/rate-limit/read-methods';

/** The shared predicate every read tier must defer to. */
const SHARED = /\bisThrottledReadMethod\s*\(/;

/**
 * A method check spelled inline. Matches the forms that have actually been
 * written here — an equality or inequality against a method literal — rather
 * than trying to be a general method-comparison detector.
 */
const INLINE_METHOD_CHECK =
    /method\s*(?:!==|===)\s*['"](?:GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)['"]/;

/**
 * A tier is a READ tier when it exports an `is*RateLimited(method, pathname)`
 * predicate AND claims GET traffic. Derived rather than listed: the mutation,
 * auth, SCIM, AI and API-key tiers do not take a `method` + `pathname` pair in
 * that shape, so they fall out without an exclusion list that could go stale.
 */
function readTierFiles(): string[] {
    return collectSourceFiles({ roots: ['src/lib/rate-limit'], floor: 8 }).filter((f) => {
        const src = blankNonCode(fs.readFileSync(f, 'utf-8'));
        return /export function is\w*RateLimited\s*\(\s*method:\s*string\s*,\s*pathname:\s*string/.test(src);
    });
}

describe('every read tier charges HEAD (#3315)', () => {
    const tiers = readTierFiles();

    it('finds the tiers at all — the guard is not vacuously passing', () => {
        const names = tiers.map((f) => path.basename(f)).sort();
        console.log(`[read-tiers] ${tiers.length} read tier(s): ${names.join(', ')}`);
        // Three today. The floor is 3 rather than an equality, so adding a
        // fourth tier does not fail this line — it fails the per-tier
        // assertions below unless it defers to the shared predicate, which is
        // the behaviour wanted. A DROP below three means a tier was deleted or
        // the derivation stopped matching, and both deserve a look.
        expect(tiers.length).toBeGreaterThanOrEqual(3);
    });

    it.each(tiers.map((f) => [path.relative(REPO_ROOT, f), f] as const))(
        '%s defers to isThrottledReadMethod',
        (_rel, file) => {
            const src = blankNonCode(fs.readFileSync(file, 'utf-8'));
            expect(src).toMatch(SHARED);
        },
    );

    it.each(tiers.map((f) => [path.relative(REPO_ROOT, f), f] as const))(
        '%s spells no method check of its own',
        (_rel, file) => {
            // Comments stripped first: each tier's docblock EXPLAINS the rule
            // it used to spell, and a scan counting that would report a scar as
            // a wound.
            const src = blankNonCode(fs.readFileSync(file, 'utf-8'));
            expect(src).not.toMatch(INLINE_METHOD_CHECK);
        },
    );

    it('the detector fires on the line that caused this — mutation proof', () => {
        // Every tier is compliant now, so the assertion above is green over a
        // tree where nothing is wrong. Without this, a detector that had
        // stopped matching would read exactly the same.
        const offending = "    if (method !== 'GET') return false;";
        expect(blankNonCode(offending)).toMatch(INLINE_METHOD_CHECK);
        // And the compliant form is NOT matched, or the rule would be
        // unsatisfiable rather than strict.
        const compliant = '    if (!isThrottledReadMethod(method)) return false;';
        expect(blankNonCode(compliant)).not.toMatch(INLINE_METHOD_CHECK);
        expect(blankNonCode(compliant)).toMatch(SHARED);
    });

    it('the shared predicate itself charges GET and HEAD, and nothing else', () => {
        // Executed, not asserted about — the structural half above proves the
        // tiers DEFER to this function and says nothing about what it answers.
        expect(isThrottledReadMethod('GET')).toBe(true);
        expect(isThrottledReadMethod('HEAD')).toBe(true);
        for (const m of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'TRACE', 'CONNECT']) {
            expect(isThrottledReadMethod(m)).toBe(false);
        }
        // Case-insensitively, because a method is case-SENSITIVE per RFC 9110
        // and a lower-case `head` from a hand-rolled client must not slip the
        // budget by failing a string equality.
        expect(isThrottledReadMethod('head')).toBe(true);
        expect(isThrottledReadMethod('Get')).toBe(true);
        expect(isThrottledReadMethod('post')).toBe(false);
    });

    it('no route under src/app exports its own HEAD without a written reason', () => {
        /*
         * The budget is what protects a HEAD now, so a route that exports its
         * own HEAD opts OUT of the auto-implementation this tier was built
         * around. That may be right — #3310's cadastre stopgap was, before
         * #3315 closed the class and retired it — but it must be a decision,
         * because a HEAD handler is also the easiest way to accidentally
         * re-create an unbudgeted path.
         *
         * The map is empty today. An entry names the file and says why.
         */
        const HEAD_EXPORTS: Readonly<Record<string, string>> = {};
        const offenders = collectSourceFiles({ roots: ['src/app'], floor: 200 })
            .filter((f) => path.basename(f) === 'route.ts')
            .filter((f) => {
                const src = blankNonCode(fs.readFileSync(f, 'utf-8'));
                return /export\s+(?:const|async function)\s+HEAD\b/.test(src);
            })
            .map((f) => path.relative(REPO_ROOT, f))
            .filter((rel) => !(rel in HEAD_EXPORTS));
        expect(offenders).toEqual([]);
    });
});
