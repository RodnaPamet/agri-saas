/**
 * The audit's shards are packed by SELECTOR COUNT — #3451.
 *
 * `selector-teeth-plan` partitioned by file count (`FILES_PER_SHARD: 3`) while
 * a file's cost is one baseline run plus one mutated run per module-level
 * selector, each a separate jest invocation at the 44-54s the rotation
 * measures. So the knob bounded the wrong quantity, and
 * `openapi-breaking-depth.test.ts` — 18 selectors against a population mean of
 * ~2.4 — took its shard past `timeout-minutes: 30` three times. Twice the
 * required check went red with NO audit output, because the job was cancelled
 * before the tool could report: "ran out of clock" and "found a survivor" look
 * identical from a red tick.
 *
 * ## Why the weights are injected
 *
 * The property worth asserting is the ARITHMETIC of the packing. Reading real
 * guard files to assert it would make every case depend on how many selectors
 * some unrelated guard happens to carry today, so the cases below supply their
 * own weights. `selectorCount` is covered separately, against real files.
 *
 * ## Why a child process
 *
 * The script is ESM and this jest runtime is CommonJS on Node 22, so a direct
 * `import` fails with "Must use import to load ES Module" — the same reason
 * `selector-teeth-rotation.test.ts` next door spawns rather than imports, and
 * the same reason `selector-teeth-backup-is-per-run.test.ts` does.
 */
import { execFileSync } from 'child_process';
import { readFileSync } from 'fs';
import * as path from 'path';

const ROOT = path.join(__dirname, '..', '..', '..');
const SCRIPT = path.join(ROOT, 'scripts/selector-teeth-shards.mjs');

interface Shard {
    files: string[];
    selectors: number;
    only: string[];
}

/**
 * `packShards` in a child, with injected weights.
 *
 * The weight map gives a COUNT per file and the harness synthesises that many
 * selector names (`<file>-s1`, `<file>-s2`, …), because the packer takes a
 * names function since #3454 and the arithmetic is what these cases are about.
 * Synthetic names also keep every piece's membership checkable: the union of a
 * split file's pieces must equal its generated list exactly.
 */
function packShards(files: string[], budget: number, weights: Record<string, number>): Shard[] {
    const src = `
        import { packShards } from ${JSON.stringify(SCRIPT)};
        const weights = ${JSON.stringify(weights)};
        const names = (f) => Array.from({ length: weights[f] ?? 0 }, (_, i) => f + '-s' + (i + 1));
        console.log(JSON.stringify(packShards(${JSON.stringify(files)}, ${budget}, names)));
    `;
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', src], {
        encoding: 'utf8',
        cwd: ROOT,
    });
    return JSON.parse(out.trim().split('\n').pop() as string) as Shard[];
}

/** `selectorCount` in a child. */
function selectorCount(file: string): number {
    const src = `
        import { selectorCount } from ${JSON.stringify(SCRIPT)};
        console.log(selectorCount(${JSON.stringify(file)}));
    `;
    return Number(
        execFileSync(process.execPath, ['--input-type=module', '-e', src], {
            encoding: 'utf8',
            cwd: ROOT,
        }).trim(),
    );
}

/** `packShards` in a child with EXPLICIT selector names per file. */
function packNamed(files: string[], budget: number, names: Record<string, string[]>): Shard[] {
    const src = `
        import { packShards } from ${JSON.stringify(SCRIPT)};
        const names = ${JSON.stringify(names)};
        console.log(JSON.stringify(packShards(${JSON.stringify(files)}, ${budget}, (f) => names[f] ?? [])));
    `;
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', src], {
        encoding: 'utf8',
        cwd: ROOT,
    });
    return JSON.parse(out.trim().split('\n').pop() as string) as Shard[];
}

/** Weights by name, so a case reads as its own arithmetic. */
const w = (map: Record<string, number>) => map;

