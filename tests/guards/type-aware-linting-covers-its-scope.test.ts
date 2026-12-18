/**
 * Guard: the type-aware lint block still covers BOTH roots, and the job that
 * runs it can still run it — #2993.
 *
 * ## The gap this closes, and why the lint gate cannot close it
 *
 * `scripts/lint-ceiling.ts` carries the positive control: a deliberate
 * floating promise in `tests/fixtures/type-aware/floating-promise.fixture.ts`
 * must be reported, or the gate fails saying type-aware linting is not
 * running. That catches the rules dying wholesale.
 *
 * It does NOT catch the scope shrinking, and the asymmetry is the point: the
 * fixture lives under `tests/`, so a `files:` narrowed to `tests/**` alone
 * keeps the control reporting while **every file under `src/` goes
 * unchecked** — and the gate passes, with a smaller warning count that reads
 * exactly like progress. The control proves the rules RUN; this proves they
 * run over what they are supposed to.
 *
 * ## And the heap, which fails in the other direction entirely
 *
 * Building one TypeScript program over both roots exceeds Node's default heap:
 * measured, the run dies `Aborted (core dumped)` after ~6 minutes having
 * written nothing. That is not a lint failure — it is a CRASHED JOB, which
 * reads as infrastructure flake rather than as a missing option, and the
 * `Lint` job's own log would carry no findings to suggest otherwise. So the
 * `NODE_OPTIONS` heap and the `timeout-minutes` budget are both asserted here:
 * removing either turns a working gate into a job nobody can diagnose.
 *
 * ## Read through the real config, not a regex over its text
 *
 * The config is ESM and the rule options are nested, so it is EVALUATED in a
 * child node and dumped as JSON — the shape
 * `eslint-config-resolves-every-extension` already uses next door. A regex
 * over the source would pass on a block that is present but unreachable, which
 * is the class of defect this file exists to catch.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { blankNonCode } from '../helpers/blank-non-code';

const ROOT = path.resolve(__dirname, '../..');
const FIXTURE = 'tests/fixtures/type-aware/floating-promise.fixture.ts';
const WORKFLOW = path.join(ROOT, '.github/workflows/ci.yml');

interface Block {
    files: string[];
    ignores: string[];
    projectService: unknown;
    rules: string[];
}

/** The config's type-aware blocks, by evaluating it rather than reading it. */
function typeAwareBlocks(): Block[] {
    const script = `
        const mod = await import('${path.join(ROOT, 'eslint.config.mjs')}');
        const out = [];
        for (const b of mod.default) {
            const po = b?.languageOptions?.parserOptions;
            if (po === undefined) continue;
            if (po.projectService === undefined && po.project === undefined) continue;
            out.push({
                files: b.files ?? [],
                ignores: b.ignores ?? [],
                projectService: po.projectService ?? null,
                rules: Object.keys(b.rules ?? {}),
            });
        }
        process.stdout.write(JSON.stringify(out));
    `;
    const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
        cwd: ROOT,
        encoding: 'utf8',
        // stderr PIPED, never relayed (#3532) — and a config that throws would
        // otherwise print its stack into the runner's annotations from a test
        // that goes on to fail with a clearer message.
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    return JSON.parse(stdout) as Block[];
}

