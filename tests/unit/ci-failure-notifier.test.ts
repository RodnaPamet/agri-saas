/**
 * The CI-failure notifier must file for real failures, and only for those.
 *
 * WHY THIS FILE EXISTS, stated plainly so it is not "simplified" later:
 *
 * The first version of this notifier (#676) put its decision logic inline in
 * the workflow YAML, where nothing could execute it. It shipped two defects
 * and BOTH fired within two minutes of merging:
 *
 *   1. It treated `cancelled` as a failure. A workflow with a `concurrency`
 *      group keeps only the most recent pending run and cancels the earlier
 *      ones, so four rapid merges to main produced two cancelled `Release`
 *      runs — the queue working exactly as designed — and the notifier filed
 *      an issue about one. That is the accumulating noise the PR body had
 *      promised the design would avoid.
 *
 *   2. It had no ordering guarantee. The issue filed for run 32469042244
 *      (commit d725e214) was closed by run 32469023657 (commit c3581cfb) —
 *      an EARLIER commit whose run simply finished later. A stale success can
 *      close an issue about a newer failure, which is worse than never filing
 *      it, because the queue then looks clean.
 *
 * Both are decision logic, not YAML. So the logic now lives in
 * `.github/scripts/ci-failure-issue.sh` and these tests EXECUTE it against a
 * stubbed `gh`, asserting on the commands it would actually run. No network,
 * no GitHub, no workflow dispatch.
 *
 * The lesson is the one this notifier exists to serve: a mechanism that
 * reports on other people's failures needs to be at least as verifiable as
 * what it watches.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const REPO_ROOT = path.resolve(__dirname, '../..');
const SCRIPT = path.join(REPO_ROOT, '.github/scripts/ci-failure-issue.sh');

interface Scenario {
    /** What `gh issue list --state open` should report: a number, or empty. */
    openIssue?: string;
    /**
     * What `gh issue list --state closed` should report — #2714.
     *
     * SEPARATE from `openIssue` because the whole new behaviour lives in the
     * case where they DIFFER: no open match, a retired one to reopen. The stub
     * answered every `issue list` with one value, so that case was
     * inexpressible — and a harness that cannot express a branch is how the
     * branch ends up asserted by accident, which this file's own `api` stub
     * warns about two fields down.
     */
    closedIssue?: string;
    /**
     * The cancel discriminator, as two numbers, because ONE number cannot
     * express the case that matters (#748).
     *
     * `jobsCreated` is `.jobs | length`; `jobsExecuted` counts the jobs with
     * at least one timestamped step. The old harness had a single
     * `startedJobs` standing for `select(.started_at != null) | length`, and
     * that expression cannot distinguish a job that ran from a job that only
     * ever had a RECORD: the Jobs API sets `started_at` to a placeholder
     * equal to `created_at` before any runner is assigned. So the two reads
     * were identical in the stub and identical in production, and a run whose
     * jobs were cancelled in the queue was reported as a timeout.
     *
     * `jobsExecuted` defaults to `jobsCreated` — a plain budget kill, the
     * shape the old single number always implied.
     */
    jobsCreated?: number;
    jobsExecuted?: number;
    /**
     * Jobs ELIGIBLE to run — `.jobs | length` minus the SKIPPED ones — #2508.
     *
     * Defaults to `jobsCreated`, so every pre-existing case keeps the shape it
     * was written for. A scenario that wants a skipped placeholder in the
     * payload sets this LOWER than `jobsCreated`, which is the real shape of
     * every run with a path filter.
     */
    jobsEligible?: number;
    /**
     * Jobs that have CONCLUDED, carry steps, and report none of them started —
     * a self-inconsistent payload that is still settling (#2508). Defaults to
     * 0, i.e. a settled read.
     */
    jobsSettling?: number;
    /**
     * Overrides the probe numbers with a verbatim answer, so a malformed one
     * can be driven. Exists because the branch that reads a bad answer as
     * "0 jobs" is the SILENT branch.
     */
    rawProbe?: string;
    /** What `gh issue view --json body` should report as the existing body. */
    existingBody?: string;
    /**
     * What `gh issue view --json comments` should report, one body per line —
     * #3153. SEPARATE from `existingBody` on purpose: the two probes ask
     * different questions, and answering one with the other's shape is how the
     * all-clear gate ends up tested by accident. The `gh api` case below
     * already carries that warning for its own two probes.
     */
    existingComments?: string;
    conclusion: string;
    runId: string;
    /**
     * The watched workflow's name. Defaults to a workflow with NO exception on
     * either axis — not in `SUPERSEDED_ONLY` (`Publish image to GHCR`) and not
     * in `FIXED_SUBJECT_WORKFLOWS` (`Release`).
     *
     * It defaulted to `Release` until #2884, when `Release` became the one
     * workflow a green run may not close. Two close tests taking the default
     * silently started asserting the new branch instead of the ordinary one —
     * so the default moved to `CI` rather than those tests being adjusted,
     * because "defaults to a workflow with no exception" is the property every
     * other case in this file leans on.
     */
    wf?: string;
    /**
     * The names of the run's FAILED jobs, as the failed-job probe reports them.
     *
     * Defaults to a single ordinary job, so every pre-existing case in this
     * file keeps exercising the report-it path it was written for. A scenario
     * that wants the suppression branch has to ask for it by name.
     */
    failedJobs?: string[];
    /** Overrides the above with a verbatim answer, to drive a malformed one. */
    rawFailedProbe?: string;
    /** Makes the failed-job probe EXIT NON-ZERO, i.e. the API read failed. */
    failedProbeFails?: boolean;
    /**
     * Overrides `FLAKY_JOBS`. Defaults to leaving it unset, so every other
     * case exercises the value production actually runs with.
     */
    flakyJobs?: string;
    /**
     * How many FAILURE-level check-run annotations each failed job carries
     * (#3494) — the discriminator between a spec that exhausted its retries
     * and one that recovered on a later attempt.
     *
     * Defaults to ZERO, so every pre-existing suppression case keeps meaning
     * "a recovered flake" and keeps asserting the branch it was written for.
     * A scenario that wants a hard failure inside a flaky job asks for it.
     */
    failureAnnotations?: number;
    /** Makes the ANNOTATION probe exit non-zero, i.e. that API read failed. */
    annotationProbeFails?: boolean;
    /** Overrides the annotation count with a verbatim, malformed answer. */
    rawAnnotationProbe?: string;
    /** Overrides the failed-job ID probe with a verbatim answer. */
    rawFailedIdProbe?: string;
    /**
     * Overrides `FIXED_SUBJECT_WORKFLOWS` (#2884). Left unset by default, so
     * every other case runs against the production list — which is what makes
     * "an ordinary workflow still closes" a real assertion rather than one
     * arranged by the harness.
     */
    fixedSubjectWorkflows?: string;
}

