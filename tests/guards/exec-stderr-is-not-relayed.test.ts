/**
 * Guard: a test that spawns a workflow-command-emitting script through
 * `execSync` / `execFileSync` must pipe the child's stderr explicitly — #3532.
 *
 * ## The mechanism
 *
 * `execFileSync` and `execSync` forward a child's stderr to the PARENT's
 * stderr by default, *while also capturing it* for the caller. `spawnSync`
 * does not. That difference is documented ("stderr by default will be output
 * to the parent process' stderr unless stdio is specified") and is measured
 * below rather than taken on trust, because the whole guard rests on it.
 *
 * On a GitHub runner the parent's stderr is the job log, and GitHub turns any
 * `::error::` line there into a **failure-level check annotation** — whether or
 * not the test that produced it passed. So a guard asserting that a CLI
 * REFUSES something emits the refusal it is asserting about, and that refusal
 * is rendered as one of the run's failures.
 *
 * #3532 is the observed cost: `secret-patterns-generated-in-sync` passes 6 of
 * 6 on main, and its crafted-refusal message headed the failure annotations of
 * a red run — above the three tests that had actually failed. CLAUDE.md tells
 * the next reader to "read the annotations FIRST", which is good advice that
 * this breaks in the most expensive direction: the run is attributed to a
 * guard that is fine, and the real causes are below the fold.
 *
 * ## Why a derived population and not a fix to the one site
 *
 * #3532 asks whether other guards do the same thing. Ten call sites across six
 * files did, and one — `flake-ledger-probe` — already passed
 * `['ignore', 'pipe', 'pipe']`, which is where the fix shape comes from. The
 * population is the JOIN of two derived sets, neither of which is a list in
 * this file:
 *
 *   · the scripts under `scripts/` and `.github/scripts/` that EMIT a
 *     workflow command, and
 *   · the `exec*Sync` call sites under `tests/` that name one of them.
 *
 * A new emitter, or a new test that spawns an existing one, is therefore
 * covered the day it lands rather than when somebody remembers this file.
 *
 * ## What this does NOT claim
 *
 * Nothing here is about whether a script SHOULD emit `::error::` — in a CI
 * step that is exactly right, and it is the contract those scripts are tested
 * for. The defect is only ever the relay into a test runner's stderr.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { blankNonCode } from '../helpers/blank-non-code';
import { collectSourceFiles } from '../helpers/collect-files';

const REPO_ROOT = path.resolve(__dirname, '../..');

/** The three commands GitHub renders from a job log. */
const WORKFLOW_COMMAND = /::(?:error|warning|notice)::/;

/**
 * Comments blanked per language, because a script's own docblock may NAME a
 * workflow command without emitting one — `a-scar-is-not-a-wound`. Strings are
 * KEPT: the emission IS a string literal.
 */
