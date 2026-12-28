/**
 * The Lint gate, with a ceiling — and with SUPPRESSIONS counted (#874).
 *
 * ## What was broken
 *
 * `package.json` ran `eslint .` with no `--max-warnings`. ESLint exits 0 on
 * warnings, `Lint` is a required status context, and `next.config.js:147` sets
 * `eslint.ignoreDuringBuilds: true` so Build does not backstop it. 121 warnings
 * stood and the gate was green over all of them. It had already shipped a real
 * crash: `react-hooks/rules-of-hooks` was `warn`, `GanttChart` called `useMemo`
 * after an early return, ESLint reported it on every run, and CI stayed green
 * (fixed in #872; that rule is now `error` at `eslint.config.mjs:71`).
 *
 * ## Why a ceiling on warnings is NOT enough
 *
 * `errorCount` and `warningCount` both EXCLUDE anything silenced by an inline
 * `eslint-disable` comment — those findings move to `result.suppressedMessages`,
 * which a naive gate never reads. Measured on a clean tree at `0a109317b`:
 *
 *     121 warnings          <- what a --max-warnings ceiling sees
 *   1,580 suppressed        <- what it does not
 *
 * So 93% of this repo's lint findings are already outside any warning ceiling,
 * and 1,416 of the 1,580 are `@typescript-eslint/no-explicit-any` alone. Worse,
 * the channel is open at ERROR severity too: 13 suppressed findings come from
 * rules configured at severity 2, including two `react-hooks/rules-of-hooks`
 * mutes — the exact rule promoted to `error` to stop the #872 crash class.
 *
 * A gate that counts only `warningCount` therefore makes muting the CHEAPEST
 * way to go green: add a disable comment and the number goes down. That is the
 * same defect this repo keeps finding elsewhere — an observable that the
 * healthy path and the broken path both produce.
 *
 * The repo's own `as any` ratchet already reached the opposite conclusion and
 * says so in its failure text (`tests/guardrails/no-explicit-any-ratchet.test.ts`:
 * "The cast still counts toward the baseline") — it counts by scanning text
 * precisely so an `eslint-disable` cannot erase a cast from the tally. This
 * script applies that same rule to lint findings as a whole.
 *
 * ## The invariant
 *
 * **Converting a warning into a suppression must never reduce a number.**
 * Muting a warning moves it from `warnings` to `suppressed`, so the warning
 * ceiling relaxes by one and the suppression ceiling is exceeded by one. The
 * gate fails. Silencing costs exactly as much as leaving it.
 *
 * Ceilings may be LOWERED freely in any PR. Raising one is a visible, reviewable
 * line in the diff — which is the whole mechanism. A drift sentinel forces each
 * ceiling down as findings are genuinely fixed, so slack cannot accumulate and
 * be spent silently later (the same shape as `CURRENT_BASELINE` in the two
 * existing ratchets).
 *
 * ## The file floor
 *
 * A lint run whose config stops resolving reports zero findings and satisfies
 * every ceiling above. An empty selection is a PASS. So the linted-file count
 * has a floor: this gate must fail when it is inspecting nothing, rather than
 * reporting the cleanest run in the project's history.
 */
import { ESLint } from 'eslint';

/** `${relative file path}|${ruleId}` */
export type Severity2Key = string;

export interface Measurement {
    /** Files ESLint actually inspected. Floored, so a collapsed config cannot pass. */
    files: number;
    errors: number;
    warnings: number;
    /** Findings silenced by an inline `eslint-disable*` comment. */
    suppressed: number;
    /** `eslint-disable` directives that suppress NOTHING (#1471). */
    inert: number;
    /** Of those, the ones whose directive carries no `-- reason` text. */
    unjustified: number;
    /** Suppressions of rules configured at severity 2, keyed by file and rule. */
    severity2: Record<Severity2Key, number>;
    /**
     * `no-floating-promises` findings on the #2993 control fixture.
     *
     * Zero means TYPE-AWARE LINTING IS NOT RUNNING, which is the one failure
     * this gate could not otherwise name. See `evaluate`.
     */
    typeAwareControl: number;
}

