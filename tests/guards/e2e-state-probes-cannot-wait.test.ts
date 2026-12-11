/**
 * A Playwright state probe may not be given a `timeout` — #3493.
 *
 * ## The defect, in the installed types' own words
 *
 * `locator.isVisible()` and its siblings carry a `timeout` option that reads
 * exactly like a budget and is not one. From
 * `node_modules/playwright-core/types/types.d.ts`:
 *
 *     @deprecated This option is ignored.
 *     isVisible() does not wait for the element to become visible and
 *     returns immediately.
 *
 * So every such call samples the DOM at ONE INSTANT while declaring a window
 * it never spends. That is `a-control-that-cannot-express-failure`: the number
 * is in the source, a reviewer reads it as enforced, and nothing enforces it.
 *
 * ## What it cost, which is why this is a guard and not a note
 *
 * It reddened main at `cb78bb056`. `data-table-platform.spec.ts` waited a
 * nominal 15s for a table and 3s for an empty state, spent neither, and failed
 * all three attempts of `Assets page renders DataTable` — while the failing
 * attempt's own `error-context.md` snapshot shows the table PRESENT, because
 * the snapshot is taken after the assertion lost its race.
 *
 * The expensive half was quieter. Two probes in `asset-edit-modal.spec.ts`
 * decided a PREMISE and then `test.skip()`, so an authorization assertion —
 * "reader user does not see Edit button" — could silently not run, and the log
 * could not separate "the premise did not hold" from "the page had not
 * painted". A skipped test is indistinguishable from a passing one.
 *
 * And the class survived a deliberate review: the comment above the worst call
 * site recorded a 5s → 15s bump made *because* "the 5s budget produced a flake
 * under load". The bump changed nothing, the flake stayed, and the reasoning
 * reads as careful. A rule nobody can forget is the only thing that stops that
 * recurring.
 *
 * ## The remedy this guard wants
 *
 * An auto-waiting API: `expect(locator).toBeVisible({ timeout })`,
 * `locator.waitFor({ state, timeout })`, or `locator.or(other)` when either of
 * two outcomes will do. A bare `isVisible()` with NO timeout stays legal and
 * is the right call once a wait above it has settled the state — which is what
 * both fixed files now do.
 *
 * ## Why the population needs comments blanked
 *
 * Both fixed files DISCUSS the banned form in their own docblocks, naming it
 * verbatim so the next reader knows what was wrong. A matcher that counted
 * those would report two violations in the two files that fixed the problem —
 * `a-scar-is-not-a-wound`, and measured here rather than anticipated: a first
 * run without blanking found exactly those two.
 */
import fs from 'node:fs';
import path from 'node:path';

import { blankNonCode } from '../helpers/blank-non-code';
import { collectSourceFiles } from '../helpers/collect-files';

const ROOT = path.resolve(__dirname, '../..');

/**
 * The state-reading probes Playwright documents as ignoring `timeout`.
 *
 * Every one is a question about the CURRENT state, which is why none of them
 * waits. Listed rather than pattern-matched on `is*(`: `isClosed()` on a page
 * takes no options at all, and a pattern would also catch our own helpers.
 */
const PROBES = [
    'isVisible',
    'isHidden',
    'isEnabled',
    'isDisabled',
    'isChecked',
    'isEditable',
] as const;

/** `.isVisible({ … timeout … })`, across a line break too. */
const OFFENDER = new RegExp(
    `\\.(${PROBES.join('|')})\\s*\\(\\s*\\{[^}]*\\btimeout\\b`,
    'gs',
);

function specFiles(): string[] {
    return collectSourceFiles({
        roots: ['tests/e2e'],
        extensions: ['.ts'],
        // 75 files today. A floor well under that still catches a renamed or
        // moved root, which would otherwise scan nothing and report the tree
        // clean (#875).
        floor: 60,
    });
}

