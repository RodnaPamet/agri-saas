#!/usr/bin/env node
/**
 * Do a guard's selectors have teeth?
 *
 * The recurring defect in this repo is a guard whose assertion is
 * `expect(<selection>).toEqual([])` and whose SELECTOR is dead: it returns
 * nothing, so the assertion passes over an empty set. Five review rounds across
 * #860, #864, #865, #866 and #873 each closed the named instances and left a
 * population nobody had enumerated — `^RUN` then continuations then heredocs;
 * `docker exec` then `docker compose exec` then `docker container exec` then
 * `"${DOCKER}" exec`.
 *
 * Enumerating populations by hand does not converge. This enumerates MUTATIONS
 * instead, which is a small, fixed space: gut each module-level function to a
 * constant and see whether anything notices.
 *
 * Functions declared inside `it()` / `describe()` are never touched — those are
 * assertions, and mutating them would produce noise rather than signal.
 *
 * Usage:  node scripts/selector-teeth.mjs <file.test.ts> [...]
 *         node scripts/selector-teeth.mjs --json <file.test.ts>
 * Exit:   0 if every selector was killed, 1 if any survived.
 */
import { readFileSync, writeFileSync, copyFileSync, unlinkSync, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { spawnSync, execFileSync } from 'node:child_process';
import { dirname, join, resolve, basename } from 'node:path';
import ts from 'typescript';

/**
 * CRASH SAFETY. This tool writes a mutation into a REAL source file and relies
 * on restoring it. A SIGKILL — a CI timeout, a `pkill`, an out-of-memory — skips
 * `finally` and leaves the mutation in the working tree, where it can be
 * committed by accident. That happened while this script was being written.
 *
 * Two defences. First, restore any stray backup at STARTUP, before touching
 * anything, so a killed run self-heals on the next invocation. Second, restore
 * on every signal we can catch. Neither helps against SIGKILL mid-write, which
 * is why `tests/guards/selector-teeth-no-stray-mutations.test.ts` also fails the
 * suite if a `.teeth-bak` is ever left lying around.
 */
/**
 * ── The active-mutation marker (#1171 mode 1) ──────────────────────────
 *
 * This tool rewrites a guard file IN PLACE and runs jest against that path, so
 * for the length of a `runGuard` call the file on disk is a mutant. Anything
 * else that reads it in that window sees the mutant and draws a confident
 * wrong conclusion: a detector reported a guard as having a dead selector when
 * the sweep merely had it gutted at that instant, and the two readings were
 * only distinguishable because they disagreed over a clean `git status`.
 *
 * The window is not small. There are ~104 files with ~9 guts each and no
 * timeout on the sweep by design, so it is open almost continuously for hours;
 * "wait for it to finish" is unbounded advice.
 *
 * So the sweep publishes what it is currently gutting. That turns an
 * unattributable contradiction into a named one, and lets a reader at a choke
 * point refuse instead of answering — `tests/setup/globalSetup.ts` does
 * exactly that for every jest run.
 *
 * It lives in the git COMMON directory, not `node_modules/.cache`, because the
 * contamination crosses checkouts: every worktree of this repo resolves the
 * same `--git-common-dir`, so a reader in one sees a sweep in another. Not
 * `os.tmpdir()` — a predictable name in a world-writable directory is a
 * symlink-race vector (CodeQL js/insecure-temporary-file), the same reason
 * `PER_WORKER_MARKER` is repo-local.
 */
export const MARKER_BASENAME = 'selector-teeth-active.json';

export function markerPath() {
    // An explicit path wins. This exists so the marker's own tests can run
    // hermetically: they would otherwise write to the SHARED location and
    // could clobber a real sweep's claim mid-run. Also a lever for an
    // operator deliberately isolating a sweep.
    if (process.env.SELECTOR_TEETH_MARKER) return resolve(process.env.SELECTOR_TEETH_MARKER);
    // `--git-common-dir` is the shared admin dir; from a worktree it points at
    // the main checkout's .git, which is what makes this cross-checkout.
    const common = execFileSync('git', ['rev-parse', '--git-common-dir'], {
        encoding: 'utf8',
    }).trim();
    return join(resolve(common), MARKER_BASENAME);
}

/** Publish the mutation currently on disk. Never throws — this is telemetry. */
export function writeMarker(info) {
    try {
        const f = markerPath();
        mkdirSync(dirname(f), { recursive: true });
        writeFileSync(
            f,
            JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), ...info }),
        );
    } catch {
        /* a sweep must not fail because it could not announce itself */
    }
}

/** Withdraw it. Only ever removes OUR marker, so a parallel sweep keeps its own. */
export function clearMarker() {
    try {
        const f = markerPath();
        if (!existsSync(f)) return;
        const held = JSON.parse(readFileSync(f, 'utf8'));
        if (held.pid === process.pid) unlinkSync(f);
    } catch {
        /* unreadable: leave it — the reader treats a dead pid as stale */
    }
}