describe('packing the selector audit into shards (#3451)', () => {
    it('covers every file exactly once — the invariant the plan step re-checks', () => {
        // The cap this whole job was rebuilt to remove is a matrix that
        // reports green over a SUBSET, so losing a file here is the worst
        // available failure and is asserted before anything about budgets.
        const files = ['a', 'b', 'c', 'd', 'e'];
        const shards = packShards(files, 4, w({ a: 1, b: 1, c: 1, d: 1, e: 1 }));
        expect(shards.flatMap((s) => s.files).sort()).toEqual(files);
    });

    it('fills to the budget and no further', () => {
        const shards = packShards(['a', 'b', 'c'], 4, w({ a: 3, b: 1, c: 2 }));
        // a+b = 4 fits exactly; c opens the next shard.
        expect(shards.map((s) => s.files)).toEqual([['a', 'b'], ['c']]);
        expect(shards.map((s) => s.selectors)).toEqual([4, 2]);
    });

    it('a file over the budget is ALONE in its shards — #3451, now split by #3454', () => {
        // `openapi-breaking-depth.test.ts` at 18 against a budget of 12. #3451
        // gave it one shard on the reasoning that a file "cannot be split";
        // #3454 measured that one shard still fills the clock and split it by
        // selector, so the assertion is now about what it is NOT packed with
        // rather than about a single shard. The pieces themselves are asserted
        // in their own describe below.
        const shards = packShards(['small', 'dense', 'other'], 12, w({ small: 2, dense: 18, other: 3 }));
        const dense = shards.filter((sh) => sh.files.includes('dense'));
        expect(dense.length).toBeGreaterThan(1);
        for (const sh of dense) expect(sh.files).toEqual(['dense']);
        expect(dense.reduce((n, sh) => n + sh.selectors, 0)).toBe(18);
        // The neighbours still pack normally, in input order.
        expect(shards.filter((sh) => sh.only.length === 0).flatMap((sh) => sh.files))
            .toEqual(['small', 'other']);
    });

    it('…and the own-shard rule is what guarantees it, not the fill arithmetic', () => {
        // MEASURED, because the case above does NOT discriminate: disabling
        // the `w >= budget` branch leaves it green. First-fit already breaks
        // around a dense file whenever `currentWeight + w > budget`, which is
        // every case where the follower carries weight.
        //
        // The exception is a file at EXACTLY the budget followed by a
        // zero-selector file: `12 + 0 > 12` is false, so without the explicit
        // branch that file gets packed alongside, and the shard that was
        // already at its ceiling grows another baseline run.
        //
        // Narrow, and worth pinning precisely because it is narrow: the
        // guarantee must not rest on an arithmetic coincidence of the fill
        // rule, or a later simplification removes it without any case here
        // noticing.
        const shards = packShards(['exact', 'weightless'], 12, w({ exact: 12, weightless: 0 }));
        expect(shards.map((s) => s.files)).toEqual([['exact'], ['weightless']]);
    });

    it('keeps INPUT ORDER rather than sorting by weight', () => {
        // The input is a diff or a rotation slice, and the shard labels are
        // read against the plan's own listing. Sorting would pack marginally
        // better and make the log harder to follow; the ceiling is the point,
        // not packing quality.
        const shards = packShards(['big', 'tiny'], 10, w({ big: 9, tiny: 1 }));
        expect(shards.map((s) => s.files)).toEqual([['big', 'tiny']]);
        expect(shards[0].files[0]).toBe('big');
    });

    it('keeps a ZERO-selector file in the cover', () => {
        // The tool still runs a baseline on it and reports it `NOT AUDITED`,
        // which is a real reading with its own ceiling. Dropping it as
        // weightless would remove it from the population silently.
        const shards = packShards(['none', 'some'], 12, w({ none: 0, some: 1 }));
        expect(shards.flatMap((s) => s.files)).toEqual(['none', 'some']);
    });

    it('a budget of 1 puts every file in its own shard', () => {
        // The degenerate end, asserted because an off-by-one in the `>=`
        // branch would instead produce an empty first shard.
        const shards = packShards(['a', 'b'], 1, w({ a: 1, b: 1 }));
        expect(shards.map((s) => s.files)).toEqual([['a'], ['b']]);
        expect(shards.every((s) => s.files.length > 0)).toBe(true);
    });

    it('never emits an empty shard, and every file still appears', () => {
        // `dense` at 9 against a budget of 5 splits into two pieces, so the
        // flattened file list has it twice — which is why `ci.yml`'s cover
        // check counts DISTINCT files and adds a second check on selectors.
        const shards = packShards(['a', 'dense', 'b'], 5, w({ a: 5, dense: 9, b: 1 }));
        for (const s of shards) expect(s.files.length).toBeGreaterThan(0);
        expect([...new Set(shards.flatMap((s) => s.files))]).toEqual(['a', 'dense', 'b']);
        // The arithmetic the cover check reconciles: 5 + 9 + 1.
        expect(shards.reduce((n, s) => n + s.selectors, 0)).toBe(15);
    });

    describe('splitting a file over the budget — #3454', () => {
        // #3451 gave such a file a shard to ITSELF, and measured on the first
        // run where that happened it was not enough: 18 selectors took 27m59s
        // alone against a 26-minute step clock. Splitting needs no cost model,
        // which is why it beats weighting by a measured per-file cost — a
        // shard of N selectors costs N invocations whatever the file.

        it('splits into ceil(n / budget) pieces, each naming its own selectors', () => {
            const shards = packShards(['dense'], 5, w({ dense: 12 }));
            expect(shards.length).toBe(3);
            expect(shards.map((s) => s.selectors)).toEqual([5, 5, 2]);
            for (const s of shards) expect(s.files).toEqual(['dense']);
        });

        it('the pieces PARTITION the file — no selector lost, none audited twice', () => {
            // The property the two-dimensional cover check in `ci.yml` exists
            // to protect. Dropping a piece leaves every FILE still covered
            // while a selector goes unaudited, which is the silent truncation
            // this job was rebuilt to remove, wearing a new shape.
            const shards = packShards(['dense'], 5, w({ dense: 12 }));
            const union = shards.flatMap((s) => s.only);
            const expected = Array.from({ length: 12 }, (_, i) => `dense-s${i + 1}`);
            expect(union.sort()).toEqual([...expected].sort());
            expect(new Set(union).size).toBe(union.length);
        });

        it('a file AT the budget is NOT split — one whole shard', () => {
            // Splitting a file that exactly fits would buy nothing and cost an
            // extra baseline run, since the audit runs one per shard per file.
            const shards = packShards(['exact'], 5, w({ exact: 5 }));
            expect(shards.length).toBe(1);
            expect(shards[0].only).toEqual([]);
            expect(shards[0].selectors).toBe(5);
        });

        it('nothing is packed ALONGSIDE a split piece', () => {
            const shards = packShards(['small', 'dense', 'other'], 5, w({ small: 2, dense: 12, other: 1 }));
            for (const s of shards) {
                if (s.only.length > 0) expect(s.files).toEqual(['dense']);
            }
            // And the surrounding files still pack normally around it.
            expect(shards.filter((s) => s.only.length === 0).flatMap((s) => s.files))
                .toEqual(['small', 'other']);
        });

        it('a DUPLICATED name cannot land in two pieces — the dedupe is correctness', () => {
            // MEASURED: removing the dedupe left every other case in this file
            // green, because the count-based harness above synthesises UNIQUE
            // names and a dedupe is a no-op over those. Only explicit names
            // reach the branch.
            //
            // `--selector` selects by NAME, and
            // `openapi-breaking-depth.test.ts` really does declare three
            // functions called `walk` at different scopes. Two pieces both
            // naming `walk` would OVERLAP — the same three functions mutated
            // twice — and their counts would sum to more than the file has,
            // so the cover check would pass while doing duplicate work.
            const shards = packNamed(['dup'], 2, { dup: ['walk', 'walk', 'a', 'b', 'c'] });
            const union = shards.flatMap((sh) => sh.only);
            // Four DISTINCT selectors, so two pieces of 2 — not five.
            expect(union.sort()).toEqual(['a', 'b', 'c', 'walk']);
            expect(new Set(union).size).toBe(union.length);
            expect(shards.reduce((n, sh) => n + sh.selectors, 0)).toBe(4);
        });

        it('an unsplit shard carries an EMPTY selector list, not a full one', () => {
            // `ci.yml` decides whether to pass `--selector` by whether this is
            // empty. A shard that listed its selectors redundantly would make
            // the audit narrow to them and skip the file's baseline reading.
            const shards = packShards(['a', 'b'], 5, w({ a: 1, b: 1 }));
            expect(shards.map((s) => s.only)).toEqual([[]]);
        });
    });

    describe('the wiring — a perfect packer nobody calls packs nothing', () => {
        // `wired-is-not-delivered`: the arithmetic above says nothing about
        // whether `ci.yml` uses it. Both halves are pinned on the LITERAL
        // spelling, because that is what the workflow executes.
        const ci = readFileSync(path.join(ROOT, '.github/workflows/ci.yml'), 'utf8');

        it('the plan step packs with this script, and on the new knob', () => {
            expect(ci).toContain('node scripts/selector-teeth-shards.mjs');
            expect(ci).toContain('SELECTORS_PER_SHARD');
            // The old knob is gone as a LIVE value — no YAML key defining it
            // and no shell expansion reading it. Deliberately not a ban on the
            // word: both remaining mentions are comments explaining why the
            // partition changed, and "a scar is not a wound" — a check that
            // reddened on the explanation would push the next author to delete
            // the reasoning instead of the code.
            expect(ci).not.toMatch(/^\s*FILES_PER_SHARD\s*:/m);
            expect(ci).not.toContain('$FILES_PER_SHARD');
        });

        it('the audit step has a clock INSIDE the job clock, and diagnoses 124', () => {
            // When the JOB timeout fires, GitHub reports `cancelled` and the
            // tool's output is lost — "ran out of clock" and "found a
            // survivor" then look identical from a red required check, which
            // is what cost most of a cycle on #3443. `timeout` fires first so
            // the step FAILS with a message naming the cause.
            expect(ci).toMatch(/timeout 26m node scripts\/selector-teeth\.mjs/);
            // The split piece's selectors reach the tool — #3454. Without
            // this the packer would emit `only` that nothing reads, and every
            // piece would audit the WHOLE file: three times the work and a
            // cover check that still passes.
            // The EXECUTABLE form, not the bare flag name — measured: deleting
            // the loop that builds the flags left this green, because the
            // comment above it also says `--selector`. Asserting on a string
            // that prose contains is the same mistake as banning a word the
            // comments explain.
            expect(ci).toMatch(/ARGS\+=\(--selector "\$sel"\)/);
            expect(ci).toMatch(/ONLY="\$\{\{ matrix\.shard\.only \}\}"/);
            expect(ci).toMatch(/selector-teeth\.mjs "\$\{ARGS\[@\]\}"/);
            // And both dimensions of the cover are checked.
            expect(ci).toContain('COVERED_SELECTORS');
            expect(ci).toContain('selector-teeth-shards.mjs --count');
            expect(ci).toContain('"$status" -eq 124');
            expect(ci).toContain('SHARD BUDGET problem');
            // And the job clock must still be the outer bound.
            expect(ci).toMatch(/timeout-minutes: 30/);
        });
    });

    describe('selectorCount, against real files', () => {
        it('counts this file’s own module-level selectors', () => {
            // FOUR module-level function-valued declarations here —
            // `packShards`, `packNamed`, `selectorCount` and `w` — so the
            // count is a FIXED,
            // checkable number rather than a floor, which is what makes this a
            // control on the PARSER rather than on the repo's contents.
            //
            // It is also self-maintaining in the honest direction: add a
            // helper to this file and this number has to move, which is a
            // reminder that every helper added here costs the audit a jest
            // invocation — the thing #3451 is about.
            expect(selectorCount(path.join(ROOT, 'tests/unit/ci/selector-teeth-shards.test.ts'))).toBe(4);
        });

        it('reports 0 for a path that cannot be read, rather than throwing', () => {
            // The plan hands over paths from a diff; a rename race must not
            // fail the whole partition. The AUDIT fails loudly on a missing
            // file, which is the right place for that.
            expect(selectorCount(path.join(ROOT, 'tests/unit/ci/does-not-exist.test.ts'))).toBe(0);
        });

        it('finds the dense file that motivated the change', () => {
            // A floor rather than an equality: the file is expected to change.
            // What must stay true is that it is well over the budget, because
            // if it were not, this packing would have no case to answer.
            const dense = selectorCount(
                path.join(ROOT, 'tests/contracts/openapi-breaking-depth.test.ts'),
            );
            expect(dense).toBeGreaterThan(12);
        });
    });
});
