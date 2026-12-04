/**
 * Onboarding has ONE step vocabulary — #3332.
 *
 * ## What this prevents
 *
 * It had three, and no two agreed. `src/lib/schemas/onboarding.ts` held six
 * names and is what the route validated. `OnboardingWizard` held two.
 * `usecases/onboarding.ts` held a SEVENTH set of its own — and that one's
 * answer was the one PERSISTED, because `getNextStep` walked it and
 * `completeStep` wrote what it returned.
 *
 * The schema list and the usecase list shared exactly two names; the rest were
 * near-misses (`ASSETS`/`ASSET_SETUP`, `CONTROLS`/`CONTROL_BASELINE_INSTALL`,
 * `TEAM`/`TEAM_SETUP`, `REVIEW`/`REVIEW_AND_FINISH`) plus `RISKS`, which
 * existed nowhere else. Two more turned up in the tests —
 * `onboarding-repository.test.ts` passed `'FRAMEWORKS'` and `'INVITE_TEAM'`,
 * invented, and typed as `string`, so any two names satisfied it.
 *
 * Nothing compared the lists, which is the whole reason they could drift that
 * far with every suite green. This is the comparison.
 *
 * ## It is a GUARD because the alternative is unavailable
 *
 * `tsc` now holds most of it: the usecase and the client import
 * `ONBOARDING_STEPS`, and the three `body.step as any` casts in the step
 * route — which existed ONLY to bridge the two vocabularies — are gone, so a
 * re-divergence would not compile. That is the strong half and it needs no
 * test.
 *
 * What it cannot see is somebody declaring a NEW array of step-shaped literals
 * beside the canonical one, which is precisely how the second and third lists
 * came to exist: each was a local `const` that typechecked perfectly against
 * itself. So this asserts the SOURCE holds no second list, and that is a
 * claim about text rather than types.
 *
 * ## The population is derived, and the floor is what makes it a reading
 *
 * Every file under `src/` that names two or more canonical step literals is
 * in scope, derived from the filesystem rather than listed — a fourth list in
 * a file nobody thought of is the case worth catching. A file may hold the
 * names if it IMPORTS them (the canonical module, and anything deriving from
 * it); what it may not do is spell a step name in an array or union of its
 * own.
 */
import * as fs from 'fs';
import * as path from 'path';

import { blankNonCode } from '../helpers/blank-non-code';
import { collectSourceFiles, REPO_ROOT } from '../helpers/collect-files';
import { ONBOARDING_STEPS } from '@/lib/schemas/onboarding';

/** The one file allowed to spell the names: the canonical declaration. */
const CANONICAL = 'src/lib/schemas/onboarding.ts';

/**
 * Files that may name steps WITHOUT importing the list, each with the reason.
 *
 * The migration is SQL and cannot import a TypeScript constant; it is also
 * the one place that must name the RETIRED values, since its whole job is
 * moving rows off them.
 */
const MAY_SPELL_THEM: ReadonlyArray<[file: string, why: string]> = [];

/**
 * The step names #3332 retired, as a CLOSED set.
 *
 * `FRAMEWORK_SELECTION`, `ASSET_SETUP`, `CONTROL_BASELINE_INSTALL` and
 * `REVIEW_AND_FINISH` were in the published enum; `ASSETS`, `CONTROLS`,
 * `RISKS`, `TEAM` and `REVIEW` were the usecase's near-misses; `FRAMEWORKS`
 * and `INVITE_TEAM` were invented by a test. None may come back as a literal
 * in `src/`.
 *
 * This is the half the list check cannot see, and it is the half that bit:
 * the client's Finish button posted `step: 'REVIEW_AND_FINISH'` — ONE name,
 * not a list, in a JSON body, so neither `tsc` nor a list detector could
 * reach it. With the enum narrowed it would have 400'd and Finish would have
 * been unreachable, surfacing as the generic `errFinish`.
 */
const RETIRED_STEPS = [
    'FRAMEWORK_SELECTION',
    'ASSET_SETUP',
    'CONTROL_BASELINE_INSTALL',
    'REVIEW_AND_FINISH',
    'ASSETS',
    'CONTROLS',
    'RISKS',
    'FRAMEWORKS',
    'INVITE_TEAM',
] as const;

/** A retired step name as a quoted literal, comments blanked. */
function retiredLiteralsIn(code: string): string[] {
    const blanked = blankNonCode(code);
    return RETIRED_STEPS.filter((step) => new RegExp(`['"]${step}['"]`).test(blanked));
}

/**
 * A SECOND LIST of steps, which is the defect — not a mention of one.
 *
 * Three honest single mentions exist and must not be reported: a `switch`
 * arm (type-checked against the union), the `example:` on a spec property,
 * and a result label. What they have in common is that none of them JOINS
 * two step names, and every one of the three lists #3332 found did:
 *
 *     const STEP_ORDER = ['COMPANY_PROFILE', 'FRAMEWORK_SELECTION', …]
 *     type StepKey = 'COMPANY_PROFILE' | 'TEAM_SETUP'
 *
 * So the subject is two step literals joined by `,` or `|`.
 *
 * Comments are blanked, since #3332's explanations name every retired step
 * repeatedly; string CONTENT is kept, because a list is made of strings. The
 * quote set deliberately excludes the backtick: markdown prose inside a spec
 * description writes `` `COMPANY_PROFILE` ``, and that is documentation, not
 * a declaration.
 */