/**
 * The backup name carries the OWNING PID — #3375.
 *
 * It was one fixed path per file, `${f}.teeth-bak`, and `restoreIfStray`
 * restored from it AND DELETED IT at startup. The marker is explicitly
 * telemetry rather than a lock, so nothing stopped a second run starting while
 * a first was mid-mutation, and when one did:
 *
 *   1. run A wrote the backup, gutted the selector, and blocked in `spawnSync`;
 *   2. run B started, saw a stray backup, restored it and UNLINKED it;
 *   3. run A reached its own restore, found no backup, and died `ENOENT`;
 *   4. the source was left MUTATED with no backup beside it.
 *
 * That last state is the one worth preventing, because every control built to
 * notice it keys on the BACKUP: `[recovered]` needs one to restore from, and
 * `selector-teeth-no-stray-mutations` filters for one. So the tree held a
 * neutered guard and every check said it was clean. Observed 2026-12-04
 * against `no-explicit-any-ratchet.test.ts`.
 *
 * Worse than it sounds, because `GUTS` is tried in order and the first
 * constant that TYPECHECKS wins: that run picked `''` for a number-returning
 * function, which `tsc` refused, so it was loud. A selector returning an
 * array, a `Set`, a `Map` or `void` gets `[]` / `new Set()` / `new Map()` /
 * `undefined`, all of which compile — and then the suite passes with its
 * assertions ranging over an empty population.
 */
export function backupPathFor(file, pid = process.pid) {
    return `${file}.teeth-bak.${pid}`;
}
const BAK = (f) => backupPathFor(f);

/** The LEGACY pid-less name, still adopted so a pre-#3375 stray is recovered. */
const LEGACY_BAK = (f) => `${f}.teeth-bak`;

/**
 * Signal 0 tests for existence without delivering anything.
 *
 * Mirrors `pidAlive` in `tests/helpers/selector-teeth-marker.ts`, which the
 * marker reader already uses to treat a dead owner as stale. A pid we cannot
 * signal because it belongs to another user throws `EPERM` rather than
 * `ESRCH` — that pid is ALIVE, so the conservative answer for any throw other
 * than ESRCH is "alive": it leaves somebody else's backup alone.
 */
function pidAlive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    } catch (err) {
        return err?.code === 'EPERM';
    }
}

/**
 * Which stray backups of `file` this run may adopt, and which it must not.
 *
 * Pure and exported so the decision can be tested without running a sweep —
 * the states that matter (a LIVE foreign owner) cannot be produced by one
 * process, which is exactly why the old behaviour went unchallenged.
 *
 * `ownPid` is adopted as well as a dead one: a crash loop inside a single run
 * can leave our own backup from an earlier file, and that one is ours to
 * restore.
 */
export function adoptableBackups(entries, ownPid, alive = pidAlive) {
    return entries.filter(({ pid }) => pid === null || pid === ownPid || !alive(pid));
}

/** Every `<file>.teeth-bak[.pid]` on disk, with its owning pid (null = legacy). */
export function strayBackupsOf(file) {
    const out = [];
    if (existsSync(LEGACY_BAK(file))) out.push({ path: LEGACY_BAK(file), pid: null });
    const dir = dirname(file) || '.';
    const prefix = `${basename(file)}.teeth-bak.`;
    let names = [];
    try {
        names = readdirSync(dir);
    } catch {
        names = [];
    }
    for (const name of names) {
        if (!name.startsWith(prefix)) continue;
        const pid = Number(name.slice(prefix.length));
        if (!Number.isInteger(pid) || pid <= 0) continue;
        out.push({ path: join(dir, name), pid });
    }
    return out;
}

function restoreIfStray(file) {
    const strays = strayBackupsOf(file);
    const mine = adoptableBackups(strays, process.pid);
    // NEWEST first, and only that one is restored FROM. Two adoptable backups
    // means two dead runs left leftovers, and copying each in `readdir` order
    // would pick a winner arbitrarily — the newest is the one whose run
    // started closest to the current state of the source. The others are
    // removed rather than left: a stray backup that survives reads as the
    // rescue copy for whatever happens next, which is the #2365 trap.
    mine.sort((a, b) => statSync(b.path).mtimeMs - statSync(a.path).mtimeMs);
    for (const [i, { path: bak }] of mine.entries()) {
        if (i === 0) {
            copyFileSync(bak, file);
            console.error(`  [recovered] restored ${file} from a previous interrupted run`);
        } else {
            console.error(`  [recovered] discarded an older stray backup ${bak}`);
        }
        unlinkSync(bak);
    }
    // A backup whose owner is still RUNNING belongs to that run. Taking it is
    // what left a gutted file with nothing beside it; say so instead, because
    // this run is about to mutate the same file and the two will fight.
    for (const { path: bak, pid } of strays) {
        if (mine.some((m) => m.path === bak)) continue;
        console.error(
            `  [concurrent] ${bak} is held by LIVE pid ${pid} — leaving it alone.`
                + ' Two sweeps on one file will corrupt it; wait for that run to finish.',
        );
    }
}

