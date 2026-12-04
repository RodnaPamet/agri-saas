/**
 * The Lighthouse gate's own shell, EXECUTED — #2207.
 *
 * ## Why this runs the loop instead of reading it
 *
 * The gate's pass/fail semantics live in about twenty lines of bash inside a
 * workflow, and #2207 is a case where those semantics were wrong in a way no
 * amount of reading caught: a single 5-run median was treated as final on a
 * page whose LCP is bimodal across the bound. The fix — a breach must
 * reproduce before it fails the job — is control flow, and control flow
 * asserted by grepping the script for `breaches` would pass against a loop
 * that increments the counter and never reads it.
 *
 * So this extracts the step's `run:` block from the workflow, substitutes a
 * STUB for the lhci invocation, and runs the real loop under bash. Every
 * assertion below is about what the gate did, not about what it says.
 *
 * ## What the stub replaces, and what it must not
 *
 * Only the `timeout … npx @lhci/cli …` line is replaced, by a function that
 * pops the next scripted outcome and writes the canned log the real tool would
 * have written. The loop, the counter, the branches, the exits and the
 * annotations are the workflow's own text. `sleep` is stubbed to return at
 * once so three attempts cost no wall-clock, and the script runs in a temp
 * directory because it begins with `rm -rf .lighthouseci`.
 *
 * If the extraction ever stops finding the step or the lhci line, these tests
 * FAIL rather than skip — an extraction that silently empties would make every
 * assertion here pass over nothing, which is the defect this file exists to
 * prevent one level down.
 */
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as yaml from 'yaml';

const WORKFLOW = path.resolve(__dirname, '../../.github/workflows/lighthouse.yml');
const STEP_NAME = 'Gate: Lighthouse mobile budget';

/** The step's shell, straight from the workflow. */
function gateScript(): string {
    const doc = yaml.parse(fs.readFileSync(WORKFLOW, 'utf8')) as {
        jobs: Record<string, { steps?: Array<{ name?: string; run?: string }> }>;
    };
    const steps = Object.values(doc.jobs).flatMap((j) => j.steps ?? []);
    const step = steps.find((s) => s.name === STEP_NAME);
    if (!step?.run) {
        throw new Error(
            `"${STEP_NAME}" has no run: block in ${WORKFLOW}. If the step was renamed, `
                + 'update STEP_NAME — do not let this test pass over nothing.',
        );
    }
    return step.run;
}

/** The lhci call, matched from `timeout` to the line that captures its status. */
const LHCI_CALL = /^\s*timeout\s+-k\s+\d+\s+\d+\s+npx[\s\S]*?\|\|\s*status=\$\?\s*$/m;

/**
 * One scripted attempt.
 *
 * `budget` writes the assertion table the gate greps for, so the loop takes
 * the breach branch. `collect` writes a log WITHOUT it, which is how a crashed
 * Chrome looks — the case the retry loop was built for.
 */
type Outcome =
    | { kind: 'pass' }
    | { kind: 'budget'; lcp: number }
    | { kind: 'collect' }
    /** #3328: the tool itself did not run. 137 is SIGKILL (OOM), 127 is not-invocable. */
    | { kind: 'toolchain'; code: 127 | 137 };

const ASSERTION_TABLE = (lcp: number) =>
    [
        'Checking assertions against 1 URL(s), 5 total run(s)',
        '  X  largest-contentful-paint failure for maxNumericValue assertion',
        '        expected: <=3800',
        `           found: ${lcp}`,
        '      all values: 2066.278, 4105.168, 4121.923, 4124.123, 4281.702',
    ].join('\\n');

/**
 * `npxCache` names the directory the loop is told to purge (#3328), always
 * created INSIDE the temp directory:
 *   - omitted  → `npm-cache/_npx`, which matches the workflow's path guard, so
 *                the loop should delete it; `cacheGone` then makes the purge
 *                OBSERVABLE rather than merely announced.
 *   - a name   → used instead, to exercise the guard (e.g. one not ending in
 *                `_npx`, which must survive).
 * It is ALWAYS set, so the loop never runs `npm config get cache` and can
 * never aim `rm -rf` at the real npx cache of whoever runs these tests.
 */