function stepListsIn(code: string): string[] {
    const blanked = blankNonCode(code);
    const name = `(?:${ONBOARDING_STEPS.join('|')})`;
    const re = new RegExp(`['"]${name}['"]\\s*[,|]\\s*['"]${name}['"]`, 'g');
    return blanked.match(re) ?? [];
}

describe('onboarding has one step vocabulary (#3332)', () => {
    const files = collectSourceFiles({ roots: ['src'] });

    it('ranges over a real source tree — the denominator', () => {
        expect(files.length).toBeGreaterThan(200);
        console.log(`[onboarding-vocabulary] ${files.length} source file(s) scanned`);
    });

    it('the canonical list is the only declared list of steps', () => {
        const offenders: string[] = [];

        for (const abs of files) {
            const rel = path.relative(REPO_ROOT, abs);
            if (rel === CANONICAL) continue;
            if (MAY_SPELL_THEM.some(([f]) => f === rel)) continue;

            const found = stepListsIn(fs.readFileSync(abs, 'utf8'));
            if (found.length === 0) continue;
            offenders.push(`  ${rel} declares a step list: ${found.join(' / ')}`);
        }

        console.log(`[onboarding-vocabulary] ${offenders.length} second list(s) found`);
        expect(offenders.sort().join('\n')).toBe('');
    });

    it('no retired step name survives as a literal anywhere in src/', () => {
        // `TEAM` and `REVIEW` are deliberately NOT in the closed set above:
        // both are ordinary English words this codebase uses for other things
        // ('TEAM' as a cohort, 'REVIEW' as a moderation state), so including
        // them would report a file that has nothing to do with onboarding.
        // That is the cost of a name chosen badly, and the honest place to pay
        // it is here rather than in a false finding.
        const offenders: string[] = [];
        for (const abs of files) {
            const rel = path.relative(REPO_ROOT, abs);
            const found = retiredLiteralsIn(fs.readFileSync(abs, 'utf8'));
            if (found.length) offenders.push(`  ${rel} names ${found.join(', ')}`);
        }

        console.log(`[onboarding-vocabulary] ${offenders.length} file(s) name a retired step`);
        expect(offenders.sort().join('\n')).toBe('');
    });

    it('the retired-name detector sees one — and not a comment about it', () => {
        // The exact shape the client's Finish button had.
        expect(retiredLiteralsIn(
            "await apiFetch(url, 'POST', { step: 'REVIEW_AND_FINISH' });",
        )).toEqual(['REVIEW_AND_FINISH']);

        // And #3332's own explanations name every retired step, repeatedly.
        expect(retiredLiteralsIn("// it used to send 'REVIEW_AND_FINISH' here")).toEqual([]);
        expect(retiredLiteralsIn("/**\n * 'ASSETS' was the usecase's name\n */")).toEqual([]);
    });

    it('the usecase derives its ORDER from the canonical list, not its own', () => {
        // The specific regression: a local `STEP_ORDER` whose answer is
        // persisted. Asserted on the IMPORT rather than on the absence of an
        // array, because the import is the positive fact — an absence is also
        // satisfied by a file that stopped handling steps at all.
        const code = fs.readFileSync(
            path.join(REPO_ROOT, 'src/app-layer/usecases/onboarding.ts'), 'utf8');
        expect(blankNonCode(code)).toContain("from '@/lib/schemas/onboarding'");
        expect(blankNonCode(code)).toContain('ONBOARDING_STEPS');
    });

    it('and the client derives its wizard from it too', () => {
        const code = fs.readFileSync(
            path.join(REPO_ROOT, 'src/components/onboarding/OnboardingWizard.tsx'), 'utf8');
        expect(blankNonCode(code)).toContain("from '@/lib/schemas/onboarding'");
        expect(blankNonCode(code)).toContain('ONBOARDING_STEPS');
    });

    it('the detector sees a second list — the control it needs', () => {
        // Without this, "no offenders" and "the regex matches nothing" are
        // the same result. The fixture is the shape the defect actually took.
        const asArray = `const STEP_ORDER = ['${ONBOARDING_STEPS[0]}', '${ONBOARDING_STEPS[1]}'] as const;`;
        expect(stepListsIn(asArray)).toHaveLength(1);

        const asUnion = `type K = '${ONBOARDING_STEPS[0]}' | '${ONBOARDING_STEPS[1]}';`;
        expect(stepListsIn(asUnion)).toHaveLength(1);

        // The three honest shapes, none of which joins two names. Reporting
        // any of them would make this guard unusable, which is the other
        // direction a finding can be wrong in.
        expect(stepListsIn(`case '${ONBOARDING_STEPS[0]}': return x;`)).toEqual([]);
        expect(stepListsIn(`example: '${ONBOARDING_STEPS[0]}',`)).toEqual([]);
        expect(stepListsIn(`return { action: '${ONBOARDING_STEPS[1]}' };`)).toEqual([]);

        // Prose, in a comment and in markdown inside a spec string.
        expect(stepListsIn(`// '${ONBOARDING_STEPS[0]}', '${ONBOARDING_STEPS[1]}' in order`)).toEqual([]);
        expect(stepListsIn("const d = 'steps are `COMPANY_PROFILE`, `TEAM_SETUP`';")).toEqual([]);
    });

    it('every exemption still names a file that exists, with a reason', () => {
        for (const [file, why] of MAY_SPELL_THEM) {
            expect(fs.existsSync(path.join(REPO_ROOT, file))).toBe(true);
            expect(`${file}: ${why.length > 40}`).toBe(`${file}: true`);
        }
    });
});