let ACTIVE = null;
function restoreActive() {
    if (ACTIVE && existsSync(BAK(ACTIVE))) {
        copyFileSync(BAK(ACTIVE), ACTIVE);
        unlinkSync(BAK(ACTIVE));
    }
    // Withdraw the claim in the same breath as restoring the file. A marker
    // outliving its mutation would block readers over a tree that is clean.
    clearMarker();
}
/**
 * Best-effort, and NOT a guarantee — measured 2026-09-17.
 *
 * Almost all of this tool's wall clock is spent inside `spawnSync`, which
 * blocks the event loop, and node cannot deliver a signal while it is blocked.
 * A SIGTERM that arrives mid-jest is therefore queued behind a child that may
 * outlive the parent, and the process can die with the guard still gutted and
 * a `.teeth-bak` on disk. That happened during a timed-out sweep and left
 * `state-primitives-discipline.test.ts` holding `return {};`.
 *
 * Two things cover it and both are downstream of this handler, not in it: the
 * `[recovered]` path above restores the backup on the NEXT run, and
 * `tests/guards/selector-teeth-no-stray-mutations.test.ts` fails the build if
 * one is left behind. Fixing it here would mean an async spawn and a rewritten
 * run loop; the mitigations are cheaper and already exist.
 *
 * If you interrupt a sweep, run the tool again — or `git status` before you
 * commit.
 */
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(sig, () => { restoreActive(); process.exit(130); });
}
process.on('uncaughtException', (e) => { restoreActive(); throw e; });

/**
 * Constants to gut a function body with. First one that TYPECHECKS is used.
 *
 * EXPORTED, like `MARKER_BASENAME`, because
 * `tests/guards/selector-teeth-no-stray-mutations.test.ts` needs the same list
 * to recognise a gut left in the tree (#3441). A second copy there is the thing
 * that goes stale: a gut added here would be invisible to that detector while
 * every check stayed green — and the detector exists precisely for the state
 * where every other control over this tool has been destroyed.
 */
export const GUTS = ['[]', "''", '0', 'null', 'undefined', 'false', 'new Set()', 'new Map()', '{}'];

/**
 * The exact text spliced over a selector's body for one gut.
 *
 * Exported and shared with the stray detector for the reason `GUTS` is (#3441):
 * the SHAPE is as much a duplicated constant as the list. A guard that
 * recognised a gut by rebuilding `{ return ${gut}; }` itself would stop
 * recognising one the day this formatting changed, and the change would look
 * harmless.
 *
 * Parenthesised for the expression case: `() => {}` parses as an empty BLOCK,
 * not an object literal, so a bare `{}` gut would silently become a no-op body
 * instead of a return value.
 */
export function gutBodyFor(kind, gut) {
    return kind === 'block' ? `{ return ${gut}; }` : `(${gut})`;
}

/**
 * Every module-level function-valued declaration, with its body extent.
 *
 * Parsed with the TypeScript compiler rather than matched line by line. The
 * regex version this replaced had two independent false negatives, and both
 * pointed toward "nothing to audit", which reads as a pass:
 *
 *   - Its describe/it gate was `/\b(describe|it|test)\s*(\.\w+)?\s*\(/`,
 *     which also matches `RegExp.prototype.test` — `/^Dockerfile/.test(f)` —
 *     and prose inside a `/** *\/` doc comment, e.g. a line reading
 *     `*   test('A creates it', async () => {`.
 *   - Its counter only ever decremented when a line closed more braces than it
 *     opened, and only by one. So once a brace-opening false positive pushed it
 *     above zero it could never come back down, and EVERY module-level function
 *     later in the file was silently skipped. In `e2e-isolation.test.ts` the
 *     counter stuck at line 13 and all six functions — declared at lines 57-218,
 *     all before the only real `describe` at 234 — were dropped.
 *
 * Measured against the parser over `tests/guards` + `tests/guardrails`: the
 * regex saw 599 of 885 real declarations, missing 286 (32%), and called 338 of
 * 621 files "nothing to audit" when only 186 truly have nothing at module level.
 *
 * The gate is GONE rather than patched, because `sourceFile.statements` IS the
 * module level: a function declared inside `describe()` is not a top-level
 * statement and cannot appear here by construction. A class of defect is
 * removed instead of one spelling of it.
 *
 * A hand-rolled lexer was prototyped first and measured WORSE than the regex
 * (528 candidates / 350 zero-candidate files). Regex literals are why: a
 * pattern like `/['"]/` or `/\{/` opens a phantom string or brace in any
 * scanner that does not track regex-literal context. Do not reach for one.
 *
 * Returns CHARACTER offsets, not line numbers. A concise-bodied arrow
 * (`const read = (rel) => fs.readFileSync(rel)`) has no block for a
 * line-splice to replace, so line extents cannot express it — that bucket is
 * 10 of the 46 unreachable files on its own.
 */
