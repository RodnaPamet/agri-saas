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
}

/** `packShards` in a child, with injected weights. */
function packShards(files: string[], budget: number, weights: Record<string, number>): Shard[] {
    const src = `
        import { packShards } from ${JSON.stringify(SCRIPT)};
        const weights = ${JSON.stringify(weights)};
        console.log(JSON.stringify(
            packShards(${JSON.stringify(files)}, ${budget}, (f) => weights[f] ?? 0),
        ));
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

    it('gives a file at or over the budget a shard to ITSELF — the failing case', () => {
        // `openapi-breaking-depth.test.ts` at 18 against a budget of 12. It
        // cannot be split, so the budget is a target rather than a guarantee;
        // what matters is that nothing is packed ALONGSIDE it, which is what
        // took that shard from 18 invocations to 20+.
        const shards = packShards(['small', 'dense', 'other'], 12, w({ small: 2, dense: 18, other: 3 }));
        expect(shards.map((s) => s.files)).toEqual([['small'], ['dense'], ['other']]);
        expect(shards[1].selectors).toBe(18);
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

    it('never emits an empty shard', () => {
        const shards = packShards(['a', 'dense', 'b'], 5, w({ a: 5, dense: 9, b: 1 }));
        for (const s of shards) expect(s.files.length).toBeGreaterThan(0);
        expect(shards.flatMap((s) => s.files)).toEqual(['a', 'dense', 'b']);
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
            expect(ci).toContain('"$status" -eq 124');
            expect(ci).toContain('SHARD BUDGET problem');
            // And the job clock must still be the outer bound.
            expect(ci).toMatch(/timeout-minutes: 30/);
        });
    });

    describe('selectorCount, against real files', () => {
        it('counts this file’s own module-level selectors', () => {
            // THREE module-level function-valued declarations here —
            // `packShards`, `selectorCount` and `w` — so the count is a FIXED,
            // checkable number rather than a floor, which is what makes this a
            // control on the PARSER rather than on the repo's contents.
            //
            // It is also self-maintaining in the honest direction: add a
            // helper to this file and this number has to move, which is a
            // reminder that every helper added here costs the audit a jest
            // invocation — the thing #3451 is about.
            expect(selectorCount(path.join(ROOT, 'tests/unit/ci/selector-teeth-shards.test.ts'))).toBe(3);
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