describe('a Playwright state probe cannot wait (#3493)', () => {
    const files = specFiles();

    it('reports the population it covers', () => {
        console.log(
            `[e2e-state-probes] ${files.length} spec/helper file(s) under tests/e2e, `
                + `checked against ${PROBES.length} probe(s): ${PROBES.join(', ')}`,
        );
        expect(files.length).toBeGreaterThanOrEqual(60);
    });

    it('no state probe is passed a timeout', () => {
        const offenders: string[] = [];
        for (const abs of files) {
            // Comments blanked, strings kept: the subject is CODE, and both
            // fixed files name the banned form in their own docblocks.
            const src = blankNonCode(fs.readFileSync(abs, 'utf8'));
            const rel = path.relative(ROOT, abs);
            for (const m of src.matchAll(OFFENDER)) {
                const line = src.slice(0, m.index).split('\n').length;
                offenders.push(`${rel}:${line} — .${m[1]}({ … timeout … })`);
            }
        }
        expect(offenders).toEqual([]);
    });

    it('CONTROL: the detector finds the real shapes, including across a line break', () => {
        // The count is ZERO after #3493, so without this the assertion above
        // is a statement about an empty set — and a regex that stopped
        // matching would read exactly like a clean tree.
        const inline = "const v = await loc.isVisible({ timeout: 3000 });";
        const wrapped = [
            'const v = await loc',
            '    .isVisible({ timeout: 15000 })',
            '    .catch(() => false);',
        ].join('\n');
        const multiline = 'await loc.isChecked({\n    timeout: 500,\n});';

        for (const [name, src] of [
            ['inline', inline],
            ['wrapped', wrapped],
            ['multiline', multiline],
        ] as const) {
            expect({ name, hits: [...src.matchAll(OFFENDER)].length })
                .toEqual({ name, hits: 1 });
        }
    });

    it('CONTROL: a bare probe and an auto-waiting matcher are both legal', () => {
        // The rule is about a FICTIONAL budget, not about the probes. A bare
        // `isVisible()` after a settled wait is the shape both fixed files use,
        // and banning it would push authors back toward sampling blind.
        const allowed = [
            'if (await tableLocator.isVisible()) {',
            'await expect(loc).toBeVisible({ timeout: 15_000 });',
            'await loc.waitFor({ state: "visible", timeout: 15_000 });',
            'await expect(loc).toHaveCount(0, { timeout: 15_000 });',
        ].join('\n');
        expect([...allowed.matchAll(OFFENDER)]).toHaveLength(0);
    });

    it('CONTROL: the banned form named in a COMMENT is not a violation', () => {
        // `a-scar-is-not-a-wound`, and not hypothetical: the two files #3493
        // fixed each name `isVisible({ timeout: 3000 })` in their docblocks to
        // record what was wrong, and an unblanked first run reported exactly
        // those two.
        const commented = blankNonCode(
            '// Both probes were `isVisible({ timeout: 3000 })`, and that option is ignored.\nconst x = 1;\n',
        );
        expect([...commented.matchAll(OFFENDER)]).toHaveLength(0);
    });

    it('CONTROL: every probe name still exists on the installed Locator type', () => {
        // The list is an enumeration, so a probe Playwright renames or removes
        // becomes a silently inert entry that reads exactly like a covered
        // case. Four names that did not exist is what `cookieless-auth-routes`
        // found in its own first draft.
        const types = fs.readFileSync(
            path.join(ROOT, 'node_modules/playwright-core/types/types.d.ts'),
            'utf8',
        );
        for (const probe of PROBES) {
            expect({ probe, declared: types.includes(`${probe}(options?:`) })
                .toEqual({ probe, declared: true });
        }
    });

    it('CONTROL: the installed types still document the option as ignored', () => {
        // The whole premise. If a future Playwright makes `timeout` real, this
        // guard is obsolete rather than merely unnecessary — and it should say
        // so by failing here, not keep banning a form that started working.
        const types = fs.readFileSync(
            path.join(ROOT, 'node_modules/playwright-core/types/types.d.ts'),
            'utf8',
        );
        expect(types).toContain('does not wait for\n     * the element to become visible and returns immediately.');
    });
});