function runGate(outcomes: Outcome[], opts: { npxCache?: string } = {}) {
    const script = gateScript();
    expect(script).toMatch(LHCI_CALL); // extraction is not vacuous
    const stubbed = script.replace(LHCI_CALL, '            lhci_stub || status=$?');

    const cases = outcomes
        .map((o, i) => {
            const body =
                o.kind === 'budget'
                    ? `printf '%b\\n' "${ASSERTION_TABLE(o.lcp)}" > "$log"; return 1`
                    : o.kind === 'collect'
                      ? `echo "Run #1...failed! NO_NAVSTART" > "$log"; return 7`
                      : o.kind === 'toolchain'
                        // No assertion table, as a dead toolchain writes no
                        // report — 127 writes npm's own error, 137 nothing.
                        ? `echo "lhci: command not found" > "$log"; return ${o.code}`
                        : `echo "Done running Lighthouse!" > "$log"; return 0`;
            return `      ${i + 1}) ${body} ;;`;
        })
        .join('\n');

    const prelude = [
        'set -u',
        'call=0',
        'lhci_stub() {',
        '  call=$((call + 1))',
        '  case "$call" in',
        cases,
        // An attempt the scenario did not script is a test-authoring error, not
        // a pass. Returning 0 here would quietly convert "the loop ran more
        // times than expected" into a green gate.
        '      *) echo "UNSCRIPTED ATTEMPT $call" >&2; return 99 ;;',
        '  esac',
        '}',
        'sleep() { :; }',
        '',
    ].join('\n');

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lhgate-'));
    const file = path.join(dir, 'gate.sh');
    fs.writeFileSync(file, `${prelude}${stubbed}\n`);
    // `scripts/` is symlinked in rather than running this in the repo root,
    // for two reasons that both bit: the gate calls
    // `node scripts/ci/lighthouse-breach.mjs` by a RELATIVE path, so in a bare
    // temp directory it silently did not run (`|| true` swallowed it, which is
    // the reporter behaving correctly and the test measuring nothing); and the
    // loop opens with `rm -rf .lighthouseci`, which must never be aimed at a
    // real checkout.
    fs.symlinkSync(path.resolve(__dirname, '../../scripts'), path.join(dir, 'scripts'), 'dir');
    // ALWAYS inside the temp directory, and always created. An earlier draft
    // let a test pass an absolute path and used `/tmp` as the
    // does-not-match-the-guard case — which meant that weakening the guard in
    // the workflow would have made this suite `rm -rf /tmp`. A test must not
    // be one mutation away from deleting the machine.
    const cache = path.join(dir, opts.npxCache ?? path.join('npm-cache', '_npx'));
    fs.mkdirSync(cache, { recursive: true });
    fs.writeFileSync(path.join(cache, 'sentinel'), 'a half-fetched @lhci/cli lives here');
    const summaryFile = path.join(dir, 'step-summary.md');
    fs.writeFileSync(summaryFile, '');

    const r = spawnSync('bash', [file], {
        cwd: dir,
        encoding: 'utf8',
        env: { ...process.env, NPX_CACHE_DIR: cache, GITHUB_STEP_SUMMARY: summaryFile },
    });
    // Read both BEFORE the cleanup below, or the assertions grade the rm.
    const cacheGone = !fs.existsSync(cache);
    const summary = fs.readFileSync(summaryFile, 'utf8');
    fs.rmSync(dir, { recursive: true, force: true });
    return { code: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}`, summary, cacheGone };
}

describe('the Lighthouse gate requires a breach to reproduce (#2207)', () => {
    it('extracts a real loop — the control over this whole file', () => {
        const script = gateScript();
        expect(script).toContain('for attempt in 1 2 3');
        expect(script).toContain('Checking assertions against');
        expect(script).toMatch(LHCI_CALL);
    });

    it('passes on the first attempt without mentioning a breach', () => {
        const { code, out } = runGate([{ kind: 'pass' }]);
        expect(code).toBe(0);
        expect(out).toContain('::notice::Lighthouse passed');
        expect(out).not.toContain('breach');
    });

    it('does NOT fail on a single breach — it re-collects', () => {
        // The behaviour #2207 asked for. One breach on a bimodal metric is a
        // draw, not a verdict.
        const { code, out } = runGate([{ kind: 'budget', lcp: 4121.923 }, { kind: 'pass' }]);
        expect(code).toBe(0);
        expect(out).toContain('re-collecting ONCE');
        expect(out).toContain('PASSED on re-collection');
        expect(out).toContain('mode draw');
    });

    it('announces the unreproduced breach rather than hiding it', () => {
        // A silent pass would conceal exactly the flapping this issue opened
        // on: the page sitting close enough to its bound to land either side.
        const { out } = runGate([{ kind: 'budget', lcp: 4121.923 }, { kind: 'pass' }]);
        expect(out).toContain('::warning::');
        expect(out).toContain('sitting close enough to its bound');
    });

    it('still reports the measurement on the first breach', () => {
        // The reporter runs on EVERY breach, not only the fatal one, so a
        // warning that something flapped always carries its numbers.
        const { out } = runGate([{ kind: 'budget', lcp: 4121.923 }, { kind: 'pass' }]);
        expect(out).toContain('largest-contentful-paint');
        expect(out).toContain('bound <=3800 ms');
    });

    it('FAILS when the breach reproduces — a real regression is still caught', () => {
        // #2239's regression breached twice, medians 4122 ms then 4172 ms.
        // This is the case that must stay red.
        const { code, out } = runGate([
            { kind: 'budget', lcp: 4121.923 },
            { kind: 'budget', lcp: 4172.015 },
        ]);
        expect(code).not.toBe(0);
        expect(out).toContain('BUDGET failed TWICE');
        expect(out).toContain('verdict about the page');
        // Both measurements present, so the reader can compare them.
        expect((out.match(/largest-contentful-paint:/g) ?? []).length).toBe(2);
    });

    it('does not spend a third attempt once the breach has reproduced', () => {
        // Exiting on the second breach rather than rolling again is what keeps
        // this from being "retry until it passes". A third scripted attempt
        // would be consumed if the loop continued.
        const { out } = runGate([
            { kind: 'budget', lcp: 4121.923 },
            { kind: 'budget', lcp: 4172.015 },
            { kind: 'pass' },
        ]);
        expect(out).toContain('BUDGET failed TWICE');
        expect(out).not.toContain('::notice::Lighthouse passed');
    });

    it('retries a COLLECTION failure without counting it as a breach', () => {
        // The original #1901 behaviour, which this must not disturb: a run that
        // never navigated produced no data to judge.
        const { code, out } = runGate([{ kind: 'collect' }, { kind: 'pass' }]);
        expect(code).toBe(0);
        expect(out).toContain('COLLECTION failed before assertions');
        expect(out).not.toContain('breach');
        expect(out).not.toContain('mode draw');
    });

    it('fails an unreproduced breach when the attempts ran out', () => {
        // Collection failures eat the attempts, so the reproduction
        // requirement is never tested. Clearing the breach here would let a
        // real regression through whenever the runner is also flaky — an
        // absence reading as success.
        const { code, out } = runGate([
            { kind: 'collect' },
            { kind: 'collect' },
            { kind: 'budget', lcp: 4121.923 },
        ]);
        expect(code).not.toBe(0);
        expect(out).toContain('attempts ran out before it could be re-collected');
        expect(out).toContain('unreproduced breach is unmeasured, not cleared');
        // And it must not misreport itself as a collection failure.
        expect(out).not.toContain('collection failed 3/3');
    });

    it('still reports a pure collection failure as one', () => {
        const { code, out } = runGate([
            { kind: 'collect' },
            { kind: 'collect' },
            { kind: 'collect' },
        ]);
        expect(code).not.toBe(0);
        expect(out).toContain('collection failed 3/3');
        expect(out).not.toContain('unreproduced breach');
    });
});

describe('a toolchain fault is not a budget result (#3328)', () => {
    // #3328: `Lighthouse (mobile budget, login)` went red with
    //   137 (attempt 1/3) -> 127 (2/3) -> 127 (3/3), 294s, nothing measured.
    // 137 is SIGKILL — the runner OOM-killed the collection — and 127 is
    // "command not found", so attempts 2 and 3 could not have succeeded
    // whatever the page did. The CLI arrives via `npx --yes @lhci/cli@…` with
    // no install step, so an OOM during that fetch leaves a partial cache
    // entry which npx will not re-fetch. The loop must reset that precondition
    // before spending an attempt, and must say WHICH failure it is reporting.

    it('purges the npx cache after an OOM kill, and the purge is observable', () => {
        const { code, out, cacheGone } = runGate([{ kind: 'toolchain', code: 137 }, { kind: 'pass' }]);
        expect(out).toContain('TOOLCHAIN fault');
        expect(out).toContain('Purged the npx cache');
        // The assertion that matters. A message saying it purged is not a
        // purge, and an `rm -rf` that silently matched nothing would print the
        // same line.
        expect(cacheGone).toBe(true);
        expect(code).toBe(0);
        expect(out).toContain('::notice::Lighthouse passed');
    });

    it('recovers on the retry, so one OOM does not fail the gate', () => {
        const { code, out } = runGate([{ kind: 'toolchain', code: 137 }, { kind: 'pass' }]);
        expect(code).toBe(0);
        expect(out).not.toContain('TOOLCHAIN is broken');
    });

    it('FAILS FAST on a second fault instead of burning the third attempt', () => {
        // The 294s #3328 recorded was two attempts against a toolchain that
        // could not run. A third scripted attempt here would be consumed if
        // the loop kept going.
        const { code, out } = runGate([
            { kind: 'toolchain', code: 137 },
            { kind: 'toolchain', code: 127 },
            { kind: 'pass' },
        ]);
        expect(out).toContain('TOOLCHAIN is broken');
        expect(code).toBe(127);
        expect(out).not.toContain('::notice::Lighthouse passed');
        // And it must not have been dressed up as a page verdict.
        expect(out).not.toContain('BUDGET');
        expect(out).not.toContain('blew its budget”');
    });

    it('purges ONCE — the flag is what makes the loop terminate', () => {
        const { out } = runGate([
            { kind: 'toolchain', code: 137 },
            { kind: 'toolchain', code: 137 },
            { kind: 'pass' },
        ]);
        expect((out.match(/Purged the npx cache/g) ?? []).length).toBe(1);
    });

    it('refuses to rm a path that is not an npx cache', () => {
        // `npm config get cache` returning empty would otherwise make this
        // `rm -rf /_npx`. The guard requires absolute-and-ending-in-`_npx`.
        const { out, cacheGone } = runGate([{ kind: 'toolchain', code: 137 }, { kind: 'pass' }], {
            npxCache: 'not-an-npx-cache',
        });
        expect(out).toContain('could not locate an npx cache to purge');
        expect(out).not.toContain('Purged the npx cache');
        // Survives — and because it is a real directory, widening the guard in
        // the workflow flips this to `true` and fails here.
        expect(cacheGone).toBe(false);
    });

    it('tells the step summary that nothing was measured, not that a budget failed', () => {
        // The check is named "Lighthouse (mobile budget, <page>)", which is
        // what #3328 records a reader believing. The summary must contradict
        // that reading rather than echo it.
        const { summary } = runGate([
            { kind: 'toolchain', code: 137 },
            { kind: 'toolchain', code: 127 },
        ]);
        expect(summary).toContain('COLLECTION never ran');
        expect(summary).toContain('this is not a budget result');
        expect(summary).not.toContain('BUDGET exceeded');
    });

    it('still calls a reproduced breach a BUDGET result in the summary', () => {
        // The other side of the biconditional: the distinction is only worth
        // anything if the budget case still says budget.
        const { summary } = runGate([
            { kind: 'budget', lcp: 4121.923 },
            { kind: 'budget', lcp: 4172.015 },
        ]);
        expect(summary).toContain('BUDGET exceeded');
        expect(summary).not.toContain('COLLECTION never ran');
    });

    it('says COLLECTION never ran when three collections fail for other reasons', () => {
        const { summary, out } = runGate([{ kind: 'collect' }, { kind: 'collect' }, { kind: 'collect' }]);
        expect(out).toContain('collection failed 3/3');
        expect(summary).toContain('COLLECTION never ran');
    });
});