/**
 * Runs the real script with a stubbed `gh` that logs every invocation, and
 * returns both the script's stdout and the recorded `gh` calls.
 */
function run(s: Scenario): { out: string; calls: string[] } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notifier-'));
    try {
        const callLog = path.join(dir, 'calls.txt');
        const jobsCreated = s.jobsCreated ?? 0;
        const jobsEligible = s.jobsEligible ?? jobsCreated;
        const jobsExecuted = s.jobsExecuted ?? jobsEligible;
        const jobsSettling = s.jobsSettling ?? 0;
        const failedJobs = s.failedJobs ?? ['Build'];
        // Newlines are squashed to spaces so one gh invocation stays one log
        // line — the issue body is multi-line and would otherwise be split
        // across entries, hiding the marker this test checks for.
        const stub = `#!/usr/bin/env bash
args="$*"
printf '%s\\n' "\${args//$'\\n'/ }" >> ${JSON.stringify(callLog)}
case "$1 $2" in
  "issue list")
    # By STATE, not one answer for both (#2714). --state open and
    # --state closed are two different questions, and the new path asks both.
    # No backticks in here: this whole stub is a TS template literal, and a
    # backtick in a shell comment closes it.
    case "$args" in
      *"--state closed"*) printf '%s' ${JSON.stringify(s.closedIssue ?? '')} ;;
      *)                  printf '%s' ${JSON.stringify(s.openIssue ?? '')} ;;
    esac
    ;;
  "issue view")
    # Two probes, two answers (#3153): the body carries the
    # ci-failure-run marker, the comments carry the all-clear markers.
    case "$args" in
      *"--json comments"*) printf '%s' ${JSON.stringify(s.existingComments ?? '')} ;;
      *)                   printf '%s' ${JSON.stringify(s.existingBody ?? '')} ;;
    esac
    ;;
  api*)
    # TWO different probes reach the gh api stub: the cancel-shape probe
    # (#748) and the failed-job probe (#1472). They are told apart by their jq,
    # because answering one with the other's shape is how a suppression branch
    # ends up tested by accident.
    case "$args" in
      *'join(", ")'*)
        # The #2714 body probe. It shares the flaky probe's
        # select(.conclusion == "failure") filter, so it MUST be matched first
        # and on its own jq — answering it with the other's [length, join("|")]
        # TSV is how a body ends up asserted against the wrong shape, which is
        # exactly what this case block was already warning about.
        ${
            s.failedProbeFails
                ? `exit 1`
                : `printf '%s' ${JSON.stringify(failedJobs.join(', '))}`
        }
        ;;
      *'@csv'*)
        # The #3494 failed-job ID probe. It shares the same
        # select(.conclusion == "failure") filter as the two above, which is
        # why it asks with @csv and is matched on that — three probes behind
        # one filter is how a stub answers one with another's shape.
        ${
            s.failedProbeFails
                ? `exit 1`
                : s.rawFailedIdProbe !== undefined
                  ? `printf '%s' ${JSON.stringify(s.rawFailedIdProbe)}`
                  : `printf '%s' ${JSON.stringify(
                        failedJobs.map((_, i) => `"${900 + i}"`).join(','),
                    )}`
        }
        ;;
      *'check-runs'*)
        # The #3494 annotation probe, one call per failed job id.
        ${
            s.annotationProbeFails
                ? `exit 1`
                : s.rawAnnotationProbe !== undefined
                  ? `printf '%s' ${JSON.stringify(s.rawAnnotationProbe)}`
                  : `printf '%s' '${s.failureAnnotations ?? 0}'`
        }
        ;;
      *'select(.conclusion == "failure")'*)
        ${
            s.failedProbeFails
                ? `exit 1`
                : s.rawFailedProbe !== undefined
                  ? `printf '%s' ${JSON.stringify(s.rawFailedProbe)}`
                  : `printf '%s\\t%s' '${failedJobs.length}' ${JSON.stringify(failedJobs.join('|'))}`
        }
        ;;
      *)
        ${
            s.rawProbe === undefined
                ? `printf '%s\\t%s\\t%s\\t%s' '${jobsCreated}' '${jobsEligible}' '${jobsExecuted}' '${jobsSettling}'`
                : `printf '%s' ${JSON.stringify(s.rawProbe)}`
        }
        ;;
    esac
    ;;
esac
exit 0
`;
        const bin = path.join(dir, 'gh');
        fs.writeFileSync(bin, stub, { mode: 0o755 });

        const out = execFileSync('bash', [SCRIPT], {
            encoding: 'utf8',
            // stderr PIPED, never relayed — this child emits ::error:: and
            // execFileSync forwards a child's stderr to the parent by default,
            // which annotates a PASSING test as a failure. See
            // tests/guards/exec-stderr-is-not-relayed.test.ts (#3532).
            stdio: ['ignore', 'pipe', 'pipe'],
            env: {
                ...process.env,
                GH: bin,
                WF: s.wf ?? 'CI',
                CONCLUSION: s.conclusion,
                RUN_URL: `https://example.invalid/${s.runId}`,
                RUN_ID: s.runId,
                EVENT: 'push',
                // The settle loop sleeps between re-reads; the stub answers
                // instantly, so the suite must not pay three real waits to
                // reach the `unknown` branch.
                SETTLE_SLEEP: '0',
                BRANCH: 'main',
                SHA: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
                REPO: 'RodnaPamet/agri-saas',
                // Only set when the scenario asks, so every other case runs
                // against the shipped default.
                ...(s.flakyJobs === undefined ? {} : { FLAKY_JOBS: s.flakyJobs }),
                ...(s.fixedSubjectWorkflows === undefined
                    ? {}
                    : { FIXED_SUBJECT_WORKFLOWS: s.fixedSubjectWorkflows }),
            },
        });

        const calls = fs.existsSync(callLog)
            ? fs.readFileSync(callLog, 'utf8').split('\n').filter(Boolean)
            : [];
        return { out, calls };
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

const created = (c: string[]) => c.some((l) => l.startsWith('issue create'));
const commented = (c: string[]) => c.some((l) => l.startsWith('issue comment'));
const closed = (c: string[]) => c.some((l) => l.startsWith('issue close'));
const reopened = (c: string[]) => c.some((l) => l.startsWith('issue reopen'));

describe('CI-failure notifier — files for real failures, and only those', () => {
    it('a genuine failure with nothing open FILES one issue', () => {
        const { calls } = run({ conclusion: 'failure', runId: '200' });

        expect(created(calls)).toBe(true);
        expect(commented(calls)).toBe(false);
        // The high-water mark must be embedded, or the ordering guard below
        // has nothing to compare against on the next success.
        expect(calls.find((l) => l.startsWith('issue create'))).toContain('ci-failure-run: 200');
    });

    it('a repeat failure COMMENTS rather than filing a duplicate', () => {
        const { calls } = run({ conclusion: 'failure', runId: '201', openIssue: '42' });

        expect(created(calls)).toBe(false);
        expect(commented(calls)).toBe(true);
        // And refreshes the mark, so a later success must beat the LATEST
        // failure rather than the first one.
        expect(calls.some((l) => l.startsWith('issue edit'))).toBe(true);
    });

    it('a SUPERSEDED cancel files nothing — no job record at all', () => {
        // Defect 1, which fired in production as #680. A `concurrency` group
        // kills the earlier PENDING run, so it reports ZERO jobs — measured on
        // the real run: `gh api .../jobs` returned an empty set.
        const { out, calls } = run({ conclusion: 'cancelled', runId: '202', jobsCreated: 0 });

        expect(created(calls)).toBe(false);
        expect(commented(calls)).toBe(false);
        expect(closed(calls)).toBe(false);
        expect(out).toContain('superseded');
    });

    it('a TIMED-OUT cancel DOES file — jobs ran, and one was killed', () => {
        // The false NEGATIVE that fixing defect 1 created. On 2026-08-21 the
        // Coverage gate hit its 60-minute timeout on three consecutive main
        // pushes; the run concluded `cancelled` with 17 of 18 jobs SUCCEEDING,
        // and this notifier said nothing. A gate that can neither pass nor fail
        // went dark unannounced.
        const { out, calls } = run({
            conclusion: 'cancelled',
            runId: '203',
            jobsCreated: 18,
            jobsExecuted: 18,
        });

        expect(created(calls)).toBe(true);
        expect(out).toContain('budget kill');
    });

    it('a timed-out cancel COMMENTS rather than duplicating, like any failure', () => {
        const { calls } = run({
            conclusion: 'cancelled',
            runId: '204',
            jobsCreated: 18,
            openIssue: '42',
        });

        expect(created(calls)).toBe(false);
        expect(commented(calls)).toBe(true);
    });

    // ── #748: a QUEUE DROP is not a budget kill, and the report must say so ──
    //
    // Measured on run 35754149459 (a main push, 2026-09-22): 21 job records,
    // all 21 with a non-null `started_at`, and only 2 that executed a single
    // step. Nineteen required checks produced no log and no verdict because no
    // runner was ever free — the queue was ~80 jobs deep — and the notifier
    // reported that as `timed_out_or_cancelled`, i.e. as a budget overrun. Two
    // weeks of #748 went into looking for a slow job that was never there.
    //
    // The counts come from the SAME payload, so this costs no extra request.
    it('a QUEUE-DROP cancel files, and names itself a queue drop with the counts', () => {
        const { out, calls } = run({
            conclusion: 'cancelled',
            runId: '206',
            jobsCreated: 21,
            jobsExecuted: 2,
            wf: 'CI',
        });

        // The filing DECISION is unchanged — a main push that lost 19 checks
        // is news. What changes is that the report distinguishes the cause.
        expect(created(calls)).toBe(true);
        expect(out).toContain('queue drop');
        expect(out).not.toContain('budget kill');

        const body = calls.find((l) => l.startsWith('issue create')) ?? '';
        expect(body).toContain('21 created');
        expect(body).toContain('2 executed a step');
        expect(body).toContain('19 never started');
        expect(body).toContain('queue drop');
    });

    it('a BUDGET KILL names itself a budget kill, and never a queue drop', () => {
        // The opposite pole, measured on run 35246281669: 21 of 21 jobs
        // executed, and `CodeQL SAST` was killed at 15m05s against its
        // `timeout-minutes: 15`. Both poles are asserted because a classifier
        // with one tested arm is a constant.
        const { out, calls } = run({
            conclusion: 'cancelled',
            runId: '207',
            jobsCreated: 21,
            jobsExecuted: 21,
            wf: 'CI',
        });

        expect(created(calls)).toBe(true);
        expect(out).toContain('budget kill');
        expect(out).not.toContain('queue drop');

        const body = calls.find((l) => l.startsWith('issue create')) ?? '';
        expect(body).toContain('0 never started');
        expect(body).toContain('budget kill');
    });

    it('the probe reads STEPS, not `started_at` — the field that cannot tell the two apart', () => {
        // The tests above stub `gh`, so they prove the PARSER and the
        // classifier and can say nothing about which field the `--jq` reads.
        // Reverting the expression to `select(.started_at != null)` would make
        // created == executed on every run with job records and every
        // cancellation would read as a budget kill again — with all of the
        // above still green. So the selector itself is pinned here.
        //
        // The live evidence that `started_at` cannot discriminate, for the
        // next reader (both are `gh api .../jobs`, both 21 jobs, both with a
        // non-null `started_at` on all 21):
        //
        //   run 35754149459  queue drop   executed a step:  2
        //   run 35246281669  budget kill  executed a step: 21
        //
        // #2508 added two clauses and they are pinned here for the same
        // reason: each is a REVERT nothing else would catch.
        const src = fs.readFileSync(SCRIPT, 'utf8');
        expect(src).toContain('(.jobs | length)');
        // Reads STEPS. Nested inside the eligibility clause since #2508, so
        // the substring is the step expression rather than the whole select.
        expect(src).toContain('(.steps // []) | map(select(.started_at != null)) | length > 0');
        // And the field that was wrong must not be the whole of the count.
        expect(src).not.toContain('[.jobs[] | select(.started_at != null)] | length');
        // ELIGIBILITY excludes skipped jobs — #2508. Without this a path
        // filter's skipped job counts as "never started" and a settled budget
        // kill reads as a queue drop, which is what run 41100129873 did.
        expect(src).toContain('select(.conclusion != "skipped")');
        // And the SETTLING clause: concluded, has steps, none started.
        expect(src).toContain('(((.steps // []) | length) > 0)');
    });

    it('a SKIPPED job is not a job that never started — #2508', () => {
        // The primary defect, and it did not need an early read to happen.
        // Run 41100129873 was a budget kill: `Load Smoke (k6)` ran all 27
        // steps to success over 13m29s against its own `timeout-minutes: 12`.
        // Read long AFTER it concluded, the payload is 25 jobs / 23 executed,
        // and the two that did not are `conclusion: skipped` matrix
        // placeholders carrying ZERO steps. The old arithmetic made that
        // `never_started = 2` and reported a queue drop — ruling out
        // `timeout-minutes` BY NAME, in bold, in the body a human then acts on.
        const { out, calls } = run({
            conclusion: 'cancelled',
            runId: '2508a',
            jobsCreated: 25,
            jobsEligible: 23,
            jobsExecuted: 23,
        });
        const body = calls.find((l) => l.startsWith('issue create')) ?? '';
        expect(out).toContain('budget kill');
        expect(body).toContain('budget kill');
        expect(body).not.toContain('queue drop');
        // The row still reports what was measured, including the skipped two,
        // so a reader can see why eligible and created differ.
        expect(body).toContain('0 never started');
    });

    it('a genuine queue drop is still reported as one', () => {
        // The control for the test above: excluding skipped must not blunt the
        // discriminator. Run 35754149459 — 21 jobs, none skipped, 2 executed.
        const { out } = run({
            conclusion: 'cancelled',
            runId: '2508b',
            jobsCreated: 21,
            jobsEligible: 21,
            jobsExecuted: 2,
        });
        expect(out).toContain('queue drop');
        expect(out).not.toContain('budget kill');
    });

    it('a payload still SETTLING is reported as unknown, not as either class', () => {
        // #2508's named cause: the script reads ~25s after the run concludes,
        // while GitHub is still writing step records, so "not yet populated"
        // is byte-identical to "never ran". A job that has CONCLUDED, HAS
        // steps, and reports none started is self-inconsistent. Three re-reads
        // and then an honest unknown — `classifyProbe`'s third outcome.
        const { out, calls } = run({
            conclusion: 'cancelled',
            runId: '2508c',
            jobsCreated: 25,
            jobsEligible: 23,
            jobsExecuted: 11,
            jobsSettling: 12,
        });
        const body = calls.find((l) => l.startsWith('issue create')) ?? '';
        expect(out).toContain('still settling');
        expect(body).toContain('unknown');
        // Neither class may be ASSERTED. The bolded form is the assertion;
        // the message names both in prose precisely to say neither is ruled
        // out, so the plain substring is the wrong thing to forbid — my first
        // version of this test forbade it and failed on the disclaimer.
        expect(body).not.toContain('**queue drop**');
        expect(body).not.toContain('**budget kill**');
        expect(body).toContain('Neither a queue drop nor a budget kill can be ruled out');
        // And it points at the thing the wrong class ruled out by name.
        expect(body).toContain('timeout-minutes');
        // The partial counts are deliberately NOT in the body: "11 executed"
        // on an unsettled payload is an unpopulated reading presented as fact,
        // which is the same mistake one level down. The probe-failed branch
        // omits its counts for the same reason.
        expect(body).not.toContain('executed a step ·');
        // And it is still filed — an unreadable shape is not a reason to go
        // quiet about a cancelled run.
        expect(created(calls)).toBe(true);
    });

    it('the settle loop caps each attempt AND still terminates', () => {
        // Renamed and rewritten by #2576. It was called "nothing else polices
        // this one", and its docblock recorded that `ci-retry-loop-timeout`
        // scanned only `.github/workflows` and `.github/actions` so this loop
        // was invisible to it — "removing the cap left it 19/19 green".
        //
        // Both claims are now FALSE. That guardrail scans `.github/scripts`
        // too, and its loop pattern accepts a `*_attempt` counter rather than
        // only `attempt`, which was the second half of the gap: widening the
        // root alone would still have missed `settle_attempt`. Removing the
        // cap now reddens it (2 failed).
        //
        // A test name that asserts a CAUSE outlives the cause, and this one
        // would have gone on telling a reader the population gap was open.
        //
        // The test SURVIVES rather than being deleted, because the two checks
        // are not the same: the guardrail polices the POPULATION — any retry
        // loop in those roots carries a per-attempt cap below its job budget —
        // while the last assertion here is behavioural and unique to this
        // loop. A bounded loop with no break on the settled case would re-read
        // three times on every cancellation, and no population guard would
        // notice.
        const src = fs.readFileSync(SCRIPT, 'utf8');
        expect(src).toMatch(/for settle_attempt in 1 2 3; do/);
        expect(src).toMatch(/timeout\s+\d+\s+"\$GH"\s+api/);
        expect(src).toMatch(/0\)\s*break\s*;;/);
    });

    it('a probe that answers with ONE number is a failed probe, not "0 created"', () => {
        // The suppression branch is reached by `CREATED -eq 0`, so a parser
        // that mis-reads a malformed answer as zero goes SILENT on a real
        // failure. That is the shape of the `|| echo 0` defect this script
        // already carries a comment about; the TSV split gave it a second way
        // to happen, so both halves are validated.
        const { out, calls } = run({
            conclusion: 'cancelled',
            runId: '208',
            rawProbe: 'not-a-number',
            wf: 'CI',
        });

        expect(created(calls)).toBe(true);
        expect(out).toContain('probe');
    });

    it.each(['skipped', 'neutral', 'action_required'])('%s is not a failure either', (c) => {
        const { calls } = run({ conclusion: c, runId: '205' });
        expect(created(calls)).toBe(false);
    });

    it('a NEWER success closes the issue', () => {
        const { calls } = run({
            conclusion: 'success',
            runId: '300',
            openIssue: '42',
            existingBody: '<!-- ci-failure-run: 200 -->',
        });

        expect(commented(calls)).toBe(true);
        expect(closed(calls)).toBe(true);
    });

    it('an OLDER success does NOT close it — this is defect 2, and it fired in production', () => {
        // Run 32469023657 (commit c3581cfb) finished AFTER run 32469042244
        // (commit d725e214) and closed the issue about it. Run ids are
        // monotonic per repo, so the comparison is reliable even when runs
        // conclude out of order.
        const { out, calls } = run({
            conclusion: 'success',
            runId: '100',
            openIssue: '42',
            existingBody: '<!-- ci-failure-run: 200 -->',
        });

        expect(closed(calls)).toBe(false);
        expect(commented(calls)).toBe(false);
        expect(out).toContain('stale success');
    });

    describe('the all-clear is posted ONCE per failure — #3153', () => {
        // Measured on issue #2916: 109 comments, 4 failures and 105
        // all-clears, because a FIXED-SUBJECT workflow is never closed by a
        // green run (#2884) and nothing bounded the COMMENTING. `Release` runs
        // on every push to main, so the two rules multiplied until a real
        // failure would arrive as comment #110 in a thread whose previous 105
        // entries say everything is fine.

        it('the FIRST green after a failure still comments', () => {
            // The control. Without it, a gate that suppressed EVERY all-clear
            // would satisfy the suppression test below and the reader would
            // never be told the workflow recovered.
            const { calls } = run({
                wf: 'Release',
                conclusion: 'success',
                runId: '300',
                openIssue: '42',
                existingBody: '<!-- ci-failure-run: 200 -->',
                existingComments: 'some unrelated human comment',
            });
            expect(commented(calls)).toBe(true);
        });

        it('a LATER green adds nothing, because the all-clear is already there', () => {
            const { out, calls } = run({
                wf: 'Release',
                conclusion: 'success',
                runId: '400',
                openIssue: '42',
                existingBody: '<!-- ci-failure-run: 200 -->',
                existingComments: 'green again\n<!-- ci-green-after: 200 -->',
            });
            expect(commented(calls)).toBe(false);
            expect(closed(calls)).toBe(false);
            expect(out).toContain('already posted');
        });

        it('a NEW failure re-arms it — an all-clear for an OLDER failure does not count', () => {
            // The marker carries WHICH failure it answers, so when
            // `ci-failure-run` moves the next green speaks again. Matching on
            // mere presence of an all-clear would silence the notifier for
            // ever after the first recovery.
            const { calls } = run({
                wf: 'Release',
                conclusion: 'success',
                runId: '600',
                openIssue: '42',
                existingBody: '<!-- ci-failure-run: 500 -->',
                existingComments: 'green again\n<!-- ci-green-after: 200 -->',
            });
            expect(commented(calls)).toBe(true);
        });

        it('a workflow that CLOSES on green is untouched by the gate', () => {
            // The gate sits inside the fixed-subject branch only. An ordinary
            // workflow still comments and closes, which is the behaviour
            // #2884 deliberately left alone.
            const { calls } = run({
                wf: 'Test',
                conclusion: 'success',
                runId: '300',
                openIssue: '42',
                existingBody: '<!-- ci-failure-run: 200 -->',
                existingComments: 'green again\n<!-- ci-green-after: 200 -->',
            });
            expect(commented(calls)).toBe(true);
            expect(closed(calls)).toBe(true);
        });
    });

    it('a FIXED-SUBJECT workflow is NOT closed by a later green run — #2884', () => {
        // `Release` keys its artefacts to a TAG, which never moves, so a green
        // run produces a different tag's SBOM and repairs nothing for the one
        // that failed. On 2026-11-08 four Release runs shipped tags with no
        // SBOM and all four issues went away on the next green — #2882 lasted
        // 27 minutes and was the only record that v12.152.0 had none.
        const { out, calls } = run({
            wf: 'Release',
            conclusion: 'success',
            runId: '300',
            openIssue: '42',
            existingBody: '<!-- ci-failure-run: 200 -->',
        });

        // It still COMMENTS: silence would read as the notifier having missed
        // the recovery, and the reader needs to know the workflow itself is fine.
        expect(commented(calls)).toBe(true);
        expect(closed(calls)).toBe(false);
        expect(out).toContain('subject is FIXED');
    });

    it('and the comment says WHAT to check, not just that it is open', () => {
        // An issue left open with no instruction is the state #2884 describes
        // from the other side: the repair step surviving only in somebody's
        // memory of an incident.
        const { calls } = run({
            wf: 'Release',
            conclusion: 'success',
            runId: '300',
            openIssue: '42',
            existingBody: '<!-- ci-failure-run: 200 -->',
        });
        const comment = calls.find((c) => c.includes('issue comment')) ?? '';
        expect(comment).toContain('gh release view');
        expect(comment).toContain('does not move');
    });

    it('an ORDINARY workflow still closes — the control', () => {
        // Run against the PRODUCTION list, not a harness override, so this
        // asserts the rule is narrow rather than that the stub was set up
        // narrowly. Without it, a list that accidentally matched everything
        // would leave every ci-failure issue open for ever.
        const { calls } = run({
            wf: 'Image tip check',
            conclusion: 'success',
            runId: '300',
            openIssue: '42',
            existingBody: '<!-- ci-failure-run: 200 -->',
        });
        expect(closed(calls)).toBe(true);
    });

    it('a STALE success on a fixed-subject workflow is still stale', () => {
        // Ordering comes FIRST. Otherwise the new branch would comment "green
        // again" on an issue about a newer failure, which is defect 2 wearing
        // a different hat.
        const { out, calls } = run({
            wf: 'Release',
            conclusion: 'success',
            runId: '100',
            openIssue: '42',
            existingBody: '<!-- ci-failure-run: 200 -->',
        });
        expect(commented(calls)).toBe(false);
        expect(closed(calls)).toBe(false);
        expect(out).toContain('stale success');
    });

    it('FIXED_SUBJECT_WORKFLOWS is configurable, and empty means close everything', () => {
        // The same `${VAR-default}` contract FLAKY_JOBS has: an explicit empty
        // must mean "no workflow is fixed-subject", not "use the default".
        const { calls } = run({
            wf: 'Release',
            conclusion: 'success',
            runId: '300',
            openIssue: '42',
            existingBody: '<!-- ci-failure-run: 200 -->',
            fixedSubjectWorkflows: '',
        });
        expect(closed(calls)).toBe(true);
    });

    it('a success with nothing open does nothing at all', () => {
        // The quiet path, and by far the most common one. If this ever starts
        // commenting, every green run on main becomes noise.
        const { calls } = run({ conclusion: 'success', runId: '400' });

        expect(calls.filter((l) => !l.startsWith('issue list'))).toEqual([]);
    });

    it('a success closes an issue that carries NO marker — legacy issues still clear', () => {
        // Issues filed by the first version have no `ci-failure-run` comment.
        // Refusing to close those would strand them open forever.
        const { calls } = run({
            conclusion: 'success',
            runId: '500',
            openIssue: '42',
            existingBody: 'filed by the old version, no marker here',
        });

        expect(closed(calls)).toBe(true);
    });

    // ── #805: `Publish image to GHCR` cancellations are ambiguous ──
    //
    // The `cancelled` discriminator above ("did any job start?") was derived
    // from CI, where a superseded run dies while PENDING. ghcr-publish is a
    // SINGLE-job workflow whose job starts within seconds, so a supersession
    // always finds a started job and would be misreported as a real failure.
    // The case that genuinely matters — main's tip has no image — is answered
    // by image-tip-check.yml asking about STATE, not by this event.
    it('a cancelled ghcr-publish files NOTHING, even with jobs started', () => {
        const { calls } = run({
            conclusion: 'cancelled',
            runId: '300',
            jobsCreated: 1,
            wf: 'Publish image to GHCR',
        });

        expect(created(calls)).toBe(false);
        expect(commented(calls)).toBe(false);
    });

    it('a FAILED ghcr-publish still files — only the ambiguous conclusion is suppressed', () => {
        const { calls } = run({
            conclusion: 'failure',
            runId: '301',
            wf: 'Publish image to GHCR',
        });

        expect(created(calls)).toBe(true);
    });

    it('the exception is scoped: a cancelled CI run still files', () => {
        // Without this, the fix for one workflow would silently blind the
        // notifier to the timeout class it was extended to catch in the
        // first place (the Coverage gate, 2026-08-21).
        const { calls } = run({
            conclusion: 'cancelled',
            runId: '302',
            jobsCreated: 1,
            wf: 'CI',
        });

        expect(created(calls)).toBe(true);
    });
});

