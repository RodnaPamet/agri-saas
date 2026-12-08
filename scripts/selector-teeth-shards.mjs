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
 * The module-level selector NAMES in one file, or `[]` when it cannot be read.
 *
 * Names rather than a count since #3454: a file whose own count exceeds the
 * budget is split ACROSS shards by selector, and `--selector <name>` is how
 * the audit is told which piece to mutate.
 *
 * Unreadable is NOT an error here: the plan hands over paths from a diff, and
 * a deleted-then-restored path or a rename race would otherwise fail the whole
 * partition. The audit itself fails loudly on a missing file, which is the
 * right place for it — this function only decides how to group.
 */
export function selectorNames(file) {
    try {
        // DISTINCT names, and that is load-bearing rather than tidy.
        // `--selector` selects by NAME, so a file declaring three functions
        // called `walk` at different scopes — `openapi-breaking-depth.test.ts`
        // does — cannot have them separated: whichever piece names `walk`
        // audits all three. Without the dedupe two pieces would both carry it,
        // the pieces would OVERLAP, and the per-piece counts would sum to more
        // than the file has, which is a cover check that passes while doing
        // duplicate work.
        //
        // The honest consequence: a piece holding a duplicated name costs more
        // invocations than its weight says. That makes the budget slightly
        // optimistic for such a file and is still strictly better than the
        // alternative, which is not splitting at all.
        return [...new Set(selectorsIn(readFileSync(file, 'utf8')).map((s) => s.name))];
    } catch {
        return [];
    }
}

/** How many a file carries. Kept as its own export — callers want the number. */
export function selectorCount(file) {
    return selectorNames(file).length;
}

/** `a/b/c.test.ts +2` — the matrix label, unchanged from the jq version. */
function labelFor(files) {
    return basename(files[0]) + (files.length > 1 ? ` +${files.length - 1}` : '');
}

/**
 * Greedy first-fit by weight, in input order — and a file OVER the budget is
 * SPLIT across shards by selector (#3454).
 *
 * #3451 gave such a file a shard to itself, and measured on the first run
 * where that happened it is not enough: `openapi-breaking-depth.test.ts` at 18
 * selectors took **27m59s** alone, against a 26-minute step clock inside a
 * 30-minute job. It passed with minutes to spare, so the next selector added
 * to that file fails the shard — and the failure is a 26-minute wait for a
 * diagnostic.
 *
 * Splitting needs no cost model, which is why it beats weighting by a measured
 * per-file cost: a shard of N selectors costs N invocations whatever the file.
 * The tool already supports it — `--selector <name>`, repeatable, built by
 * #2479 for exactly this, and it REFUSES a name that does not exist at module
 * level, so a stale split fails loudly rather than auditing nothing.
 *
 * `weights` is injected so the packing is testable without a filesystem — the
 * property worth asserting is the ARITHMETIC, and reading real files to assert
 * it would make the test depend on how many selectors some guard happens to
 * have today.
 */
export function packShards(files, budget = DEFAULT_BUDGET, weights = selectorNames) {
    // DEDUPED HERE TOO, not only in `selectorNames` — the partition property
    // belongs where the partition is made. Measured: with the dedupe in the
    // reader alone, injecting duplicate names straight into this function
    // produced OVERLAPPING pieces, and every test passed because the harness
    // that drives it synthesises unique names. An exported function whose
    // contract is "the pieces partition the selectors" has to hold that for
    // whatever it is handed.
    const namesOf = (f) => [...new Set(weights(f))];
    const shards = [];
    let current = [];
    let currentWeight = 0;
    const flush = () => {
        if (current.length > 0) shards.push({ files: current, selectors: currentWeight, only: [] });
        current = [];
        currentWeight = 0;
    };
    for (const file of files) {
        const names = namesOf(file);
        const w = names.length;
        // OVER the budget: its own shards, one per chunk of selectors. Nothing
        // is packed alongside, because a shard already at its ceiling has no
        // room, and the chunks carry `only` so each audits its own piece.
        if (w > budget) {
            flush();
            for (let i = 0; i < names.length; i += budget) {
                const chunk = names.slice(i, i + budget);
                shards.push({ files: [file], selectors: chunk.length, only: chunk });
            }
            continue;
        }
        // AT the budget: its own shard, whole. Splitting a file that exactly
        // fits would buy nothing and cost an extra baseline run.
        if (w === budget) {
            flush();
            shards.push({ files: [file], selectors: w, only: [] });
            continue;
        }
        if (current.length > 0 && currentWeight + w > budget) flush();
        current.push(file);
        currentWeight += w;
    }
    flush();
    return shards;
}

/**
 * `a/b/c.test.ts +2`, or `c.test.ts [2/3]` for one piece of a split file.
 *
 * The piece index is in the LABEL because the matrix job name is built from
 * it, and "which guard is theirs" has to be answerable from the job list —
 * three identically named jobs for one file would make a failure unattributable
 * to its piece.
 */
function labelled(shard, pieceIndex, pieceCount) {
    const base = labelFor(shard.files);
    return pieceCount > 1 ? `${base} [${pieceIndex}/${pieceCount}]` : base;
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

    // `--count` prints the total selector count and nothing else, so the plan
    // step can cross-check the partition's arithmetic against a SEPARATE
    // invocation rather than against a number the packer attested to itself.
    if (process.argv.includes('--count')) {
        console.log(String(files.reduce((n, f) => n + selectorNames(f).length, 0)));
        process.exit(0);
    }

    const shards = packShards(files, budget);
    // Piece numbering is per FILE, so `[2/3]` means the second of that file's
    // three pieces rather than the second shard overall.
    const pieces = new Map();
    for (const s of shards) {
        if (s.only.length === 0) continue;
        const k = s.files[0];
        pieces.set(k, (pieces.get(k) ?? 0) + 1);
    }
    const seen = new Map();
    const out = shards.map((s) => {
        const k = s.files[0];
        const total = s.only.length === 0 ? 1 : (pieces.get(k) ?? 1);
        const idx = s.only.length === 0 ? 1 : (seen.set(k, (seen.get(k) ?? 0) + 1), seen.get(k));
        const label = labelled(s, idx, total);
        console.error(
            `  shard ${label}: ${s.selectors} selector(s)`
                + (s.only.length > 0 ? ` — SPLIT piece, auditing: ${s.only.join(', ')}` : ''),
        );
        for (const f of s.files) console.error(`    ${f} (${selectorCount(f)} in file)`);
        return {
            files: s.files.join(' '),
            label,
            selectors: s.selectors,
            only: s.only.join(' '),
        };
    });
    console.log(JSON.stringify(out));
}