export function selectorsIn(src) {
    const sf = ts.createSourceFile('guard.ts', src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const out = [];

    const record = (name, declNode, body) => {
        out.push({
            name,
            // 'block' bodies are replaced wholesale; an expression body is
            // substituted in place, because there is no `return` to write.
            kind: ts.isBlock(body) ? 'block' : 'expr',
            bodyStart: body.getStart(sf),
            bodyEnd: body.getEnd(),
            line: sf.getLineAndCharacterOfPosition(declNode.getStart(sf)).line + 1,
        });
    };

    /** The callee name of a call expression, for `it(...)` / `describe.each(...)`. */
    const calleeName = (node) => {
        if (!ts.isCallExpression(node)) return null;
        const e = node.expression;
        if (ts.isIdentifier(e)) return e.text;
        // `it.each`, `describe.only` — the leftmost identifier is the gate.
        if (ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression)) return e.expression.text;
        return null;
    };

    const named = (node) => {
        if (ts.isFunctionDeclaration(node) && node.name && node.body) {
            record(node.name.text, node, node.body);
            return true;
        }
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
            const init = node.initializer;
            if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
                record(node.name.text, node, init.body);
                return true;
            }
        }
        return false;
    };

    /*
     * Descends into `describe()` but NEVER into `it()` / `test()` — #2423.
     *
     * The distinction is the whole design, not an implementation shortcut. A
     * function declared at DESCRIBE level is shared setup: the `walk`, the
     * `read`, the thing that gathers the population every `it` then asserts
     * over. Gutting it is exactly the question this tool asks. A function
     * declared INSIDE an `it()` is part of an assertion, and gutting that
     * produces noise rather than a finding — which is why this walk used to
     * stop at `sourceFile.statements` altogether.
     *
     * Measured over tests/guards + tests/guardrails when this changed:
     *
     *   module level only   616 files auditable   1,292 selectors   211 unauditable
     *   + describe level    627 files auditable   1,451 selectors   200 unauditable
     *   + it() level too    654 files auditable   1,535 selectors   173 unauditable
     *
     * The third row is not taken. It reaches 27 more files, but 84 of its
     * targets sit inside `it()` bodies — the noise case above — so it buys
     * reach by weakening what a finding means. Verified additive either way:
     * zero previously-found selectors are lost or moved by this change.
     */
    const visit = (node, insideIt) => {
        const callee = calleeName(node);
        const entersIt = callee === 'it' || callee === 'test';
        if (!insideIt) named(node);
        ts.forEachChild(node, (child) => visit(child, insideIt || entersIt));
    };
    ts.forEachChild(sf, (child) => visit(child, false));

    // Offset order, so a report reads top to bottom rather than module-level
    // declarations first and nested ones after.
    out.sort((a, b) => a.bodyStart - b.bodyStart);
    return out;
}

/**
 * Wall-clock ceiling for ONE mutation's jest run.
 *
 * This is NOT the outer timeout this file's signal-handler docblock warns
 * against, and the difference is the whole point. An EXTERNAL timeout kills
 * THIS process mid-`spawnSync`, so the `finally` that restores the guard never
 * runs and a gutted file is left on disk. `spawnSync`'s own `timeout` kills the
 * CHILD and returns normally — the parent lives, the restore runs, and the
 * mutation is scored as killed.
 *
 * Generous on purpose: a large guard legitimately takes minutes, and a bound
 * that fires on real work would score a slow suite as "has teeth" and hide a
 * dead selector. This exists to stop an INFINITE wait, not to hurry anything.
 */
const GUARD_RUN_TIMEOUT_MS = 10 * 60 * 1000;

function runGuard(file) {
    // BOTH streams. jest writes its summary ("Test Suites: ... / Tests: ...")
    // to STDERR, so capturing only stdout made every PASSING run look like a
    // run with no summary at all — which the survival test then skipped. The
    // tool reported "no gut typechecked" for selectors it had never scored.
    //
    // `--forceExit` because this repo's suites leave handles open — ci.yml
    // passes it for exactly these directories (the `tests/guards/` and
    // `tests/contracts/` steps). Without it jest completes its tests and then
    // sleeps in `ep_poll` forever waiting on a socket nothing will close, and
    // since this tool applies no timeout the whole sweep stops dead. Measured
    // 2026-09-29: two consecutive guardrail files hung for 69 and 133 minutes
    // at 0% CPU with the file still mutated, on an otherwise idle machine.
    // The child reads the marker at its own globalSetup and would refuse to
    // run against the mutant this very sweep just wrote. Name ourselves as the
    // owner so our own child proceeds and everyone else's does not.
    const r = spawnSync('npx', ['jest', file, '--silent', '--forceExit'], {
        env: { ...process.env, SELECTOR_TEETH_OWNER: String(process.pid) },
        encoding: 'utf8',
        timeout: GUARD_RUN_TIMEOUT_MS,
    });
    // A timeout kills the child, so `status` is null and `signal` is set. That
    // is NOT a mutation the tests caught — scoring it as one would report
    // teeth on a selector nobody measured, which is the false clean this whole
    // tool exists to find. Surface it in the output the caller already reads.
    const timedOut = r.error?.code === 'ETIMEDOUT' || (r.status === null && r.signal);
    const note = timedOut ? `\n[selector-teeth] RUN DID NOT COMPLETE (${r.signal ?? r.error?.code})\n` : '';
    return { out: `${r.stdout ?? ''}\n${r.stderr ?? ''}${note}`, ok: r.status === 0 };
}