function codeOnly(abs: string, src: string): string {
    if (abs.endsWith('.sh')) {
        return src
            .split('\n')
            .map((l) => (/^\s*#/.test(l) ? '' : l))
            .join('\n');
    }
    return blankNonCode(src);
}

/** Scripts that emit a workflow command, by repo-relative path. */
function emitters(): string[] {
    const files = collectSourceFiles({
        roots: ['scripts', '.github/scripts'],
        extensions: ['.ts', '.mjs', '.js', '.sh'],
        // A floor on the DETECTOR: zero emitters and zero violations read
        // identically, and this repo has had workflow-command emitters since
        // the Lighthouse gates.
        floor: 50,
    });
    const out: string[] = [];
    for (const abs of files) {
        const src = codeOnly(abs, fs.readFileSync(abs, 'utf8'));
        if (WORKFLOW_COMMAND.test(src)) out.push(path.relative(REPO_ROOT, abs));
    }
    return out;
}

/**
 * The text of every `execFileSync(…)` / `execSync(…)` call in `src`, from the
 * open paren to its match. Balanced rather than regex: an options object
 * contains parens and commas, and a non-greedy match to the first `)` stops
 * inside the argument list, which would hide the `stdio` key being looked for.
 */
function syncExecCalls(src: string): string[] {
    const calls: string[] = [];
    const re = /\bexec(?:File)?Sync\s*\(/g;
    for (let m = re.exec(src); m !== null; m = re.exec(src)) {
        let depth = 0;
        let i = m.index + m[0].length - 1;
        const start = i;
        for (; i < src.length; i++) {
            if (src[i] === '(') depth++;
            else if (src[i] === ')') {
                depth--;
                if (depth === 0) break;
            }
        }
        calls.push(src.slice(start, i + 1));
    }
    return calls;
}

/**
 * Identifiers in `src` whose declaration names an emitter.
 *
 * Every one of these tests spells the script ONCE, in a module-level constant
 * (`SCRIPT`, `GATE`, `GENERATOR`), and passes the identifier to the call — so
 * a join on the call text alone matched 2 of the 10 real sites and reported
 * the other 8 as covered by nothing. Resolving the declaration keeps the
 * attribution PER CALL: a file that spawns both an emitter and `git` is held
 * to this rule only on the first, which is what the property actually says.
 */
function emitterIdentifiers(src: string, basenames: readonly string[]): string[] {
    const out: string[] = [];
    const re = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*([^;]*);/g;
    for (let m = re.exec(src); m !== null; m = re.exec(src)) {
        if (basenames.some((b) => m![2].includes(b))) out.push(m[1]);
    }
    return out;
}

/**
 * Does this call leave the child's stderr relayed to the parent?
 *
 * No `stdio` at all is the default, which relays. An explicit `'inherit'` — as
 * the whole value or in the stderr slot — relays on purpose. Anything else
 * (`'pipe'`, an array ending `'pipe'` or `'ignore'`) does not.
 */
function relaysStderr(call: string): boolean {
    const m = /stdio\s*:\s*(\[[^\]]*\]|'[a-z]+'|"[a-z]+")/.exec(call);
    if (m === null) return true;
    const value = m[1];
    if (!value.startsWith('[')) return /inherit/.test(value);
    const slots = value
        .slice(1, -1)
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
    // Fewer than three slots leaves stderr defaulted, which relays.
    if (slots.length < 3) return true;
    return /inherit/.test(slots[2]);
}

describe('exec*Sync does not relay a child’s ::error:: into the runner (#3532)', () => {
    const scripts = emitters();
    const basenames = scripts.map((p) => path.basename(p));

    it('EXECUTED: execFileSync relays by default and spawnSync does not', () => {
        // The premise the whole guard rests on, run rather than cited. If a
        // future Node changes either default, this fails here — instead of the
        // guard going on protecting against nothing, or demanding an option
        // that has stopped mattering.
        const child = [
            '-e',
            'process.stderr.write("::error::probe\\n"); process.exit(1);',
        ];
        const viaExec = spawnSync(
            process.execPath,
            [
                '-e',
                'const {execFileSync}=require("node:child_process");'
                    + 'try{execFileSync(process.execPath,'
                    + JSON.stringify(child)
                    + ',{encoding:"utf8"});}catch(e){'
                    + 'process.stdout.write("captured:"+String(e.stderr));}',
            ],
            { encoding: 'utf8' },
        );
        const viaSpawn = spawnSync(process.execPath, child, { encoding: 'utf8' });

        expect({
            execFileSyncCaptured: WORKFLOW_COMMAND.test(viaExec.stdout),
            execFileSyncRelayedToParent: WORKFLOW_COMMAND.test(viaExec.stderr),
            spawnSyncCaptured: WORKFLOW_COMMAND.test(viaSpawn.stderr),
        }).toEqual({
            // Captured AND relayed is the trap: the assertion reads the
            // capture and passes, while the relay annotates the run.
            execFileSyncCaptured: true,
            execFileSyncRelayedToParent: true,
            // So spawnSync needs no option and is deliberately not flagged.
            spawnSyncCaptured: true,
        });
    });

    it('reports the population it covers', () => {
        console.log(
            `[exec-stderr-relay] ${scripts.length} workflow-command emitter(s): `
                + `${basenames.sort().join(', ')}`,
        );
        expect(scripts.length).toBeGreaterThanOrEqual(1);
    });

    it('every test spawning an emitter pipes its stderr', () => {
        const offenders: string[] = [];
        const testFiles = collectSourceFiles({
            roots: ['tests'],
            extensions: ['.ts'],
            floor: 500,
        });
        let covered = 0;
        for (const abs of testFiles) {
            const src = blankNonCode(fs.readFileSync(abs, 'utf8'));
            const ids = emitterIdentifiers(src, basenames);
            for (const call of syncExecCalls(src)) {
                const named =
                    basenames.find((b) => call.includes(b))
                    ?? ids.find((id) => new RegExp(`\\b${id}\\b`).test(call));
                if (named === undefined) continue;
                covered++;
                if (relaysStderr(call)) {
                    offenders.push(`${path.relative(REPO_ROOT, abs)} → ${named}`);
                }
            }
        }
        console.log(
            `[exec-stderr-relay] ${covered} exec*Sync call site(s) spawn an emitter`,
        );
        // A floor on the join: zero covered call sites means the basename
        // match stopped resolving, and an empty population satisfies the
        // assertion below over nothing.
        expect(covered).toBeGreaterThanOrEqual(5);
        expect(offenders).toEqual([]);
    });

    it('CONTROL: the detector flags each relaying shape and clears each piped one', () => {
        // Without this the assertion above is a statement about an empty set.
        // The emitter named has to be a REAL one, or the join drops the
        // crafted call before `relaysStderr` is ever asked.
        const real = basenames[0];
        expect(real).toBeTruthy();

        const flagged = (body: string): boolean => {
            const calls = syncExecCalls(body);
            expect(calls).toHaveLength(1);
            return calls[0].includes(real) && relaysStderr(calls[0]);
        };

        expect(flagged(`execFileSync('bash', ['${real}'], { encoding: 'utf8' });`)).toBe(true);
        expect(
            flagged(`execFileSync('bash', ['${real}'], { stdio: 'inherit' });`),
        ).toBe(true);
        expect(
            flagged(`execFileSync('bash', ['${real}'], { stdio: ['ignore', 'pipe', 'inherit'] });`),
        ).toBe(true);
        // Two slots leaves stderr defaulted, which relays.
        expect(flagged(`execFileSync('bash', ['${real}'], { stdio: ['ignore', 'pipe'] });`)).toBe(true);

        expect(
            flagged(`execFileSync('bash', ['${real}'], { stdio: ['ignore', 'pipe', 'pipe'] });`),
        ).toBe(false);
        expect(flagged(`execFileSync('bash', ['${real}'], { stdio: 'pipe' });`)).toBe(false);
    });

    it('CONTROL: the balanced scan reaches an options object past a nested call', () => {
        // A non-greedy match to the first `)` ends inside `JSON.stringify(x)`
        // and never sees `stdio`, which would report a compliant call as an
        // offender — and, worse, report every compliant call that way.
        const body =
            "execFileSync('bash', [S], { env: { ...process.env, D: JSON.stringify(x) },"
            + " stdio: ['ignore', 'pipe', 'pipe'] });";
        const calls = syncExecCalls(body);
        expect(calls).toHaveLength(1);
        expect(calls[0]).toContain('stdio');
        expect(relaysStderr(calls[0])).toBe(false);
    });

    it('CONTROL: a script that only MENTIONS a workflow command is not an emitter', () => {
        // Several guards and docblocks name `::error::` while emitting nothing.
        // Counting those would make the population grow every time somebody
        // documents the mechanism — including this file.
        expect(WORKFLOW_COMMAND.test(codeOnly('x.sh', '# echo "::error::nope"\ntrue\n'))).toBe(false);
        expect(WORKFLOW_COMMAND.test(codeOnly('x.ts', '// ::error:: in a comment\nconst a = 1;\n'))).toBe(false);
        expect(WORKFLOW_COMMAND.test(codeOnly('x.sh', 'echo "::error::real"\n'))).toBe(true);
    });
});
