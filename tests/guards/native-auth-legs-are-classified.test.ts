/**
 * Every native handoff leg is CLASSIFIED at the Edge, and none carries a
 * locking handler preset — #3259.
 *
 * ## The defect this is derived from
 *
 * `/api/auth/native/` holds seven legs of one flow: three GETs (`start`,
 * `complete`, `adopt`) and four POSTs (`apple`, `exchange`, `mfa`, `revoke`).
 * All seven are UNAUTHENTICATED — there is no session yet, which is the whole
 * point of a sign-in handoff — so `buildRateLimitKey` resolves every one of
 * them to `<scope>:ip:<ip>:anon`. A handler-level preset there keys on IP
 * ALONE, and `LOGIN_LIMIT` carries a 15-minute LOCKOUT: ten attempts from one
 * carrier NAT egress locked everybody behind it out of signing in for a
 * quarter of an hour, on the routes whose own purpose is signing in.
 *
 * #3155 ruled on the three GETs (owner, 2026-11-26) and left the POSTs,
 * reporting them as sitting in the Edge 'low' tier at 60/min. Measured
 * 2026-12-07: they were not — all four declared
 * `rateLimit: { config: LOGIN_LIMIT, scope: … }`, which for a POST *does*
 * execute, so the issue's premise was inverted and the routes were on the
 * stricter-and-worse side. Owner ruling 2026-12-07 moved them to the Edge and
 * dropped the preset.
 *
 * #3869 found the 60 a minute that dropping it left behind was still too few
 * for one mobile operator's address, so the POSTs name `SIGN_IN_ADDRESS_LIMIT`
 * now: a ceiling with no lockout. That is the ONE config a leg may carry.
 *
 * ## Why a guard rather than four fixes
 *
 * Both halves of the mistake are the kind nothing else reports.
 *
 * A NEW leg added to this directory inherits whatever `classifyEndpoint`'s
 * `else` happens to be — today the 'low' tier meant for `/csrf` and
 * `/providers`, "getters that leak nothing" — and that is silent: the route
 * works, nothing is red, and the only observable is a limit header nobody
 * reads. The list is deliberately an ENUMERATION rather than an
 * `/api/auth/native/` prefix match so the classification is somebody's
 * decision; this is what makes a missing decision fail.
 *
 * A handler preset RE-ADDED to one of them is equally quiet. It reads as
 * hardening — it even looks like the stricter choice, which is how the four
 * came to carry it — and its cost falls on a population no test has
 * (everybody sharing an egress with one failing client).
 *
 * ## The two things this guard must not get wrong
 *
 * **Comments.** All seven routes now EXPLAIN the trap and five quote the
 * offending shape verbatim, so a naive scan reports every one of them. The
 * source is run through `blankNonCode(src, { strings: true })` first — the
 * right option for a guard whose subject is code STRUCTURE — and the detector
 * is proved against that exact case below.
 *
 * **The population.** It comes from `routeFiles()`, the derivation shared with
 * the inventory generator and `openapi-paths-complete`, filtered to this
 * directory and floored, so a renamed root throws instead of reporting nothing
 * to check.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { NATIVE_HANDOFF_LEGS } from '@/lib/rate-limit/authRateLimit';
import { blankNonCode } from '../helpers/blank-non-code';
import { ROOT, routeFiles } from '../../scripts/lib/api-routes';

const NATIVE_DIR = 'src/app/api/auth/native/';

/** 'src/app/api/auth/native/apple/route.ts' → '/api/auth/native/apple'. */
function urlPathOf(rel: string): string {
    return `/${rel.replace(/^src\/app\//, '').replace(/\/route\.ts$/, '')}`;
}

/**
 * Does any `withApiErrorHandling` option object in this source pass a
 * rate-limit CONFIG other than the one sized for a shared address?
 *
 * Deliberately coarse — any `rateLimit: { … config: … }` anywhere in the
 * file, not only on the exported handler. A preset smuggled in through a
 * shared options constant is the same defect, and a rule about the export
 * site would miss it.
 */
