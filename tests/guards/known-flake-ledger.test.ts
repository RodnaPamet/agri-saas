/**
 * The known-flake ledger is the thing that makes a NEW flake legible.
 *
 * ## What it is for
 *
 * On a green E2E shard, a spec that failed an attempt and passed on retry is
 * byte-identical in the log to one that has done so every run for a month.
 * That is #1076 exactly: its spec needed a retry on essentially every run,
 * stayed a `::notice` every time, and was only noticed when the retries ran
 * out and it blocked an unrelated dependency bump (#1036).
 *
 * `ci.yml` now classifies each flake against `tests/e2e/known-flakes.json` —
 * a ledgered one stays a notice, an unledgered one becomes a warning. The
 * split is between KNOWN and NEW, deliberately not between flake and failure:
 * the step's own comment records that annotating every green-run flake as an
 * error was measured and reverted because it cried wolf on clean runs.
 *
 * ## The failure mode this file actually guards
 *
 * The ledger is itself a fail-open mechanism. An entry matches on spec file +
 * title substring, so if a test is RENAMED and its ledger entry is not, the
 * entry stops matching that test — harmless — but if a title is made SHORTER
 * or more generic it can start matching a DIFFERENT test, silently excusing a
 * genuinely new flake as known. The strongest assertion here is therefore that
 * every ledgered title still occurs verbatim in its spec file: a rename breaks
 * the build instead of quietly widening the excuse.
 *
 * It cannot assert a flake has STOPPED. Absence is not observable from one
 * run, so pruning a fixed entry stays a human review — which is why every
 * entry carries an issue and a reason rather than just a name.
 */
import * as fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import * as path from 'node:path';

import { collectSourceFiles, REPO_ROOT } from '../helpers/collect-files';

import { blankNonCode } from '../helpers/blank-non-code';

const LEDGER_REL = 'tests/e2e/known-flakes.json';
const WORKFLOW_REL = '.github/workflows/ci.yml';

interface Flake {
    spec: string;
    title: string;
    issue: number;
    firstSeen: string;
    /**
     * ISO date. Once it passes, the build FAILS until someone re-argues the
     * entry — the `overrides-structural-decay` pattern, for the same reason.
     *
     * #1329 is what this closes. A ledgered flake is deliberately QUIET: a
     * ::notice, not a warning, because annotating every green-run flake as an
     * error was measured on run 35427726541 and reverted for crying wolf. The
     * cost of that correct decision is that an entry ledgered in September
     * under an issue with no progress is indistinguishable from one fixed
     * yesterday, and stays quiet for ever. A review date is the forcing
     * function: it cannot be satisfied by nobody looking.
     */
    review: string;
    reason: string;
}

const ledger = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, LEDGER_REL), 'utf8')) as {
    flakes: Flake[];
};
const workflow = fs.readFileSync(path.join(REPO_ROOT, WORKFLOW_REL), 'utf8');

/**
 * The classification rule, in TypeScript, so it is EXECUTED here rather than
 * only asserted about. The workflow runs the jq equivalent; the text pin below
 * is what stops the two drifting.
 */
export function isLedgered(line: string, flakes: readonly Flake[]): boolean {
    return flakes.some((f) => line.includes(f.spec) && line.includes(f.title));
}

/** The jq filter `ci.yml` actually runs, lifted from the workflow itself. */
export function workflowJqFilter(yaml: string): string {
    const m = yaml.match(/'(\.flakes \| any\([^']*)'/);
    if (!m) {
        throw new Error(
            'Could not find the ledger jq filter in ci.yml. If the classification moved, ' +
                'this guard is no longer executing the real rule — fix the extractor rather ' +
                'than deleting the test, or the TS copy below becomes the only thing checked.',
        );
    }
    return m[1];
}