export interface Limits {
    fileFloor: number;
    warningCeiling: number;
    suppressionCeiling: number;
    inertCeiling: number;
    unjustifiedCeiling: number;
    /** Exact expected counts. Both a new mute and a removed one fail, so the map stays true. */
    severity2: Record<Severity2Key, number>;
    /** How far a ceiling may sit above reality before it must be ratcheted down. */
    slack: number;
}

/**
 * Measured on a clean tree at `0a109317b` with the same single ESLint pass this
 * script performs. Every number here is reproducible by running the script.
 *
 * To LOWER a ceiling after genuinely fixing findings: run `npm run lint`, take
 * the reported actual, and set the ceiling to it in the same PR.
 */
export const LIMITS: Limits = {
    // 3,868 files linted today. The floor is not a target — it exists only to
    // separate "nothing is wrong" from "nothing was examined", so it sits well
    // below the real count and still catches a config that stops resolving.
    fileFloor: 3400,
    // 82 today, down from 120: 33 `no-explicit-any` and 5
    // `no-location-assign-relative-destination` findings were FIXED (not muted
    // — `suppressed` is unchanged at 1577, which is the check that proves it).
    //
    // 107 rather than 82, and that is a DELIBERATE departure from the docblock
    // above, which says to set a lowered ceiling to the reported actual. At
    // gap 0 any PR that adds one warning goes red, which is the ratchet working
    // — but it also means two concurrent PRs cannot both land, and that cost is
    // measured rather than hypothetical: three PRs in flight on 2026-10-02 had
    // to be merged one at a time with the union re-verified at each step. 25 is
    // the most the drift sentinel permits (`slack` below), so this banks the
    // maximum headroom the gate itself sanctions and no more.
    //
    // The ratchet still moved 13 points down and cannot move back up without a
    // visible line in a diff. Lower this toward 82 as warnings are fixed; the
    // sentinel will force the issue once the gap exceeds 25 again.
    //
    // 107 -> 106, because the drift sentinel fired: actual fell to 81 and a
    // gap of 26 exceeds `slack`. The three fixes were #1723/#1724/#1727's
    // siblings landing together -- #1728 cleared the `error-boundaries`
    // finding (85 -> 84) and #1729 cleared three unstable hook dependencies
    // (84 -> 81).
    //
    // 106 and not the 81 the failure message suggests. That message is the
    // generic instruction from the docblock above; the comment block above
    // this line records a DELIBERATE departure from it, with the cost
    // measured rather than assumed -- at gap 0 two concurrent PRs cannot
    // both land, and three in flight on 2026-10-02 had to be merged one at
    // a time with the union re-verified at each step. 81 + 25 is the most
    // the sentinel permits, so this keeps that policy exactly: the ratchet
    // moves DOWN a point and cannot move back up without a visible line in
    // a diff, and the headroom stays at the sanctioned maximum rather than
    // being spent.
    //
    // Lower toward 81 as warnings are fixed; the sentinel forces the issue
    // again the moment the gap exceeds 25.
    //
    // 106 -> 87, and 87 rather than the 62 the failure message suggests. Same
    // departure as the two above, for the same measured reason: 62 + 25 is the
    // most `slack` sanctions, the ratchet moves DOWN 19 points and cannot move
    // back up without a visible line in a diff.
    //
    // What closed the gap was #1471's largest group: 30 of its 81 react-hooks
    // findings were one missing dependency — the i18n translator — and
    // `use-intl` wraps the translator in a `useMemo` keyed on context-derived
    // values, so adding it is behaviour-preserving. Warnings 92 -> 62 with
    // `suppressedFindings` UNMOVED at 1580, which is the figure that separates
    // a fix from a mute and the one #1471 asks for beside any claim.
    //
    // The actual is NOT headroom and should not read as it. At 60: 48 of it is
    // #1471's remaining tranche — 28 `set-state-in-effect`, 9 `refs`, 5
    // `purity`, 2 `immutability`, 4 other missing dependencies — and 12 is
    // everything else. Those 48 are genuinely local and genuinely
    // behavioural, which is what #1471 deferred them for.
    //
    // 87 -> 85, same `actual + 25` policy. Warnings 62 -> 60, and the
    // arithmetic is worth writing down because it is not 62 - 3: three
    // `set-state-in-effect` findings went from `ProcessInspector` (keyed on
    // the selection, so its text mirrors are initial state and the effects are
    // DELETED), while the baseline rose by one — a no-ruleId prose diagnostic
    // in `tests/guards/p6-controls-are-flag-gated.test.ts`, which arrived from
    // another session between my branch point and this rebase. 62 + 1 - 3.
    //
    // react-hooks 51 -> 48. `suppressedFindings` UNMOVED at 1580 again.
    //
    // 85 -> 69, same `actual + 25` policy. Warnings 60 -> 44: three
    // `set-state-in-effect` effects deleted in `ProcessInspector`, two inline
    // reimplementations of `useHydratedNow` replaced by the hook itself
    // (`GreetingHeader`, `FarmTasksClient` — nine other files already read it
    // that way), eight stale `eslint-disable` directives deleted, and two
    // misplaced ones relocated so they suppress what they name.
    // 69 -> 128 for #2993, and this is the one raise in this file that is NOT
    // `actual + 25`. Type-aware linting is enabled for the first time
    // (`no-floating-promises` + `no-misused-promises`, see the block at the end
    // of `eslint.config.mjs`), and a rule the engine never ran contributed
    // nothing to any counter here — which is exactly why #2735's fail-open
    // hazard was invisible to this gate.
    //
    // Measured on the full tree: 129 warnings, of which 77 are the new rules
    // (69 `no-floating-promises`, 8 `no-misused-promises`) and 52 pre-existing.
    // So the raise is +60 over a ceiling that was itself 25 above an actual of
    // 44.
    //
    // ONE of those 69 is deliberate and must never be fixed: the floating
    // promise in `tests/fixtures/type-aware/floating-promise.fixture.ts`, which
    // is the positive control proving these rules still run at all. So this
    // line may be ratcheted down to 53, never to 52.
    //
    // The gap is deliberately ZERO rather than the 25 `slack` sanctions. The
    // point of enabling these rules is to fail on the NEXT floating promise,
    // and 25 points of headroom is 25 of them landing green. The 76 existing
    // findings stay visible and countable, which is what a ratchet is for —
    // lower this line as they are fixed. A `void` prefix is NOT a fix: it
    // silences the rejection rather than handling it, so in a client component
    // it converts a reported finding into an unhandled rejection.
    warningCeiling: 129,
    // Two changes landed on this line and both reasons stand.
    //
    // #1376 LOWERED it 1580 -> 1578: the retired `/api/auth/register` carried
    // two eslint-disable directives, and a ceiling left above the live count
    // is room for silent re-additions.
    //
    // The terms-consent interstitial then RAISED it, for the file-level
    // `no-explicit-any` disable on tests/unit/terms-consent-gate.test.ts —
    // this codebase's standard shape for a middleware harness, which
    // `person-path-parity` and `mfa-gate-enforced` both carry: driving the
    // REAL middleware needs NextRequest and getToken mocks whose types are
    // not expressible without casts, and the alternative is not testing the
    // gate through the real middleware at all.
    //
    // The value is the MEASURED count on the merged tree, not 1578 plus a
    // predicted delta — a shared ratchet raised to a projected total fails for
    // whoever merges second.
    // LOWERED 1586 -> 1582 and 461 -> 450 (#1946, #1730). Four
    // `react-hooks/purity` directives went away rather than being explained:
    // the four grain clients dated their SSR payload with `Date.now()` during
    // a client render, and now take the server's `fetchedAt` as a prop, so
    // nothing impure is called during render and there is nothing to mute.
    //
    // Both numbers are the MEASURED count on this branch, not a predicted
    // delta — the note above is right that a shared ratchet set to a
    // projection fails whoever merges second. The unjustified drop is larger
    // than the four directives removed: #1730 recorded 453 against a limit of
    // 461 on an older main, so some of that slack predates this change and
    // this is simply the first diff to close it.
    //
    // 1582 -> 1584, and this RISES, which this gate normally treats as a cost.
    // Stated because the hint demands it, and because the arithmetic is
    // counter-intuitive: this counter reads eslint's `suppressedMessages` —
    // findings ACTUALLY suppressed — not occurrences of `eslint-disable` in
    // the text.
    //
    // So #1471's directive sweep moved it in two directions at once. Eight
    // STALE directives were deleted and changed this number by ZERO: they
    // suppressed nothing, which is exactly why eslint reported them unused.
    // Two MISPLACED ones were relocated onto the line they govern and each
    // added 1, because a directive that finally works suppresses a finding
    // that was previously an unsuppressed warning. Two new documented ones in
    // `PersistedProcessCanvas` added the other 2.
    //
    // Net: warnings 60 -> 44, suppressed 1580 -> 1584. The total debt did not
    // grow; four findings moved from "reported as a warning, with a dead
    // directive beside them claiming otherwise" to "suppressed, with a reason
    // that is actually in force". `unjustified` is UNMOVED at 403, because
    // every one of the four carries a `--` reason.
    //
    // 1527 -> 1453 (#3470): «Процеси» was retired and 74 suppressions went
    // with the files that carried them — the canvas components in phase 1, the
    // rule engine and the process-map usecases in phase 2. The slack check is
    // what forced this line: the ceiling alone passed at 1527 against a live
    // 1453, which is 74 free slots for a new suppression to arrive in
    // unnoticed. Nothing was JUSTIFIED here and nothing was fixed; the debt
    // was deleted along with its code, and the ceiling records where the debt
    // now actually sits.
    //
    // 1453 -> 1444 (#3484): the access-review surface, the same shape again.
    // 1444 -> 1443 (#2927): `funnel-chart.tsx` lost its file-level
    // `exhaustive-deps` disable, because its ONE suppressed finding was an
    // excess `steps` dependency on a memo over a module-level function — fixed,
    // so the disable became inert and this gate said so. A deletion is not
    // progress in general, but this one is: one fewer blanket over a file, and
    // the eight that remain now describe what they actually suppress.
    // The `unjustifiedCeiling` moved too (376 -> 359), which its own slack
    // check caught separately — nine suppressions and seventeen unjustified
    // ones left with two retirements in two days, and neither number would
    // have moved if the deletion had been the only thing recorded.
    // 1443 -> 1444 (#3664): the map marker's photo in `FarmMarkers.tsx` is
    // an `<img>` of an authenticated API route — `next/image` would proxy it
    // through the optimiser, which carries no session — so it disables
    // `@next/next/no-img-element` WITH a reason, as the farm logo and the
    // promotion image already do. Justified, so `unjustifiedCeiling` stays.
    // 1444 -> 1443: the SAML options are typed as the library's own config, so
    // the `any` that hid a misnamed certificate key is gone with its disable.
    // 1405 -> 1398 (#2927): the eight remaining file-level `exhaustive-deps`
    // disables under `components/ui` are gone. Of the 21 findings they hid, 7
    // were fixed; the other 14 are muted on their own line with the reason.
    suppressionCeiling: 1398,
    /**
     * `eslint-disable` directives that suppress nothing. ZERO, and it stays.
     *
     * ESLint has always reported these — "Unused eslint-disable directive (no
     * problems were reported from 'X')" — and nothing failed on them, so they
     * accumulated. #1471 found TEN, and two of those were worse than dead
     * weight: the rule they named WAS firing, two lines below, because the
     * directive sat on the wrong line.
     *
     *   • `LeasePaymentsPanel` — above the `useEffect(`, while the finding is
     *     reported on the `void load(…)` call inside it.
     *   • `token-refresh-reads-stored-copy` — its own `--` reason wrapped over
     *     three comment lines, so `-next-line` pointed at a comment and the
     *     `as any` four lines down was never covered. (That suite was deleted
     *     in #1986 with the proactive OAuth refresh it tested; the example is
     *     kept because the MECHANISM is what this note is about, and a
     *     wrapped reason still silently un-covers the line below it.)
     *
     * Both carried careful, well-argued reasons doing no work at all, in files
     * that read as though the finding were handled. That is the failure this
     * line exists to stop: not the wasted directive, but the FALSE CLAIM
     * beside a live finding.
     *
     * A ceiling of 0 rather than a count, because unlike the suppression debt
     * there is no legitimate reason to keep one — a directive that suppresses
     * nothing is either stale (delete it) or misplaced (move it).
     */
    inertCeiling: 0,
    // LOWERED 450 -> 432 (#1730). Fourteen `react-hooks` directives got the
    // `-- reason` half they were missing; the drop is 18 rather than 14
    // because a directive can suppress more than one finding on its line.
    //
    // No suppression was REMOVED, so `suppressionCeiling` is unchanged: the
    // mutes were all deliberate and all already explained in surrounding
    // prose — one "ref-as-mailbox" pattern, two render-time ref READS, and a
    // test fixture whose whole point is mutating a ref between renders. What
    // was missing was the machine-readable half, which is the only half this
    // ceiling can see.
    // LOWERED 432 -> 415 (#1730). Seventeen `set-state-in-effect` directives
    // got their `-- reason` half: one shape, an async loader invoked by a
    // mount effect, where the setState lands after an await and so is not the
    // synchronous render cascade the rule is about.
    //
    // Exactly 17, which is the useful part — the `refs` batch moved 18 from
    // 14 directives because some cover two findings on a line, and this one
    // moving 1:1 says each of these governs a single `useEffect` call.
    //
    // LOWERED 376 -> 359 (#3484), and this one is NOT a conversion: seventeen
    // undocumented disables went with the access-review surface. The number
    // matching #1730's seventeen is a coincidence worth flagging so nobody
    // reads it as that batch being repeated.
    unjustifiedCeiling: 359,
    // The 13 error-severity mutes that exist today. `no-explicit-any` is
    // escalated to `error` for the security surface by the override at
    // `eslint.config.mjs:116`, so those mutes turn the repo's STRICTEST scoping
    // off from inside the file it is meant to constrain.
    //
    // `tests/e2e/fixtures.ts` is a genuine plugin false positive — Playwright's
    // `use` fixture parameter read as React's `use()` hook, in a file that
    // imports nothing from React. It wants config scoping rather than a mute;
    // recorded here so the debt is visible instead of invisible.
    severity2: {
        'src/components/ui/table/selection-toolbar.tsx|react/display-name': 1,
        'src/lib/security/pii-middleware.ts|@typescript-eslint/no-explicit-any': 9,
        'tests/e2e/fixtures.ts|react-hooks/rules-of-hooks': 2,
    },
    slack: 25,
};