/**
 * A mutation SURVIVED only if the suite actually ran and everything passed.
 *
 * Asserted POSITIVELY, on the shape of a clean pass. The first version
 * blacklisted error strings and treated "not red" as survived — so a gut that
 * failed to COMPILE produced
 *     Test Suites: 1 failed, 1 total
 *     Tests:       0 total
 * with no "Tests: N failed" line, and was reported as a surviving mutation. The
 * tool over-reported dead selectors on exactly the mutations that never ran.
 *
 * Blacklisting spellings of failure is the same mistake as Direction C in the
 * postgis guard, which banned `head -1` and was beaten by `head -n 1`. There
 * are unbounded ways to not-run; there is one way to pass.
 */
function cleanPass(out) {
    const suites = /Test Suites:\s+([^\n]*)/.exec(out)?.[1] ?? '';
    const tests = /Tests:\s+([^\n]*)/.exec(out)?.[1] ?? '';
    if (!suites || !tests) return false;                 // never got to a summary
    if (/failed/.test(suites) || /failed/.test(tests)) return false;
    const passed = /(\d+) passed/.exec(tests);
    return Boolean(passed) && Number(passed[1]) > 0;     // and it actually ran assertions
}

/** Did the mutation produce a real, running variant at all? */
function ranAtAll(out) {
    return /Tests:\s+[^\n]*\d+ (passed|failed)/.test(out);
}

/**
 * How many tests the run SKIPPED (#2544).
 *
 * This is the number that separates "the mutation survived" from "the tests
 * that would have killed it did not run", and nothing read it until now.
 *
 * The case it exists for: a DB-gated suite under a job with no postgres. Its
 * assertions are `describe.skip`ped, but `rls-coverage.test.ts` deliberately
 * keeps ONE always-running test — the execution-status banner that makes the
 * non-execution visible. So the run reports `Tests: N skipped, 1 passed`, and
 * `cleanPass` is satisfied by that single passing test: every gut of a
 * DB-gated selector was scored SURVIVED, for every such selector, by
 * construction. The guard that exists to make a skip visible was supplying
 * the pass that hid it.
 *
 * Exported so the parse is testable without paying for an audit.
 */
export function skippedTests(out) {
    const tests = /Tests:\s+([^\n]*)/.exec(out)?.[1] ?? '';
    const m = /(\d+) skipped/.exec(tests);
    return m ? Number(m[1]) : 0;
}

/**
 * Did the suite SAY why it skipped?
 *
 * `rls-coverage.test.ts` prints `NOT_VERIFIED_BANNER` from its always-running
 * execution-status test. Reading it turns "could not tell" into "could not
 * tell, because no database was reachable" — the difference between a reader
 * re-running hopefully and a reader knowing the job needs a service.
 *
 * NOT the detector. The detector is the skipped COUNT, which is universal; the
 * banner is one suite's explanation of it and is absent from the others. A
 * detector keyed on the banner would report SURVIVED for every DB-gated suite
 * that has not adopted it, which is the defect with a smaller population.
 */
export function skipCause(out) {
    return /NOT VERIFIED IN THIS RUN/.test(out) ? 'no database was reachable' : null;
}