/**
 * A run whose ONLY failed jobs are known-flaky is not reported (#1472).
 *
 * The measurement behind this: 20 of the 35 classifiable `ci-failure` issues
 * in the notifier's 39 most recent were the E2E flake and nothing else. 57%.
 * They all self-closed on the next green merge, and the damage was not to the
 * queue's length but to its credibility — #1468 held a real Lint breach that
 * blocked three PRs, stayed open four hours, and was skipped twice because it
 * looked like the other twenty.
 *
 * Every case below exists because suppression is the SILENT branch, and the
 * only way a silent branch earns trust is by being unreachable from every
 * state except the one it is for.
 */
describe('flaky-only failures are not reported, and nothing else is silenced', () => {
    it('a run whose only failed job is E2E files NOTHING', () => {
        const { calls, out } = run({
            conclusion: 'failure',
            runId: '400',
            failedJobs: ['E2E'],
        });

        expect(created(calls)).toBe(false);
        expect(commented(calls)).toBe(false);
        // Suppressed is not the same as invisible. A run nobody files about
        // must still be findable in this workflow's own log, or the fix trades
        // an unread queue for one that cannot be audited at all.
        expect(out).toContain('every failed job is in FLAKY_JOBS');
        expect(out).toContain('400');
    });

    // ── #3494: a flaky JOB is not the same as a recovered flake ──────────

    it('a flaky job whose spec EXHAUSTED its retries is reported', () => {
        // The case #1472's suppression could not express and today's red main
        // was. `data-table-platform.spec.ts › Assets page renders DataTable`
        // failed 3 of 3 attempts on `cb78bb056`; the job is called
        // `E2E (shard 1/2)`, so name-matching suppressed it and nobody was
        // told. The shard's own check-run annotations said otherwise — three
        // at `failure` level naming the spec.
        const { calls, out } = run({
            conclusion: 'failure',
            runId: '430',
            failedJobs: ['E2E (shard 1/2)'],
            failureAnnotations: 3,
        });

        expect(created(calls)).toBe(true);
        expect(out).toContain('exhausted its retries');
        // And it must say WHY it overrode the suppression, or the next person
        // reading this log sees a filed issue for a job on the flaky list and
        // concludes the list stopped working.
        expect(out).toContain('#3494');
    });

    it('a flaky job that RECOVERED on retry still files nothing', () => {
        // The other half, and the half #1472 is about: a spec that failed an
        // attempt and passed a later one carries only `warning` / `notice`
        // annotations, so the count of failure-level ones is zero. Without
        // this assertion the change above would be indistinguishable from
        // reverting #1472 — which was taken on a measurement and must survive.
        const { calls, out } = run({
            conclusion: 'failure',
            runId: '431',
            failedJobs: ['E2E (shard 2/2)'],
            failureAnnotations: 0,
        });

        expect(created(calls)).toBe(false);
        expect(commented(calls)).toBe(false);
        expect(out).toContain('every failed job is in FLAKY_JOBS');
    });

    it('an UNREADABLE annotation probe reports rather than suppressing', () => {
        // Fail closed, the rule the two older probes in this function already
        // follow: suppression must never be what happens when a read fails.
        // Here the quiet direction also loses a red main, which is the outcome
        // this whole file exists to prevent.
        const { calls, out } = run({
            conclusion: 'failure',
            runId: '432',
            failedJobs: ['E2E (shard 1/2)'],
            annotationProbeFails: true,
        });

        expect(created(calls)).toBe(true);
        expect(out).toContain('could not read annotations');
    });

    it('a MALFORMED annotation count reports rather than suppressing', () => {
        // `[ "$hits" -eq "$hits" ]` is the guard, and without it a non-numeric
        // answer makes `-gt 0` a shell error whose non-zero status reads as
        // "no hard failure" — suppression by way of a broken probe.
        const { calls, out } = run({
            conclusion: 'failure',
            runId: '433',
            failedJobs: ['E2E (shard 1/2)'],
            rawAnnotationProbe: 'not-a-number',
        });

        expect(created(calls)).toBe(true);
        expect(out).toContain('no usable answer');
    });

    it('failed-job NAMES without IDs is a contradiction, and reports', () => {
        // The name probe found failures and the id probe found none. Two reads
        // of one run disagreeing is not a state to suppress on — and an empty
        // id list would otherwise skip the loop entirely and return "no hard
        // failure", which is the vacuous-window shape.
        const { calls, out } = run({
            conclusion: 'failure',
            runId: '434',
            failedJobs: ['E2E (shard 1/2)'],
            rawFailedIdProbe: '',
        });

        expect(created(calls)).toBe(true);
        expect(out).toContain('no failed-job ids');
    });

    it('EVERY shard is probed, so a hard failure on the second one is not missed', () => {
        // The annotation probe loops over ids, and a loop that stopped at the
        // first clean job would suppress a run whose shard 1 merely flaked and
        // whose shard 2 genuinely failed. The stub answers the same count for
        // every job, so this asserts the CALL COUNT: one `check-runs` probe
        // per failed job.
        const { calls } = run({
            conclusion: 'failure',
            runId: '435',
            failedJobs: ['E2E (shard 1/2)', 'E2E (shard 2/2)'],
            failureAnnotations: 0,
        });

        const probes = calls.filter((c) => c.includes('check-runs'));
        expect(probes).toHaveLength(2);
    });

    it('the sharded names are matched, not just the bare rollup', () => {
        // The real shape on this repo: two shards plus the rollup job. If only
        // `E2E` matched, every actual E2E failure would still be filed and the
        // change would do nothing — green tests, zero effect.
        const { calls } = run({
            conclusion: 'failure',
            runId: '401',
            failedJobs: ['E2E (shard 1/2)', 'E2E (shard 2/2)', 'E2E'],
        });

        expect(created(calls)).toBe(false);
    });

    it('a MIXED run still files — the other cause is real', () => {
        // #1428 was exactly this: E2E plus a genuine Load Smoke failure. The
        // flake must not carry the real failure out with it.
        const { calls } = run({
            conclusion: 'failure',
            runId: '402',
            failedJobs: ['E2E (shard 1/2)', 'Load Smoke (k6)'],
        });

        expect(created(calls)).toBe(true);
    });

    it('an ordinary failure is untouched', () => {
        const { calls } = run({
            conclusion: 'failure',
            runId: '403',
            failedJobs: ['Lint'],
        });

        expect(created(calls)).toBe(true);
    });

    it('CONTROL: a job merely CONTAINING E2E is not flaky', () => {
        // The rule is "named E2E, or E2E followed by a parenthesised shard" —
        // not a substring. A future `E2E fixtures build` or `Pre-E2E seed` is
        // an ordinary job and its failure is an ordinary failure. Without this
        // the matcher would widen silently as job names are added.
        const { calls } = run({
            conclusion: 'failure',
            runId: '404',
            failedJobs: ['E2E fixtures build'],
        });

        expect(created(calls)).toBe(true);
    });

    it('ZERO failed jobs files — an empty set must not satisfy "all of them"', () => {
        // The trap this exists for: "every failed job is flaky" is vacuously
        // TRUE of a run with no failed jobs, and that lands in the silent
        // branch. A run can genuinely conclude `failure` with nothing
        // attributed — a startup failure, or a conclusion the Jobs API has not
        // filled in — and that is the failure least likely to be noticed
        // anywhere else.
        const { calls, out } = run({
            conclusion: 'failure',
            runId: '405',
            failedJobs: [],
        });

        expect(created(calls)).toBe(true);
        expect(out).toContain('no failed job in the API');
    });

    it('a probe that FAILS files, and says so', () => {
        // Same rule the cancel probe follows (#748): a read that did not
        // happen is not evidence of absence. Rate limit, 5xx or jq error must
        // not be able to buy silence.
        const { calls, out } = run({
            conclusion: 'failure',
            runId: '406',
            failedProbeFails: true,
        });

        expect(created(calls)).toBe(true);
        expect(out).toContain('::error::');
        expect(out).toContain('cannot tell a flaky-only failure from a real one');
    });

    it('a MALFORMED probe answer files, and says so', () => {
        // Prose where a count belongs must not be read as "0 failed jobs",
        // which is the branch above, nor as a flaky-only run.
        const { calls, out } = run({
            conclusion: 'failure',
            runId: '407',
            rawFailedProbe: 'gh: command failed',
        });

        expect(created(calls)).toBe(true);
        expect(out).toContain('::error::');
    });

    it('suppression applies with an issue already open — no comment either', () => {
        // Otherwise a flake would keep an unrelated real failure's issue alive
        // by commenting on it, and would refresh its high-water mark so the
        // next green could no longer close it.
        const { calls } = run({
            conclusion: 'failure',
            runId: '408',
            openIssue: '99',
            failedJobs: ['E2E'],
        });

        expect(created(calls)).toBe(false);
        expect(commented(calls)).toBe(false);
    });

    it('a flaky-only TIMED OUT run is also suppressed', () => {
        // `timed_out` shares the branch, and an E2E shard hitting its budget
        // is the same flake wearing a different conclusion.
        const { calls } = run({
            conclusion: 'timed_out',
            runId: '409',
            failedJobs: ['E2E (shard 2/2)'],
        });

        expect(created(calls)).toBe(false);
    });

    it('FLAKY_JOBS is configurable, and empty means suppress nothing', () => {
        // A reviewer must be able to turn this off without editing logic, and
        // the off state has to be the safe one.
        const { calls } = run({
            conclusion: 'failure',
            runId: '410',
            failedJobs: ['E2E'],
            flakyJobs: '',
        });

        expect(created(calls)).toBe(true);
    });
});