/** Reduce ESLint's per-file results to the numbers the gate is expressed in. */
/**
 * The file carrying a deliberate floating promise, as the positive control for
 * the type-aware rules (#2993).
 *
 * Relative suffix rather than an absolute path, because `measure` is also
 * called from tests with synthetic results.
 */
export const TYPE_AWARE_CONTROL_FIXTURE =
    'tests/fixtures/type-aware/floating-promise.fixture.ts';

export function measure(results: ESLint.LintResult[], cwd: string): Measurement {
    const m: Measurement = {
        files: 0,
        errors: 0,
        warnings: 0,
        suppressed: 0,
        inert: 0,
        unjustified: 0,
        severity2: {},
        typeAwareControl: 0,
    };
    const prefix = cwd.endsWith('/') ? cwd : `${cwd}/`;

    for (const result of results) {
        m.files += 1;
        m.errors += result.errorCount;
        m.warnings += result.warningCount;

        // An unused directive arrives as an ordinary message with no
        // `ruleId` — it is the linter reporting on the linting, not a rule
        // finding — so it is invisible to a scan of `suppressedMessages`.
        for (const msg of result.messages) {
            if (
                msg.ruleId === null &&
                (msg.message ?? '').startsWith('Unused eslint-disable directive')
            ) {
                m.inert += 1;
            }
        }

        if (result.filePath.endsWith(TYPE_AWARE_CONTROL_FIXTURE)) {
            for (const msg of result.messages) {
                if (msg.ruleId === '@typescript-eslint/no-floating-promises') {
                    m.typeAwareControl += 1;
                }
            }
        }

        for (const msg of result.suppressedMessages ?? []) {
            m.suppressed += 1;

            // ESLint fills `justification` from the `-- reason` half of a
            // directive. Empty means the mute states no reason at all.
            const reasons = (msg.suppressions ?? [])
                .map((s) => (s.justification ?? '').trim())
                .filter((s) => s.length > 0);
            if (reasons.length === 0) m.unjustified += 1;

            // Severity survives suppression, so an error-level mute is
            // identifiable without re-resolving each file's config.
            if (msg.severity === 2) {
                const file = result.filePath.startsWith(prefix)
                    ? result.filePath.slice(prefix.length)
                    : result.filePath;
                const key = `${file}|${msg.ruleId ?? '(no rule)'}`;
                m.severity2[key] = (m.severity2[key] ?? 0) + 1;
            }
        }
    }
    return m;
}