export function auditFile(file, opts = {}) {
    restoreIfStray(file);
    const original = readFileSync(file, 'utf8');
    const backup = BAK(file);
    copyFileSync(file, backup);
    ACTIVE = file;
    const survivors = [];
    const untestable = [];
    /** Selectors whose mutations ran against a suite that SKIPPED tests (#2544). */
    const notAudited = [];
    /**
     * `--selector` narrows which module-level functions this run mutates.
     *
     * The audit costs `selectors x 9 guts x ~33s` of jest startup, so a file
     * with five selectors is ~2000s and exceeds any single-invocation ceiling
     * (#2479). Auditing a file a piece at a time is the only way to reach those
     * without a longer-running context.
     *
     * It is a NARROWING, and the report says so — a partial run must never be
     * readable as a clean bill of health for the whole file.
     */
    const only = opts.only ?? null;
    // Counted, and reported, because "every selector was killed" and "there
    // was nothing to kill" are the SAME output otherwise — see the note on
    // `candidates` in the return value below.
    const allSelectors = selectorsIn(original);
    const selectors = only ? allSelectors.filter((s) => only.has(s.name)) : allSelectors;
    try {
        for (const sel of selectors) {
            // EVERY gut that typechecks must be killed. Stopping at the first
            // kill was the tool's own instance of the defect it hunts: gutting
            // `pick()` to `null` fails an assertion (irrelevant), while gutting
            // it to `[]` — the realistic dead-selector shape — passes. Breaking
            // on the `null` kill reported "has teeth" about a selector that is
            // wide open. The success criterion was satisfied by an observation
            // that had nothing to do with the question.
            const survivedGuts = [];
            /**
             * Guts that PASSED against a run with skipped tests (#2544).
             *
             * Not survivors: the assertion that would have killed this one may
             * simply not have run. Not teeth either. A third outcome, because
             * collapsing it into either direction is a lie — into SURVIVED it
             * reports a dead selector nobody measured, and into "has teeth" it
             * certifies a selector nobody measured.
             */
            const inconclusiveGuts = [];
            let anyCompiled = false;
            let anyKilled = false;
            let skipped = 0;
            let cause = null;
            for (const gut of GUTS) {
                // Through the shared formatter, so the stray detector in
                // `selector-teeth-no-stray-mutations` recognises exactly what
                // this writes (#3441).
                const replacement = gutBodyFor(sel.kind, gut);
                const mutated =
                    original.slice(0, sel.bodyStart) + replacement + original.slice(sel.bodyEnd);
                // Announce BEFORE the write, so there is no instant where the
                // mutant is on disk unannounced.
                writeMarker({ file, selector: sel.name, gut, line: sel.line });
                writeFileSync(file, mutated);
                const { out } = runGuard(file);
                // A gut whose return type does not typecheck never runs, so it
                // is not a mutation of this program at all — skip, do not score.
                if (!ranAtAll(out)) continue;
                anyCompiled = true;
                if (!cleanPass(out)) {
                    // Killed. POSITIVE proof this gut is caught, and it is not
                    // downgraded by skips elsewhere in the suite: a failing
                    // assertion ran, whatever else did not.
                    anyKilled = true;
                    continue;
                }
                const n = skippedTests(out);
                if (n > 0) {
                    inconclusiveGuts.push(gut);
                    skipped = Math.max(skipped, n);
                    cause = cause ?? skipCause(out);
                } else {
                    survivedGuts.push(gut);
                }
            }
            if (!anyCompiled) untestable.push(sel.name);
            else if (survivedGuts.length) {
                // A gut that passed with NOTHING skipped is a survivor on its
                // own evidence, so this still wins over the inconclusive ones.
                survivors.push({ selector: sel.name, gut: survivedGuts.join(' | '), line: sel.line });
            } else if (!anyKilled && inconclusiveGuts.length) {
                // Nothing survived cleanly, nothing was killed, and every gut
                // that ran did so against a suite whose tests were skipped. The
                // honest verdict is that this selector was not audited.
                notAudited.push({
                    selector: sel.name,
                    line: sel.line,
                    skipped,
                    guts: inconclusiveGuts.length,
                    cause,
                });
            }
        }
    } finally {
        copyFileSync(backup, file);
        unlinkSync(backup);
        ACTIVE = null;
        clearMarker();
    }
    /**
     * `candidates` is the DENOMINATOR, and it is load-bearing.
     *
     * This tool only mutates MODULE-LEVEL functions — functions declared
     * inside `it()` / `describe()` are deliberately never touched (see the
     * header). A guard that does its selecting inline inside `it()` therefore
     * offers nothing to gut, and until this field existed the run reported
     * `all selectors have teeth` for it: a clean bill of health from an audit
     * that examined nothing.
     *
     * That is the very defect this tool hunts, one level up — an empty
     * selection reading as a pass. A caller can tell "audited and clean"
     * (`candidates > 0`, no survivors) from "not audited" (`candidates === 0`).
     *
     * This docblock used to claim "188 of 617 files have zero candidates, so
     * almost a third of the population". Both halves were wrong. Re-measured at
     * the commit it cited, with `selectorsIn` byte-identical: the real figure
     * under the line-based scanner was 338 of 617 — a MAJORITY, not a third —
     * and 152 of those files were mislabelled rather than genuinely empty. With
     * the parser the honest number is 186 of 621, and the denominator this
     * field reports finally means what it says.
     */
    return {
        file,
        candidates: selectors.length,
        survivors,
        untestable,
        notAudited,
        /** Names actually mutated this run — what the stale check may judge. */
        auditedSelectors: selectors.map((s) => s.name),
        /** Every module-level selector the file HAS, narrowed or not. */
        totalSelectors: allSelectors.length,
        partial: Boolean(only) && selectors.length < allSelectors.length,
    };
}