describe('a repeat failure finds its own history (#2714)', () => {
    /*
     * The half #2823 deliberately left open. Its own commit put it plainly:
     * the notifier "has now eaten a diagnosis twice, #2712 and #2746".
     *
     * Retiring on a later green is CORRECT here — the script records the axis
     * for #2884, that self-closing "is correct for a state question and wrong
     * for a run outcome", and CI's subject genuinely moves because each run
     * asks about a different commit. So neither test below stops the close.
     * They cover the two things that made a recurrence illegible: the body
     * never said WHAT failed, and the de-dupe could not see a retired issue.
     */

    it('names the failing jobs in the body, so a retired issue still says why', () => {
        // Without this the body is run / trigger / branch / commit and a link.
        // Once the run's logs age out there is NO cause in the issue at all,
        // which is what #2712 and #2746 each left behind.
        const { calls } = run({
            conclusion: 'failure',
            runId: '900',
            failedJobs: ['Test (shard 3/6)', 'Coverage (>=60%)'],
        });

        const create = calls.find((l) => l.startsWith('issue create'));
        expect(create).toBeDefined();
        expect(create).toContain('failed jobs');
        expect(create).toContain('Test (shard 3/6), Coverage (>=60%)');
    });

    it('REOPENS a retired issue instead of filing a second one', () => {
        // THE ASSERTION THIS ISSUE IS ABOUT. The body promises "repeat
        // failures arrive as comments here rather than as new issues", and
        // that held only while the issue was open: after a self-close the next
        // occurrence filed a FRESH issue with the comment count back at zero,
        // so a flake that had recurred five times read as five unrelated
        // one-offs.
        const { calls } = run({
            conclusion: 'failure',
            runId: '901',
            openIssue: '',
            closedIssue: '4242',
        });

        expect(reopened(calls)).toBe(true);
        expect(commented(calls)).toBe(true);
        // The load-bearing half: it must NOT also file a new one. Reopening
        // while still creating would double the record rather than join it.
        expect(created(calls)).toBe(false);
        expect(calls.some((l) => l.startsWith('issue reopen 4242'))).toBe(true);
    });

    it('files fresh when there is no history to find — the control', () => {
        // Without this, a bug that reopened unconditionally (or that matched
        // the wrong issue) would satisfy the test above while breaking the
        // ordinary path, which is every first failure.
        const { calls } = run({
            conclusion: 'failure',
            runId: '902',
            openIssue: '',
            closedIssue: '',
        });

        expect(created(calls)).toBe(true);
        expect(reopened(calls)).toBe(false);
    });

    it('prefers an OPEN match and does not ask about closed ones', () => {
        // The ordinary path must stay one lookup. This also pins the
        // precedence: an open issue is the live record, and consulting closed
        // ones first could reopen an older duplicate instead of commenting on
        // the current one.
        const { calls } = run({
            conclusion: 'failure',
            runId: '903',
            openIssue: '77',
        });

        expect(commented(calls)).toBe(true);
        expect(created(calls)).toBe(false);
        expect(calls.some((l) => l.includes('--state closed'))).toBe(false);
    });
});