/** Every reason this measurement fails the gate. Empty means pass. */
export function evaluate(m: Measurement, limits: Limits = LIMITS): string[] {
    const failures: string[] = [];

    // FIRST, because it changes how every number below should be read.
    //
    // The type-aware rules (#2993) need a TypeScript program, and when
    // `projectService` stops resolving — a tsconfig edit, a parser major, a
    // renamed root — they report NOTHING. Both rules then contribute zero and
    // every counter here simply gets smaller, which no ceiling can distinguish
    // from the findings having been fixed.
    //
    // Worse, the drift sentinel below would fire with "warnings is 52 but the
    // ceiling is 128 — lower it to 52", and a person following that hint would
    // bank the broken state permanently. So this failure is reported first and
    // says plainly not to do that.
    if (m.typeAwareControl === 0) {
        failures.push(
            `type-aware linting reported NOTHING on its control fixture `
                + `(${TYPE_AWARE_CONTROL_FIXTURE}).\n`
                + `  That file holds a deliberate floating promise, so `
                + `\`@typescript-eslint/no-floating-promises\` must report at least one\n`
                + `  finding there. Zero means the rules are not running at all — check `
                + `\`projectService\` and\n`
                + `  \`tsconfigRootDir\` in the last block of eslint.config.mjs, and that `
                + `tsconfig.json still\n`
                + `  includes tests/. DO NOT lower any ceiling to match the smaller `
                + `counts: every number\n`
                + `  in the table above is understated while this is zero.`,
        );
    }

    // Checked FIRST. Every count below is a selection, and an empty selection
    // satisfies every ceiling — so "did we look at anything?" has to be settled
    // before any number derived from looking is believed.
    if (m.files < limits.fileFloor) {
        failures.push(
            `Only ${m.files} files were linted (floor ${limits.fileFloor}).\n` +
                `  This is not a clean result — it is a run that inspected almost nothing.\n` +
                `  Check the flat config's ignores and that the working directory is the repo root.`,
        );
    }

    if (m.errors > 0) {
        failures.push(`${m.errors} ESLint error(s). Errors are never allowed.`);
    }

    const ceilings: Array<{ label: string; actual: number; ceiling: number; hint: string }> = [
        {
            label: 'warnings',
            actual: m.warnings,
            ceiling: limits.warningCeiling,
            hint: 'Fix the finding. Silencing it moves it to the suppression count below, which does NOT reduce the total.',
        },
        {
            label: 'inert `eslint-disable`s',
            actual: m.inert,
            ceiling: limits.inertCeiling,
            hint:
                'A directive that suppresses nothing is stale (delete it) or MISPLACED (move it onto the '
                + 'line the finding is reported on). Watch for the second: eslint then reports the rule '
                + 'firing nearby AND the directive as unused, and a reason that reads as settled is doing '
                + 'nothing (#1471).',
        },
        {
            label: 'suppressed findings',
            actual: m.suppressed,
            ceiling: limits.suppressionCeiling,
            hint: 'A new `eslint-disable` costs the same as a new warning. Fix the finding, or raise this ceiling explicitly in the diff and say why.',
        },
        {
            label: 'suppressions with no `-- reason`',
            actual: m.unjustified,
            ceiling: limits.unjustifiedCeiling,
            hint: 'Write the reason into the directive: `// eslint-disable-next-line rule -- why this is safe here`.',
        },
    ];

    for (const c of ceilings) {
        if (c.actual > c.ceiling) {
            failures.push(
                `${c.label}: ${c.actual} (ceiling ${c.ceiling}, +${c.actual - c.ceiling})\n  ${c.hint}`,
            );
        }
    }

    // Error-severity mutes are few enough to track exactly, and each one turns
    // off a rule the config says must never be violated. Exact match in BOTH
    // directions: a new mute fails, and a removed one fails until the map is
    // updated, so the list cannot quietly stop describing the tree.
    const keys = new Set([...Object.keys(m.severity2), ...Object.keys(limits.severity2)]);
    for (const key of [...keys].sort()) {
        const actual = m.severity2[key] ?? 0;
        const allowed = limits.severity2[key] ?? 0;
        if (actual > allowed) {
            failures.push(
                `error-severity rule muted: ${key} — ${actual} suppression(s), ${allowed} recorded.\n` +
                    `  This rule is configured at severity 2, so the config says it must never be violated.\n` +
                    `  Fix it, or scope the rule in eslint.config.mjs. Recording a new mute here needs a stated reason in review.`,
            );
        } else if (actual < allowed) {
            failures.push(
                `error-severity mute removed: ${key} — ${actual} left, ${allowed} recorded.\n` +
                    `  Good news. Update LIMITS.severity2 in scripts/lint-ceiling.ts so the map stays accurate.`,
            );
        }
    }

    // Drift sentinels. A ceiling far above reality has stopped ratcheting, and
    // the gap is headroom a future regression spends without going red.
    const sentinels: Array<{ label: string; actual: number; ceiling: number; field: string }> = [
        { label: 'warnings', actual: m.warnings, ceiling: limits.warningCeiling, field: 'warningCeiling' },
        { label: 'suppressed', actual: m.suppressed, ceiling: limits.suppressionCeiling, field: 'suppressionCeiling' },
        { label: 'unjustified', actual: m.unjustified, ceiling: limits.unjustifiedCeiling, field: 'unjustifiedCeiling' },
    ];
    for (const s of sentinels) {
        const gap = s.ceiling - s.actual;
        if (gap > limits.slack) {
            failures.push(
                `ratchet has slack: ${s.label} is ${s.actual} but the ceiling is ${s.ceiling} (gap ${gap}, max ${limits.slack}).\n` +
                    `  Lower LIMITS.${s.field} to ${s.actual} in scripts/lint-ceiling.ts so the gap cannot be spent by a later regression.`,
            );
        }
    }

    return failures;
}