/**
 * The whole report, as ONE string.
 *
 * `--json` used to print a valid document and then append prose to the SAME
 * stream, because the "NEW dead selectors" and "BASELINE ENTRIES" blocks sat
 * outside the `else`. stdout therefore stopped being JSON exactly when there
 * was something to report: a machine-readable mode that parsed only while the
 * news was good. A sweep of 94 guards hit it on 42 of them and recorded every
 * one as "unparsed" — while the data it wanted sat in the `unexpected` and
 * `stale` fields of the document it could no longer read.
 *
 * Guarding each block with `!asJson` would have fixed it. Returning ONE value
 * makes it unrepresentable instead: the JSON branch is a single `return`, so no
 * later edit can append to it without first deleting that return. Same reason
 * `cleanPass` asserts a clean pass positively rather than blacklisting failure
 * spellings — there are unbounded ways to append, and one way not to.
 *
 * Exported so the property is testable in milliseconds. Proving it through the
 * CLI costs a real audit: 178s for the one-selector fixture.
 */
export function formatReport({ results, unexpected, stale }, asJson) {
    if (asJson) return JSON.stringify({ results, unexpected, stale }, null, 2);

    const out = [];

    // The RUN's own denominator, before the per-file lines.
    //
    // The per-file `NOT AUDITED` message landed in #865 and is pinned by
    // `selector-teeth-reports-its-denominator`. What it cannot do is let a
    // reader see the SHAPE of a multi-file run: thirty files emit thirty lines,
    // and "2 of these were audited over nothing" has to be counted by hand from
    // the scrollback. With the audit now sharded (#2417) a run is routinely
    // several files, so the total is the thing a reader needs first.
    const reachable = results.filter((r) => r.candidates > 0);
    const unreachable = results.length - reachable.length;
    const selectorCount = reachable.reduce((a, r) => a + r.candidates, 0);
    // TWO reasons a selector goes unaudited, and a reader has to be able to
    // tell them apart (#2544): a file with nothing to mutate is a permanent
    // property of that file, while a selector skipped for want of a service is
    // a property of the JOB and is fixable by giving it one.
    const inconclusive = results.reduce((a, r) => a + (r.notAudited?.length ?? 0), 0);
    out.push(
        `[selector-teeth] ${results.length} file(s): ${reachable.length} audited `
            + `(${selectorCount} selector(s)); ${unreachable} with no module-level `
            + `selectors and therefore NOT audited`
            + (inconclusive
                ? `; ${inconclusive} selector(s) NOT AUDITED because the suite skipped tests`
                : ''),
    );

    for (const r of results) {
        if (r.partial) {
            out.push(
                `  ${r.file}  PARTIAL audit: ${r.candidates} of ${r.totalSelectors} selector(s) `
                    + `mutated (--selector). The others are UNTESTED by this run, not clean.`,
            );
        }
        for (const s of r.survivors) out.push(`  ${r.file}:${s.line}  ${s.selector}() \u2192 return ${s.gut}  SURVIVED`);
        for (const n of r.notAudited ?? []) {
            out.push(
                `  ${r.file}:${n.line}  ${n.selector}()  NOT AUDITED - all ${n.guts} mutation(s) `
                    + `passed against a run that SKIPPED ${n.skipped} test(s)`
                    + `${n.cause ? ` (${n.cause})` : ''}. Neither a surviving selector nor a `
                    + `clean one: the assertions that would have killed it did not run.`,
            );
        }
        for (const u of r.untestable) out.push(`  ${r.file}  ${u}()  no gut typechecked \u2014 not tested`);
        if (r.candidates === 0) {
            out.push(
                `  ${r.file}  NOT AUDITED - no module-level selectors. Its selecting ` +
                    `happens inline inside it(), which this tool does not mutate.`,
            );
        } else if (!r.survivors.length && !r.untestable.length && !(r.notAudited?.length)) {
            out.push(`  ${r.file}  all ${r.candidates} selector(s) have teeth`);
        }
    }
    if (unexpected.length) {
        out.push('\nNEW dead selectors (not in tests/guards/selector-teeth-baseline.json):');
        for (const u of unexpected) out.push(`  ${u}`);
        out.push('\nEach needs a control proving its selector can select on the population');
        out.push('its guard actually scans. If you are knowingly deferring, add it to the');
        out.push('baseline in this PR so the debt is visible in the diff.');
    }
    if (stale.length) {
        out.push('\nBASELINE ENTRIES THAT NO LONGER SURVIVE \u2014 delete them:');
        for (const s of stale) out.push(`  ${s}`);
        out.push('\nThese were fixed. Leaving them listed would let the file rot into a');
        out.push('permanent allowlist, which is what the baseline exists to avoid.');
    }
    return out.join('\n');
}