/**
 * Classify a log line the way the WORKFLOW does — by running its jq.
 *
 * The TS `isLedgered` above is a reimplementation, and the workflow pins its
 * jq only as TEXT. A text pin catches an edit to the filter; it cannot catch
 * the two DISAGREEING, which is exactly the bug that shipped once: a bare
 * `.spec` inside `contains()` resolves against the string input and errors,
 * so every line — ledgered ones included — read as unledgered. The workflow
 * comment records that being caught by hand, against real log lines. This
 * makes it a test.
 */
function isLedgeredByJq(line: string, ledgerJson: string): boolean {
    const r = spawnSync(
        'jq',
        ['-e', '--arg', 'l', line, workflowJqFilter(workflow), '-'],
        { input: ledgerJson, encoding: 'utf8' },
    );
    // jq -e exits 1 for a false/null result and >1 for an ERROR. Those must not
    // be conflated: an error means the filter is broken, and reading it as
    // "not ledgered" is how the original bug hid.
    if (r.status !== 0 && r.status !== 1) {
        throw new Error(`jq failed (status ${r.status}): ${r.stderr?.trim() ?? 'no stderr'}`);
    }
    return r.status === 0;
}

/**
 * `describe.configure({ retries: 0 })`, in CODE.
 *
 * Deliberately anchored on `describe.configure` and not on `retries: 0` alone:
 * the latter appears in prose explaining a removal, and a guard that fired on
 * its own fix's comment would be answered by deleting the comment.
 */
/**
 * The body of ONE `test('<title>', …)` in a spec, comments blanked, by brace
 * matching from the `test(` call. Module-level so `selector-teeth` can audit
 * it, and it carries its own control below — an extraction that silently
 * returned `''` would satisfy every "must contain" assertion by emptiness.
 */
function ledgeredTestBody(specSource: string, title: string): string {
    const code = blankNonCode(specSource);
    const at = code.indexOf(title);
    if (at < 0) return '';
    /*
     * The body brace is the one after the ARROW, not the first `{` after
     * `async`. These specs are written
     *
     *     test('title', async ({
     *         page,
     *     }) => {
     *
     * so the first `{` past `async` is the DESTRUCTURING parameter, and brace
     * matching from there returns `{ page, }` — a non-empty slice that
     * contains none of the helpers. The population printed `0 of 4` and the
     * floor caught it; without that floor this whole section would have
     * passed over nothing.
     */
    const arrow = code.indexOf('=>', at);
    if (arrow < 0) return '';
    const open = code.indexOf('{', arrow);
    if (open < 0) return '';
    let depth = 0;
    for (let i = open; i < code.length; i += 1) {
        if (code[i] === '{') depth += 1;
        else if (code[i] === '}') {
            depth -= 1;
            if (depth === 0) return code.slice(open, i + 1);
        }
    }
    return '';
}

/**
 * The two diagnostics that make a navigation flake's capture DECISIVE rather
 * than ambiguous, and the helper that awaits the transition.
 *
 * `instrumentRowGestures` records the gesture and the element it landed on;
 * `instrumentUrlChanges` records the call that changed the URL. Between them
 * they separate the three states these entries have actually been seen in:
 * the gesture never dispatched, it dispatched and nothing navigated, and it
 * navigated and something navigated back.
 */
const TRANSITION_HELPER = 'expectRouteTransition';
const REQUIRED_INSTRUMENTS = ['instrumentRowGestures', 'instrumentUrlChanges'] as const;

