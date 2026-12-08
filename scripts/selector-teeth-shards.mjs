/**
 * Pack the selector audit's files into shards by SELECTOR COUNT — #3451.
 *
 * ## The defect
 *
 * `selector-teeth-plan` partitioned by FILE COUNT (`FILES_PER_SHARD: 3`),
 * while a file's audit cost is `one baseline run + one mutated run per
 * module-level selector` — each a separate jest invocation at the 44-54s
 * `selector-teeth-rotation.mjs` measures. So a shard's wall clock was set by
 * however many auditable declarations its three files happened to carry, and
 * nothing bounded that.
 *
 * Measured on #3443: `tests/contracts/openapi-breaking-depth.test.ts` carries
 * **20** selectors against a population mean of ~2.4 (1,621 mutations over 686
 * files, from the rotation's own measurement). Its shard hit
 * `timeout-minutes: 30` three times — 30m15s, 29m08s and 30m16s. Twice the
 * required check went red with NO audit output at all, because the job was
 * cancelled before the tool could report, which costs a reader the entire
 * diagnosis: "the shard timed out" and "the shard found a survivor" look
 * identical from a red tick.
 *
 * ## The rule
 *
 * Greedy first-fit in the INPUT ORDER, to a budget in selectors. Order is
 * preserved rather than sorted by weight, because the input is a diff or a
 * rotation slice and a reader scanning the shard labels should see the files
 * in the order the plan listed them; packing quality is not the point, the
 * CEILING is.
 *
 * A file whose own count meets or exceeds the budget takes a shard to itself.
 * That is the case that was failing, and it is why the budget is a target
 * rather than a guarantee: a single file cannot be split, so its shard costs
 * what it costs. The LOG says so per shard, so an over-budget shard is visible
 * before it is slow.
 *
 * A file with ZERO selectors still occupies a slot: the tool runs a baseline
 * on it and reports it as `NOT AUDITED`, which is a real reading with its own
 * ceiling, so it must not be silently dropped from the cover.
 *
 * ## Why a script rather than more `jq`
 *
 * The weight has to come from the TypeScript parser — `selectorsIn` is the
 * same function the audit itself uses, imported rather than reimplemented, so
 * the packer and the auditor cannot disagree about what a selector is. A
 * second definition of "module-level function-valued declaration" is exactly
 * the drift this file exists to avoid.
 */
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { selectorsIn } from './selector-teeth.mjs';

/** Default budget. ~12 selectors is ~13 invocations, ~11 min at 50s each. */
const DEFAULT_BUDGET = 12;

/**
 * Selectors in one file, or 0 when it cannot be read.
 *
 * Unreadable is NOT an error here: the plan hands over paths from a diff, and
 * a deleted-then-restored path or a rename race would otherwise fail the whole
 * partition. The audit itself fails loudly on a missing file, which is the
 * right place for it — this function only decides how to group.
 */
export function selectorCount(file) {
    try {
        return selectorsIn(readFileSync(file, 'utf8')).length;
    } catch {
        return 0;
    }
}

/** `a/b/c.test.ts +2` — the matrix label, unchanged from the jq version. */
function labelFor(files) {
    return basename(files[0]) + (files.length > 1 ? ` +${files.length - 1}` : '');
}

/**
 * Greedy first-fit by weight, in input order.
 *
 * `weights` is injected so the packing is testable without a filesystem — the
 * property worth asserting is the ARITHMETIC, and reading real files to assert
 * it would make the test depend on how many selectors some guard happens to
 * have today.
 */
export function packShards(files, budget = DEFAULT_BUDGET, weights = selectorCount) {
    const shards = [];
    let current = [];
    let currentWeight = 0;
    for (const file of files) {
        const w = weights(file);
        // Its own shard: adding anything else only makes a shard that is
        // already over budget worse.
        if (w >= budget) {
            if (current.length > 0) {
                shards.push({ files: current, selectors: currentWeight });
                current = [];
                currentWeight = 0;
            }
            shards.push({ files: [file], selectors: w });
            continue;
        }
        if (current.length > 0 && currentWeight + w > budget) {
            shards.push({ files: current, selectors: currentWeight });
            current = [];
            currentWeight = 0;
        }
        current.push(file);
        currentWeight += w;
    }
    if (current.length > 0) shards.push({ files: current, selectors: currentWeight });
    return shards;
}

if (process.argv[1] && process.argv[1].endsWith('selector-teeth-shards.mjs')) {
    const budget = Number(process.env.SELECTORS_PER_SHARD || DEFAULT_BUDGET);
    if (!Number.isInteger(budget) || budget < 1) {
        console.error(
            `selector-teeth-shards: SELECTORS_PER_SHARD must be a positive integer, got `
                + `'${process.env.SELECTORS_PER_SHARD}'`,
        );
        process.exit(2);
    }
    const files = readFileSync(0, 'utf8')
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
    // REFUSE an empty population rather than printing `[]`. An empty matrix is
    // skipped, and a skipped job is ABSENT rather than red — the
    // green-audit-of-nothing this whole job exists to prevent. The plan step
    // handles its own legitimate zero case BEFORE calling this.
    if (files.length === 0) {
        console.error('selector-teeth-shards: refusing to partition an empty file list');
        process.exit(1);
    }
    const shards = packShards(files, budget);
    for (const s of shards) {
        console.error(
            `  shard ${labelFor(s.files)}: ${s.selectors} selector(s)`
                + `${s.selectors >= budget ? ' — OVER BUDGET, cannot be split further' : ''}`,
        );
        for (const f of s.files) console.error(`    ${f} (${selectorCount(f)})`);
    }
    console.log(
        JSON.stringify(
            shards.map((s) => ({
                files: s.files.join(' '),
                label: labelFor(s.files),
                selectors: s.selectors,
            })),
        ),
    );
}