function declaresAHandlerPreset(src: string): boolean {
    const code = blankNonCode(src, { strings: true });
    const at = code.search(/rateLimit\s*:\s*\{/);
    if (at === -1) return false;
    // Read to the end of that object literal by balancing braces.
    const open = code.indexOf('{', at);
    let depth = 0;
    let end = code.length;
    for (let i = open; i < code.length; i++) {
        if (code[i] === '{') depth++;
        else if (code[i] === '}') {
            depth--;
            if (depth === 0) {
                end = i;
                break;
            }
        }
    }
    return /\bconfig\s*:(?!\s*SIGN_IN_ADDRESS_LIMIT\b)/.test(code.slice(open, end));
}

describe('native auth legs are classified at the Edge (#3259)', () => {
    const legs = routeFiles().filter((rel) => rel.startsWith(NATIVE_DIR));

    it('prints its denominator', () => {
        console.log(
            `[native-auth-legs] route files under ${NATIVE_DIR} = ${legs.length}`
                + ` · classified = ${NATIVE_HANDOFF_LEGS.length}`,
        );
        // Floors: an empty selection, or a derivation that stopped matching
        // this directory, would otherwise report nothing to check.
        expect(legs.length).toBeGreaterThanOrEqual(7);
        expect(NATIVE_HANDOFF_LEGS.length).toBeGreaterThanOrEqual(7);
    });

    it('every leg in the directory is in NATIVE_HANDOFF_LEGS', () => {
        const classified = new Set<string>(NATIVE_HANDOFF_LEGS);
        const unclassified = legs.map(urlPathOf).filter((p) => !classified.has(p));
        expect(unclassified).toEqual([]);
    });

    it('every NATIVE_HANDOFF_LEGS entry names a route that exists', () => {
        // The other direction. A renamed leg leaves an entry that classifies
        // nothing while reading exactly like a covered case — the shape that
        // put four non-existent authenticator names into
        // `cookieless-auth-routes-are-edge-reachable`'s first draft.
        const served = new Set(legs.map(urlPathOf));
        const stale = NATIVE_HANDOFF_LEGS.filter((p) => !served.has(p));
        expect(stale).toEqual([]);
    });

    it('no leg declares a handler config but the shared-address ceiling', () => {
        const offenders = legs.filter((rel) =>
            declaresAHandlerPreset(readFileSync(join(ROOT, rel), 'utf8')),
        );
        expect(offenders).toEqual([]);
    });

    describe('the detector', () => {
        // The live population is clean, so the detector is proved against
        // crafted sources — the only mutation proof available once the defect
        // is fixed.
        const PRESET = `
export const POST = withApiErrorHandling(handle, {
    rateLimit: { config: LOGIN_LIMIT, scope: 'native-auth-apple' },
});`;
        const SCOPE_ONLY = `
export const POST = withApiErrorHandling(handle, {
    rateLimit: { scope: 'native-auth-apple' },
});`;
        const DISABLED = `
export const GET = withApiErrorHandling(handle, {
    rateLimit: false,
});`;
        const EXPLAINED = `
export const POST = withApiErrorHandling(handle, {
    // This line read \`rateLimit: { config: LOGIN_LIMIT, scope: … }\`, which
    // keyed on IP alone. The Edge owns it now.
    rateLimit: { scope: 'native-auth-apple' },
});`;
        const IN_A_STRING = `
const doc = "rateLimit: { config: LOGIN_LIMIT }";
export const POST = withApiErrorHandling(handle, { rateLimit: { scope: 's' } });`;

        it('flags a declared preset', () => {
            expect(declaresAHandlerPreset(PRESET)).toBe(true);
        });

        it('does NOT flag the shared-address ceiling, and does flag a longer name', () => {
            const with_ = (name: string) => PRESET.replace('LOGIN_LIMIT', name);
            expect(declaresAHandlerPreset(with_('SIGN_IN_ADDRESS_LIMIT'))).toBe(false);
            expect(declaresAHandlerPreset(with_('SIGN_IN_ADDRESS_LIMIT_STRICT'))).toBe(true);
        });

        it('does NOT flag a scope-only declaration', () => {
            expect(declaresAHandlerPreset(SCOPE_ONLY)).toBe(false);
        });

        it('does NOT flag `rateLimit: false`', () => {
            expect(declaresAHandlerPreset(DISABLED)).toBe(false);
        });

        it('does NOT flag a comment that quotes the offending shape', () => {
            // The case that made the first draft of this guard report all
            // seven fixed routes as still broken.
            expect(declaresAHandlerPreset(EXPLAINED)).toBe(false);
        });

        it('does NOT flag the shape inside a string literal', () => {
            expect(declaresAHandlerPreset(IN_A_STRING)).toBe(false);
        });
    });
});