/** The measured-vs-ceiling table. Printed on success too — a gate should show its work. */
export function report(m: Measurement, limits: Limits = LIMITS): string {
    const row = (label: string, actual: number, ceiling: number, cmp: '≤' | '≥') =>
        `  ${label.padEnd(34)} ${String(actual).padStart(6)}  ${cmp} ${String(ceiling).padStart(6)}`;
    return [
        '',
        '  lint ceiling                       actual    limit',
        '  ' + '-'.repeat(50),
        row('files linted', m.files, limits.fileFloor, '≥'),
        row('errors', m.errors, 0, '≤'),
        row('warnings', m.warnings, limits.warningCeiling, '≤'),
        row('inert `eslint-disable`s', m.inert, limits.inertCeiling, '≤'),
        row('suppressed findings', m.suppressed, limits.suppressionCeiling, '≤'),
        row('  ...without a `-- reason`', m.unjustified, limits.unjustifiedCeiling, '≤'),
        row('  ...of error-severity rules', Object.values(m.severity2).reduce((a, b) => a + b, 0),
            Object.values(limits.severity2).reduce((a, b) => a + b, 0), '≤'),
        row('type-aware control findings', m.typeAwareControl, 1, '≥'),
        '',
    ].join('\n');
}

export async function main(): Promise<number> {
    const cwd = process.cwd();
    const eslint = new ESLint({ cwd });
    const results = await eslint.lintFiles(['.']);

    // Human-readable findings first, so the gate's output is a superset of what
    // `eslint .` used to print rather than a replacement for it.
    const formatter = await eslint.loadFormatter('stylish');
    const text = await formatter.format(results);
    if (text.trim().length > 0) console.log(text);

    const m = measure(results, cwd);
    console.log(report(m));

    const failures = evaluate(m);
    if (failures.length === 0) {
        console.log('  lint ceiling: PASS\n');
        return 0;
    }
    console.error(`  lint ceiling: FAIL — ${failures.length} problem(s)\n`);
    for (const f of failures) console.error(`  • ${f}\n`);
    return 1;
}

// See scripts/rag/ingest-corpus.ts for why this is guarded rather than a bare
// `require.main === module`: the named exports above are imported from a test,
// and `module` is not defined in a real ESM context.
if (typeof module !== 'undefined' && require.main === module) {
    // The exit code, not `process.exit()`: in CI the output is a pipe, and exiting
    // dropped what was not written yet: the last lines, which say what failed.
    main()
        .then((code) => {
            process.exitCode = code;
        })
        .catch((err) => {
            console.error('lint ceiling failed to run:', err);
            process.exitCode = 1;
        });
}