describe('type-aware linting covers its scope (#2993)', () => {
    const blocks = typeAwareBlocks();

    it('reports the scope it covers', () => {
        console.log(
            `[type-aware-scope] ${blocks.length} type-aware block(s); globs: `
                + `${blocks.flatMap((b) => b.files).join(', ') || 'none'}`,
        );
        // A floor on the DETECTOR. Zero blocks and a correctly-scoped block
        // both leave the assertions below with nothing to disagree with.
        expect(blocks.length).toBeGreaterThanOrEqual(1);
    });

    it('covers BOTH src and tests', () => {
        const globs = blocks.flatMap((b) => b.files);
        // Asserted as a derived verdict rather than a literal list, so the
        // failure names which root lost its cover.
        expect({
            src: globs.some((g) => g.startsWith('src/')),
            tests: globs.some((g) => g.startsWith('tests/')),
        }).toEqual({ src: true, tests: true });
    });

    it('asks for a type program, and configures both rules', () => {
        const withService = blocks.filter((b) => b.projectService === true);
        expect(withService.length).toBeGreaterThanOrEqual(1);

        const rules = blocks.flatMap((b) => b.rules);
        expect(rules).toContain('@typescript-eslint/no-floating-promises');
        expect(rules).toContain('@typescript-eslint/no-misused-promises');
    });

    it('the control fixture exists and is not silenced', () => {
        const abs = path.join(ROOT, FIXTURE);
        expect(fs.existsSync(abs)).toBe(true);
        const raw = fs.readFileSync(abs, 'utf8');

        // A disable directive here would make the gate's positive control
        // report zero, which the gate reads as "the rules are not running" —
        // so this fails with the real reason instead of that one. It happened
        // while writing the fixture: a bare `eslint-disable-next-line` written
        // as PROSE in the docblock is a real directive, and silenced it.
        //
        // This scan reads the RAW text deliberately, and the reason is the
        // same one `guards-blank-comments-before-matching` gives for its own
        // `readsSource`: a disable directive IS a comment, so blanking
        // comments first would erase the very thing being looked for. The
        // docblock's own mention of the hazard is excluded by requiring a
        // directive to start its line.
        const directives = raw
            .split('\n')
            .filter((l) => /^\s*(\/\/|\/\*)\s*eslint-disable/.test(l));
        expect(directives).toEqual([]);

        // The call must still be unawaited, and THIS read is blanked: a
        // `assertFixtureThing(` named in the docblock is not a call, and
        // matching one would let the fixture be "fixed" while this assertion
        // went on passing — the exact prose-read-as-code failure the blanking
        // convention exists for.
        const code = blankNonCode(raw);
        expect(code).toMatch(/\n\s{4}assertFixtureThing\(/);
        expect(code).not.toMatch(/await\s+assertFixtureThing\(/);
    });

    it('every ignored path is SYNTHETIC — an ignore may not hide real source', () => {
        // The block ignores one path, because `eslint --stdin --stdin-filename`
        // names a file that is not on disk and `projectService` cannot build a
        // program for it (measured: it OOMs rather than erroring). That is a
        // sound exemption precisely because nothing is there.
        //
        // The same key is how the scope gets quietly reduced: adding
        // `src/lib/**` here would drop a real subtree from type-aware linting
        // while every other assertion in this file still passes. So each entry
        // must resolve to NOTHING.
        const ignores = blocks.flatMap((b) => b.ignores);
        const realFiles = ignores.filter((g) => {
            // Only literal paths can be checked this way; a glob that matched
            // real files would be caught by the second assertion instead.
            if (/[*?[\]]/.test(g)) return false;
            return fs.existsSync(path.join(ROOT, g));
        });
        expect(realFiles).toEqual([]);

        // And no globs at all, for the reason above: a pattern wide enough to
        // cover the probe (`**/__*__.*`) also covers
        // `src/components/ui/hooks/__tests__`, which holds real source.
        expect(ignores.filter((g) => /[*?[\]]/.test(g))).toEqual([]);

        console.log(`[type-aware-scope] ignores: ${ignores.join(', ') || 'none'}`);
    });

    it('the Lint job raises the heap and the timeout to match', () => {
        const yml = fs.readFileSync(WORKFLOW, 'utf8');
        const lintJob = yml.slice(yml.indexOf('\n  lint:'), yml.indexOf('\n  typecheck:'));
        expect(lintJob.length).toBeGreaterThan(200);

        // 12288, not 8192. The lower figure is what the test jobs use and is
        // the one a future tidy-up would reach for "to match" — and it is
        // precisely the value that OOM'd this job (exit 134, heap at 8003 of
        // 8192 MB), because it sits just below the ~9.8 GB working set. A
        // floor at 8192 would accept the exact setting that broke it.
        const heap = /--max-old-space-size=(\d+)/.exec(lintJob);
        expect(heap).not.toBeNull();
        expect(Number(heap?.[1])).toBeGreaterThanOrEqual(12288);

        // 480s install + ~517s lint + setup. The old 12 cannot hold it, and
        // the failure would be a CANCELLED job — neither pass nor fail, with
        // no log buffer, which is the silent mode the job's own comment was
        // written to eliminate.
        const timeout = /timeout-minutes:\s*(\d+)/.exec(lintJob);
        expect(timeout).not.toBeNull();
        expect(Number(timeout?.[1])).toBeGreaterThanOrEqual(18);
    });

    it('tsconfig still gives the linted roots a program', () => {
        // `projectService` resolves each file through tsconfig. Excluding a
        // linted root there would make every file in it a parsing error, and
        // `src` is not excluded today while `scripts` deliberately is — which
        // is why `scripts/**` is outside the lint block's scope.
        const tsconfig = JSON.parse(
            fs.readFileSync(path.join(ROOT, 'tsconfig.json'), 'utf8'),
        ) as { exclude?: string[] };
        const excluded = tsconfig.exclude ?? [];
        expect(excluded.some((e) => e === 'src' || e.startsWith('src/'))).toBe(false);
        expect(excluded.some((e) => e === 'tests' || e.startsWith('tests/'))).toBe(false);
    });
});