// Only run the CLI when invoked directly — the audit functions above are
// imported by the tool's own tests, and running the CLI on import made that
// impossible (it exited with a usage message).
const invokedDirectly = process.argv[1] && process.argv[1].endsWith('selector-teeth.mjs');
if (!invokedDirectly) { /* imported: expose the API only */ }
else {
/**
 * Known survivors, loaded from tests/guards/selector-teeth-baseline.json.
 *
 * A survivor listed there does not fail the run; one that is NOT listed does.
 * And a listed entry that no longer survives ALSO fails, so the file cannot rot
 * into a permanent allowlist — the failure names it and says to delete it.
 */
function loadBaseline() {
  try {
    const raw = readFileSync('tests/guards/selector-teeth-baseline.json', 'utf8');
    return JSON.parse(raw).known ?? {};
  } catch {
    return {};
  }
}

const args = process.argv.slice(2);
const asJson = args.includes('--json');

// `--selector <name>`, repeatable. Its VALUES must not be mistaken for paths,
// which is why the file list is built by walking the argv rather than by
// filtering on a leading `--`.
const wanted = [];
const files = [];
for (let i = 0; i < args.length; i++) {
    if (args[i] === '--selector') {
        const name = args[++i];
        if (!name || name.startsWith('--')) {
            console.error('selector-teeth: --selector needs a function name');
            process.exit(2);
        }
        // ...and a PATH is not a function name. Without this, `--selector
        // tests/guards/x.test.ts` consumed the file as the selector, left the
        // file list empty, and printed the usage text — which reads as "you
        // forgot the file" when the file is right there in the command.
        if (/[\/]/.test(name) || name.endsWith('.ts') || name.endsWith('.tsx')) {
            console.error(
                `selector-teeth: --selector takes a FUNCTION name, got a path: ${name}\n`
                    + '  usage: --selector <name> <file.test.ts>',
            );
            process.exit(2);
        }
        wanted.push(...name.split(',').map((n) => n.trim()).filter(Boolean));
        continue;
    }
    if (args[i].startsWith('--')) continue;
    files.push(args[i]);
}
const only = wanted.length > 0 ? new Set(wanted) : null;

if (files.length === 0) {
    console.error('usage: selector-teeth.mjs [--json] [--selector <name>] <file.test.ts> [...]');
    process.exit(2);
}
// A path that no longer exists is not an audit failure — it is a file the
// caller's diff still names. CI hands us `git diff --name-only`, which includes
// DELETIONS, so a PR that deletes or renames a guard used to kill this tool
// with an ENOENT stack trace from readFileSync. The workflow now filters those
// out; this refuses them by name as well, so a hand invocation says which file
// is missing instead of printing a stack.
const missing = files.filter((f) => !existsSync(f));
if (missing.length > 0) {
    console.error(
        'selector-teeth: these paths do not exist and cannot be audited:\n' +
            missing.map((f) => `  ${f}`).join('\n') +
            '\n\nIf they came from a `git diff --name-only`, add `--diff-filter=d`' +
            ' so deletions are excluded.',
    );
    process.exit(2);
}

// A `--selector` naming nothing would audit ZERO functions and exit 0 — the
// empty-selection pass this whole tool exists to hunt, in its own CLI. Refuse
// it, and say which names the files actually offer.
if (only) {
    const available = new Set();
    for (const f of files) for (const s of selectorsIn(readFileSync(f, 'utf8'))) available.add(s.name);
    const unknown = [...only].filter((n) => !available.has(n));
    if (unknown.length > 0) {
        console.error(
            'selector-teeth: --selector named function(s) that do not exist at module level in the given file(s):\n'
                + unknown.map((n) => `  ${n}`).join('\n')
                + `\n\nAvailable: ${[...available].sort().join(', ') || '(none)'}`,
        );
        process.exit(2);
    }
}

const results = files.map((f) => auditFile(f, { only }));
const baseline = loadBaseline();

/** Survivors this run found that the baseline does not excuse. */
const unexpected = [];
/** Baseline entries that no longer survive — the list must shrink. */
const stale = [];
for (const r of results) {
    const listed = baseline[r.file] ?? [];
    for (const s of r.survivors) {
        if (!listed.includes(s.selector)) unexpected.push(`${r.file}:${s.line}  ${s.selector}()`);
    }
    const found = new Set(r.survivors.map((s) => s.selector));
    // ONLY selectors this run mutated. Under `--selector` the baseline holds
    // entries for functions we deliberately skipped, and judging those would
    // report "no longer survives" about a selector nobody tested — a partial
    // run deleting another selector's recorded debt.
    const judged = new Set(r.auditedSelectors);
    for (const name of listed) {
        if (judged.has(name) && !found.has(name)) stale.push(`${r.file}  ${name}()`);
    }
}

console.log(formatReport({ results, unexpected, stale }, asJson));

process.exit(unexpected.length || stale.length ? 1 : 0);
}