const NO_RETRY = /describe\s*\.\s*configure\s*\(\s*\{[^}]*retries\s*:\s*0/;

const E2E_SPECS = collectSourceFiles({
    roots: ['tests/e2e'],
    extensions: ['.spec.ts'],
    floor: 40, // measured 70
});

describe('the known-flake ledger', () => {
    it('control: the ledger and the spec population both loaded', () => {
        expect(ledger.flakes.length).toBeGreaterThan(0);
        expect(E2E_SPECS.length).toBeGreaterThanOrEqual(40);
    });

    it('every entry carries a REVIEW date, and no entry has expired', () => {
        // #1329 — the forcing function. A ledgered flake is quiet by design, so
        // without an expiry an entry outlives the investigation that justified
        // it and nothing ever says so. This is the `overrides-structural-decay`
        // pattern: once the date passes the build fails until someone re-argues.
        const today = new Date().toISOString().slice(0, 10);
        const expired: string[] = [];
        for (const f of ledger.flakes) {
            expect(typeof f.review).toBe('string');
            // Shape pinned, so a typo'd date cannot read as "far future".
            expect(f.review).toMatch(/^\d{4}-\d{2}-\d{2}$/);
            expect(Number.isNaN(Date.parse(f.review))).toBe(false);
            // The review must be AFTER the day it was first seen, or it is not
            // a review of anything.
            expect(f.review > f.firstSeen).toBe(true);
            if (f.review < today) expired.push(`${f.spec} :: ${f.title} (review ${f.review})`);
        }
        if (expired.length > 0) {
            throw new Error(
                `${expired.length} known-flake entr(ies) are past their review date:\n` +
                    expired.map((e) => `  ${e}`).join('\n') +
                    `\n\nA ledgered flake is annotated as a ::notice rather than a warning, ` +
                    `deliberately — so it is QUIET, and an entry nobody revisits stays quiet ` +
                    `for ever. That is #1329. Either fix the spec and delete the entry, or ` +
                    `re-argue it: confirm the issue is still live, update the reason with what ` +
                    `has been learned, and move the date to the next point the question is ` +
                    `answerable. Do not bump the date alone.`,
            );
        }
        expect(expired).toEqual([]);
    });

    it('every entry carries a spec, a real title, an issue and a reason', () => {
        for (const f of ledger.flakes) {
            expect(f.spec).toMatch(/\.spec\.ts$/);
            expect(f.title.length).toBeGreaterThan(8);
            expect(Number.isInteger(f.issue)).toBe(true);
            expect(f.firstSeen).toMatch(/^\d{4}-\d{2}-\d{2}$/);
            // A name without a reason is an excuse. 120 chars is roughly one
            // real sentence about what was measured.
            expect(f.reason.length).toBeGreaterThan(120);
        }
    });

    it('no duplicate entries', () => {
        const keys = ledger.flakes.map((f) => `${f.spec}::${f.title}`);
        expect(new Set(keys).size).toBe(keys.length);
    });

    it('every ledgered spec FILE still exists', () => {
        const basenames = new Set(E2E_SPECS.map((f) => path.basename(f)));
        const missing = ledger.flakes.filter((f) => !basenames.has(f.spec));
        expect(missing.map((f) => f.spec)).toEqual([]);
    });

    it('every ledgered TITLE still occurs in its spec — a rename cannot widen the excuse', () => {
        // The load-bearing one. A title that no longer matches its own test is
        // either dead (harmless but misleading) or, if it was shortened,
        // matching a DIFFERENT test and excusing a flake nobody ledgered.
        const orphaned: string[] = [];
        for (const f of ledger.flakes) {
            const file = E2E_SPECS.find((p) => path.basename(p) === f.spec);
            if (!file) continue; // covered by the previous test
            if (!fs.readFileSync(file, 'utf8').includes(f.title)) {
                orphaned.push(`${f.spec} :: "${f.title}"`);
            }
        }
        expect(orphaned).toEqual([]);
    });

    it('no ledgered test sits in a NO-RETRY block — the ledger cannot absorb one', () => {
        // #1570. The ledger's mechanism is that a retry absorbs the flake and
        // `ci.yml` downgrades the RECOVERED attempt to a `::notice`. A test in a
        // `describe.configure({ retries: 0 })` block has no recovered attempt
        // to classify, so the failure is terminal — spec, shard, `E2E`, main
        // red — and its ledger entry does nothing but change an annotation on a
        // run that already went red.
        //
        // Measured before this existed: `theme-first-paint.spec.ts` was
        // ledgered under #1329 AND opted out of retries, and reddened main on
        // `9267966bc` with 1 failed / 89 passed and zero retry attempts. Its
        // own entry even reads "attempt 1 red, attempt 2 green on the IDENTICAL
        // commit", which cannot have been two attempts under `retries: 0` — it
        // was two RUNS, and that wording is part of why the gap went unseen.
        //
        // The failure here is a CHOICE, not a bug to route around: either the
        // test can be retried (give it retries back and say why they stay on)
        // or it cannot (a retry would leave something half-done — then the
        // ledger is the wrong tool and the flake needs fixing).
        const offenders: string[] = [];
        for (const f of ledger.flakes) {
            const file = E2E_SPECS.find((p) => path.basename(p) === f.spec);
            if (!file) continue; // covered above
            const code = blankNonCode(fs.readFileSync(file, 'utf8'));
            const at = code.indexOf(f.title);
            if (at < 0) continue; // covered by the orphaned-title test above
            if (NO_RETRY.test(code.slice(0, at))) offenders.push(`${f.spec} :: "${f.title}"`);
        }

        expect(offenders).toEqual([]);
    });

    it('the no-retry detector has teeth, and reads CODE not comments', () => {
        // Comments are removed by `blankNonCode`, the shared state-aware
        // scanner — not a local regex pair. My first version here was a local
        // stripper running BLOCK comments before LINE ones, and
        // `comment-stripper-order` (#1442/#1497) failed it, correctly: that
        // order lets a line comment CONTAINING a block-open swallow every real
        // line to the next close marker. I had the justification exactly
        // inverted in a comment defending it. `blankNonCode` also preserves
        // character positions, which the index arithmetic below relies on.
        // Four cases, because three of them are ways to pass for the wrong
        // reason. The comment case is not hypothetical: the fix for #1570
        // left the words `retries: 0` in a comment EXPLAINING the removal, so
        // a detector matching raw source would fail on the very change that
        // fixed it — and the obvious response would be to delete the
        // explanation.
        const WITH = `test.describe('x', () => {\n  test.describe.configure({ retries: 0 });\n  test('the title', () => {});\n});`;
        const WITHOUT = `test.describe('x', () => {\n  test('the title', () => {});\n});`;
        const COMMENTED = `test.describe('x', () => {\n  // we removed test.describe.configure({ retries: 0 }) here\n  test('the title', () => {});\n});`;
        const BLOCK_COMMENTED = `/* retries: 0 */\ntest.describe('x', () => {\n  test('the title', () => {});\n});`;
        const before = (src: string) => {
            const code = blankNonCode(src);
            return NO_RETRY.test(code.slice(0, code.indexOf('the title')));
        };

        expect(before(WITH)).toBe(true);
        expect(before(WITHOUT)).toBe(false);
        expect(before(COMMENTED)).toBe(false);
        expect(before(BLOCK_COMMENTED)).toBe(false);
    });

    it('a title matches ONLY its own test, not a sibling in the same file', () => {
        // The widening hazard, asserted rather than trusted: for each entry,
        // no OTHER `test('...')` title in the same file may contain it.
        const collisions: string[] = [];
        for (const f of ledger.flakes) {
            const file = E2E_SPECS.find((p) => path.basename(p) === f.spec);
            if (!file) continue;
            const titles = [
                ...fs.readFileSync(file, 'utf8').matchAll(/\btest\(\s*[`'"]([^`'"]+)[`'"]/g),
            ].map((m) => m[1]);
            const hits = titles.filter((t) => t.includes(f.title));
            if (hits.length > 1) collisions.push(`${f.spec} :: "${f.title}" matches ${hits.length}`);
        }
        expect(collisions).toEqual([]);
    });

    // ── The rule, executed ────────────────────────────────────────────

    /*
     * The matching rule is tested against a FIXED ledger, not the live one.
     * These two tests used live entries as their fixtures, so pruning a fixed
     * flake (#1076 and #1700, 2026-12-07: 0 occurrences in 30 main runs after
     * #3372, against ~10 in 99 before) broke the tests of the rule rather than
     * any rule. The live ledger is still checked below for what it must NOT
     * excuse any more.
     */
    const FIXTURE: Flake[] = [
        { spec: 'entity-detail-layout.spec.ts', title: 'asset detail page renders the shell', issue: 1076 } as Flake,
        { spec: 'data-table-platform.spec.ts', title: 'Assets row double-click navigates to detail', issue: 1700 } as Flake,
        { spec: 'data-table-platform.spec.ts', title: 'Tasks row double-click navigates to detail', issue: 1700 } as Flake,
        ...ledger.flakes.filter((f) => f.spec === 'ciso-portfolio.spec.ts'),
    ];

    it('classifies real log-line shapes correctly', () => {
        const ledgered =
            '✘  74 [chromium] › tests/e2e/entity-detail-layout.spec.ts:51:9 › EntityDetailLayout › asset detail page renders the shell — breadcrumbs, header, body (18.6s)';
        const unledgered =
            '✘  12 [chromium] › tests/e2e/journal-offline-create.spec.ts:40:9 › Journal › queues an entry while offline (9.1s)';
        // A ledgered FILE but a different TITLE is NOT ledgered.
        const siblingInLedgeredFile =
            '✘  63 [chromium] › tests/e2e/data-table-platform.spec.ts:90:9 › DataTable Platform — Cross-page regression › Tasks page renders DataTable (12.0s)';

        expect(isLedgered(ledgered, FIXTURE)).toBe(true);
        expect(isLedgered(unledgered, FIXTURE)).toBe(false);
        expect(isLedgered(siblingInLedgeredFile, FIXTURE)).toBe(false);
        // Line numbers move — entity-detail-layout went :24 -> :51 inside one
        // PR when a comment block was added above it. Matching must not care.
        expect(isLedgered(ledgered.replace(':51:9', ':24:9'), FIXTURE)).toBe(true);
        // Pruned 2026-12-07 (#1076): a recurrence must now shout as NEW.
        expect(isLedgered(ledgered, ledger.flakes)).toBe(false);
        // An empty ledger classifies everything as new, which is the safe way
        // round and must stay true.
        expect(isLedgered(ledgered, [])).toBe(false);
    });

    it('the WORKFLOW jq agrees with this file on every case — not just textually', () => {
        // The pin below asserts the filter's TEXT. This asserts its BEHAVIOUR,
        // which is a different thing: the two copies could read identically and
        // still disagree, and the one bug this classification has actually had
        // was of exactly that kind (`.spec` inside contains() resolving against
        // the string input, so every line read as unledgered while the text
        // looked right).
        const ledgerJson = JSON.stringify({ ...ledger, flakes: FIXTURE });
        const cases: Array<[string, boolean]> = [
            [
                '✘  74 [chromium] › tests/e2e/entity-detail-layout.spec.ts:51:9 › EntityDetailLayout › asset detail page renders the shell — breadcrumbs, header, body (18.6s)',
                true,
            ],
            [
                '✘  12 [chromium] › tests/e2e/journal-offline-create.spec.ts:40:9 › Journal › queues an entry while offline (9.1s)',
                false,
            ],
            [
                '✘  63 [chromium] › tests/e2e/data-table-platform.spec.ts:90:9 › DataTable Platform — Cross-page regression › Tasks page renders DataTable (12.0s)',
                false,
            ],
            // #1329's additions, including the ciso-portfolio case that was
            // reading as NEW on every run because only its sibling was ledgered.
            //
            // The tooltip-and-copy entry was PRUNED on 2026-11-16 (#1862: zero
            // occurrences in 99 main runs against a prior rate near 1-in-12),
            // so this line must now read UNLEDGERED. Kept as a case rather than
            // deleted: it is the only one that would catch a prune being undone
            // by accident, and the direction of the mistake matters — a pruned
            // flake that recurs raises a loud NEW-flake warning, which is the
            // failure direction this repo wants.
            [
                '✘  20 [chromium] › tests/e2e/tooltip-and-copy.spec.ts:158:9 › Epic 56 — tooltip + copy primitives › task detail header — task.key is copyable via CopyText (32.9s)',
                false,
            ],
            [
                '✘  55 [chromium] › tests/e2e/ciso-portfolio.spec.ts:183:9 › CISO portfolio journey (Epic O-4) › F — read-only invariant: AUDITOR cannot create tenant-level records (20.0s)',
                true,
            ],
            // BOTH DIRECTIONS of the sibling pair in data-table-platform, which
            // is the fail-open this ledger's docblock warns about and the reason
            // the Assets case went unledgered for as long as it did. Matching is
            // spec file + title SUBSTRING, so two tests whose titles differ only
            // in their leading noun are distinguished ONLY by that noun. If
            // either title is ever shortened to a common prefix — 'row
            // double-click navigates to detail' — one entry starts excusing both
            // tests and these two cases are what fails.
            [
                '✘  69 [chromium] › tests/e2e/data-table-platform.spec.ts:171:9 › DataTable Platform — Row click navigation › Assets row double-click navigates to detail (17.6s)',
                true,
            ],
            [
                '✘  70 [chromium] › tests/e2e/data-table-platform.spec.ts:225:9 › DataTable Platform — Row click navigation › Tasks row double-click navigates to detail (17.7s)',
                true,
            ],
        ];

        // Positive control FIRST: if jq cannot classify anything as ledgered,
        // every `false` expectation below passes for the wrong reason — which is
        // the precise shape of the bug this test exists for.
        expect(cases.some(([, want]) => want)).toBe(true);
        expect(isLedgeredByJq(cases[0][0], ledgerJson)).toBe(true);

        for (const [line, want] of cases) {
            expect(isLedgeredByJq(line, ledgerJson)).toBe(want);
            // ...and the two implementations agree, which is the drift check.
            expect(isLedgered(line, FIXTURE)).toBe(want);
        }
        // The pruned entries no longer excuse anything in the LIVE ledger, by
        // either implementation: a recurrence raises a NEW-flake warning.
        const live = JSON.stringify(ledger);
        for (const [line] of cases.filter(([l]) => !l.includes('ciso-portfolio'))) {
            expect(isLedgeredByJq(line, live)).toBe(false);
            expect(isLedgered(line, ledger.flakes)).toBe(false);
        }
    });

    // ── The workflow uses this rule ───────────────────────────────────

    it('control: the body extractor returns a real body, not an empty slice', () => {
        /*
         * `ledgeredTestBody` is this section's selector. An extraction that
         * returned `''` would make every `toContain` below vacuous, and the
         * assertions would pass whatever the specs do — the failure mode that
         * `selector-teeth` exists to catch and that an `it()`-inline selector
         * hides. Proved on a real entry plus a deliberate miss.
         */
        const f = ledger.flakes[0] as Flake;
        const file = E2E_SPECS.find((p) => path.basename(p) === f.spec);
        expect(file).toBeDefined();
        const body = ledgeredTestBody(fs.readFileSync(file as string, 'utf8'), f.title);
        expect(body.length).toBeGreaterThan(200);
        expect(body.startsWith('{')).toBe(true);
        expect(body.endsWith('}')).toBe(true);
        // …and a title that is not there yields nothing rather than a
        // plausible-looking slice of the wrong test.
        expect(ledgeredTestBody(fs.readFileSync(file as string, 'utf8'), 'no such title here')).toBe('');
    });

    it('every ledgered NAVIGATION flake carries both diagnostics', () => {
        /*
         * #1862. `tooltip-and-copy.spec.ts` was ledgered on 2026-10-06 and its
         * captures stayed ambiguous for a month, because it lacked the two
         * instruments its two siblings already had — its own failure output
         * said `url changes: NOT INSTRUMENTED` and `row gestures: (not
         * instrumented)`. A flake that recurs about once in thirteen runs
         * cannot afford to waste a capture.
         *
         * The population is DERIVED, not listed: a ledgered test counts as a
         * navigation flake when it awaits a route transition. That keeps the
         * rule off entries it cannot apply to — `ciso-portfolio`'s read-only
         * AUDITOR invariant performs no navigation, and its own ledger entry
         * records that it CANNOT exhibit this shape — without an exemption
         * list anyone has to remember to prune.
         */
        const population: string[] = [];
        const missing: string[] = [];
        for (const f of ledger.flakes) {
            const file = E2E_SPECS.find((p) => path.basename(p) === f.spec);
            if (!file) continue; // a missing spec file is a different test's job
            const body = ledgeredTestBody(fs.readFileSync(file, 'utf8'), f.title);
            if (!body.includes(`${TRANSITION_HELPER}(`)) continue;
            population.push(`${f.spec} :: ${f.title}`);
            const absent = REQUIRED_INSTRUMENTS.filter((h) => !body.includes(`${h}(`));
            if (absent.length > 0) {
                missing.push(`${f.spec} :: "${f.title}" lacks ${absent.join(' + ')}`);
            }
        }

        console.log(
            `[flake-instruments] ${population.length} of ${ledger.flakes.length} ledgered ` +
                `entr(y/ies) await a route transition and must carry both diagnostics`,
        );

        // The population is EMPTY since #1076/#1700 were pruned (2026-12-07):
        // the one remaining entry performs no navigation. So the floor that
        // stood here is replaced by a control proving the SELECTOR still finds
        // a transition in a test known to await one — otherwise an extraction
        // that stopped matching would pass over nothing, silently.
        const control = ledgeredTestBody(
            fs.readFileSync(E2E_SPECS.find((p) => path.basename(p) === 'data-table-platform.spec.ts') as string, 'utf8'),
            'Tasks row double-click navigates to detail',
        );
        expect(control.includes(`${TRANSITION_HELPER}(`)).toBe(true);

        if (missing.length > 0) {
            throw new Error(
                `A ledgered navigation flake is missing its diagnostics:\n\n` +
                    missing.map((m) => `  ${m}`).join('\n') +
                    `\n\nCall them before the gesture:\n` +
                    `  await instrumentRowGestures(page);\n` +
                    `  await instrumentUrlChanges(page);\n\n` +
                    `Without them a capture cannot tell "the gesture never dispatched" ` +
                    `from "it dispatched and nothing navigated" from "it navigated and ` +
                    `something navigated back" — and these entries have been seen in ` +
                    `all three states, in the SAME run, giving opposite answers. ` +
                    `A flake recurring about once in thirteen runs cannot afford an ` +
                    `ambiguous capture.`,
            );
        }
        expect(missing).toEqual([]);
    });

    it('ci.yml reads the ledger and splits notice from warning', () => {
        expect(workflow).toContain(LEDGER_REL);
        // The `. as $f` capture is the correction that made this work at all: a
        // bare `.spec` inside contains() resolves against the STRING input and
        // errors, which read as "unledgered" for every line.
        expect(workflow).toContain(
            '.flakes | any(. as $f | ($l | contains($f.spec)) and ($l | contains($f.title)))',
        );
        expect(workflow).toContain('::notice::flaky (known, see');
        expect(workflow).toContain('::warning::NEW flake, not in');
        // A missing ledger must say so rather than silently classifying.
        expect(workflow).toMatch(/is missing, so every flake below reads as unledgered/);
    });
});
