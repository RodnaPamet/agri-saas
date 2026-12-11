/**
 * No mutation may be left lying in the tree.
 *
 * `scripts/selector-teeth.mjs` writes a mutation into a real source file and
 * restores it afterwards. A SIGKILL — a CI timeout, a `pkill`, an OOM — skips
 * `finally`, leaving the file MUTATED and a `.teeth-bak` beside it. That
 * happened while the script was being written: a two-minute command timeout
 * killed it mid-run and left `no-legacy-peer-deps.test.ts` gutted in the
 * working tree. Nothing would have stopped that being committed.
 *
 * The script self-heals on its next run, and catches every signal it can. This
 * is the backstop for the one it cannot catch.
 *
 * ## The hint used to be an instruction, and it could destroy work — #2365
 *
 * It read: *"a killed selector-teeth run left a MUTATED source file here;
 * restore it from its .teeth-bak"*. Following that on 2026-10-25 would have
 * reverted a merged fix. Measured:
 *
 *     restore-drill-targets-what-exists.test.ts          20:13  12173 B
 *     restore-drill-targets-what-exists.test.ts.teeth-bak 14:43  10228 B
 *
 * The source was identical to `HEAD`. The backup predated `d73edaa7e` — the
 * commit that ADDED the repair the backup lacked — so copying it back would
 * have silently restored a guard that graded nothing.
 *
 * The faulty assumption is that a `.teeth-bak` is always NEWER than the
 * mutation it protects against. True within one run; false for a backup
 * orphaned by a kill in an earlier session, after which the source moves on
 * and gets committed while the stale backup still LOOKS like the rescue copy.
 *
 * So this no longer instructs. It compares both sides against `HEAD` and says
 * which way to go, or refuses to advise when it cannot tell.
 *
 * ## A gutted file with NO backup beside it — #3441
 *
 * Everything above keys on the BACKUP: the script's `[recovered]` path needs a
 * `.teeth-bak[.pid]` to restore from, and the scan below selects files by
 * `BACKUP_SUFFIX`. So every control over this tool keyed on an artefact the
 * failure can destroy — and a run that is killed after writing the mutation but
 * before (or while) writing its backup, or whose backup is removed by anything
 * at all, leaves a gutted source that LOOKS like a clean tree.
 *
 * #3375 closed the one way that state was known to arise (two concurrent
 * sweeps sharing one fixed backup path, now pid-unique and adopted only from a
 * dead owner). It did not make the state detectable, and #3375's own third
 * proposal is the detector that would: compare each audited file against
 * `HEAD` and report one whose selector body has become a gut.
 *
 * That is `guttedSelectors` below, and it reads the SOURCE — something a
 * killed or clobbered run cannot touch — rather than an artefact beside it.
 *
 * ### The cut, and why it does not block ordinary work
 *
 * `{ return []; }` is legal code somebody may genuinely write, and this repo's
 * pre-commit hook runs this guard. So the rule is not "a body that looks like a
 * gut": it is **a selector `HEAD` defines with a DIFFERENT body whose body is
 * now exactly what the mutator writes**. Measured on six synthetic cases before
 * a line of it shipped —
 *
 *   caught: a block selector gutted to `{ return []; }`; an expression selector
 *           gutted to `([])`;
 *   quiet:  a clean tree; a NEW stub somebody is writing that returns `[]`; a
 *           body committed as `([])`; an ordinary edit to a selector.
 *
 * A new stub cannot be a mutation OF `HEAD`, which is what keeps the honest
 * case out of the way.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(__dirname, '..', '..');
const TOOL = path.join(ROOT, 'scripts/selector-teeth.mjs');

/**
 * `<file>.teeth-bak` (pre-#3375) or `<file>.teeth-bak.<pid>` (current).
 *
 * Anchored at the END so a source file merely NAMED `…teeth-bak-notes.ts`
 * is not reported as a stray, and the pid group is digits-only so the
 * `rel` derivation below cannot strip part of a real filename.
 */
export const BACKUP_SUFFIX = /\.teeth-bak(\.\d+)?$/;

/**
 * What to do about one stray backup, from the three facts that decide it.
 *
 * Pure, and exported so the controls below can feed it combinations the repo
 * does not currently contain — which is the whole reason the original hint was
 * never caught being wrong: there was no stray in the tree to test it against
 * until one appeared for real.
 */
export type StrayVerdict = 'delete-the-backup' | 'restore-from-the-backup' | 'inspect-both' | 'untracked';

export function classifyStray(facts: {
    tracked: boolean;
    sourceMatchesHead: boolean;
    backupMatchesHead: boolean;
}): StrayVerdict {
    // Nothing to compare against, so no advice can be derived.
    if (!facts.tracked) return 'untracked';
    // The source is committed and intact: the backup is a leftover from an
    // earlier run and is the older artefact. This is the #2365 case.
    if (facts.sourceMatchesHead) return 'delete-the-backup';
    // The source was mutated and the backup is the committed state — the case
    // the original hint assumed was the only one.
    if (facts.backupMatchesHead) return 'restore-from-the-backup';
    // Neither side is HEAD. Could be a real edit plus a stale backup, or a
    // mutation on top of uncommitted work. Refusing to advise is the only
    // honest answer; guessing here is what the old hint did.
    return 'inspect-both';
}

const ADVICE: Readonly<Record<StrayVerdict, string>> = {
    'delete-the-backup':
        'the SOURCE matches HEAD, so this backup is a stale leftover from an earlier run '
        + '— DELETE the .teeth-bak. Do NOT copy it over the source: it may predate commits to it.',
    'restore-from-the-backup':
        'the source differs from HEAD and the backup IS HEAD — a killed run left a mutation. '
        + 'Restore the source from the .teeth-bak, then delete it.',
    'inspect-both':
        'NEITHER the source nor the backup matches HEAD. This may be your own uncommitted work '
        + 'with a mutation on top. Inspect both by hand; do not copy either blindly.',
    untracked: 'the source is not tracked, so nothing can be compared to HEAD. Inspect by hand.',
};

/** `git show HEAD:<rel>`, or null when the path is not in HEAD. */
function headBlob(rel: string): string | null {
    try {
        return execFileSync('git', ['show', `HEAD:${rel}`], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    } catch {
        return null;
    }
}

function walk(dir: string, out: string[] = []): string[] {
    if (!fs.existsSync(dir)) {
        // A throw, not a silent return: a renamed root would empty this
        // selection and the assertion below would pass over nothing.
        throw new Error(`scan root does not exist: ${dir}`);
    }
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.name === 'node_modules' || e.name === '.git') continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full, out);
        else out.push(full);
    }
    return out;
}

describe('selector-teeth leaves no mutation behind', () => {
    const files = walk(path.join(ROOT, 'tests')).concat(walk(path.join(ROOT, 'scripts')));

    it('the scan actually read files — a control on the emptiness below', () => {
        expect(files.length).toBeGreaterThan(100);
    });

    describe('the advice is DERIVED, not assumed — the controls (#2365)', () => {
        // Every combination, on synthetic facts. None of these states exists in
        // the tree right now, which is precisely why the wrong advice sat here
        // unchallenged until a real stray appeared: a guard that can only read
        // the repo can only be tested against what the repo happens to hold.

        it('a stale backup beside a committed source says DELETE THE BACKUP', () => {
            // The #2365 case, and the one the old hint got exactly backwards.
            expect(classifyStray({ tracked: true, sourceMatchesHead: true, backupMatchesHead: false }))
                .toBe('delete-the-backup');
            // Also when the backup happens to equal HEAD: the source is still
            // intact, so there is still nothing to restore.
            expect(classifyStray({ tracked: true, sourceMatchesHead: true, backupMatchesHead: true }))
                .toBe('delete-the-backup');
        });

        it('a mutated source with a HEAD backup says RESTORE', () => {
            expect(classifyStray({ tracked: true, sourceMatchesHead: false, backupMatchesHead: true }))
                .toBe('restore-from-the-backup');
        });

        it('neither side matching HEAD refuses to advise', () => {
            // Uncommitted work with a mutation on top. Copying either way loses
            // something, so the only honest output is "inspect".
            expect(classifyStray({ tracked: true, sourceMatchesHead: false, backupMatchesHead: false }))
                .toBe('inspect-both');
        });

        it('an untracked source cannot be compared, and says so', () => {
            expect(classifyStray({ tracked: false, sourceMatchesHead: false, backupMatchesHead: false }))
                .toBe('untracked');
        });

        it('every verdict has advice, and none of it says restore unconditionally', () => {
            const verdicts: StrayVerdict[] = [
                'delete-the-backup',
                'restore-from-the-backup',
                'inspect-both',
                'untracked',
            ];
            for (const v of verdicts) {
                expect({ v, hasAdvice: (ADVICE[v]?.length ?? 0) > 60 }).toEqual({ v, hasAdvice: true });
            }
            // The regression pin: the DELETE case must warn against copying,
            // because that is the action the previous message prescribed and
            // the one that would have reverted a merged fix.
            expect(ADVICE['delete-the-backup']).toMatch(/Do NOT copy/);
            expect(ADVICE['delete-the-backup']).toMatch(/predate/);
        });

        it('the matcher sees BOTH backup name shapes, and nothing else — #3375', () => {
            // The pid-unique name landed with #3375. A matcher that still only
            // knew `.teeth-bak` would select nothing while a mutation sat in
            // the tree beside `…​.teeth-bak.41234`, and would report that as a
            // pass — this guard's own failure mode, one level up.
            expect(BACKUP_SUFFIX.test('tests/guards/x.test.ts.teeth-bak')).toBe(true);
            expect(BACKUP_SUFFIX.test('tests/guards/x.test.ts.teeth-bak.41234')).toBe(true);
            // Not a backup: a source file that merely contains the word, and a
            // non-numeric tail, which would otherwise make the `rel`
            // derivation below strip part of a real filename.
            expect(BACKUP_SUFFIX.test('scripts/teeth-bak-notes.ts')).toBe(false);
            expect(BACKUP_SUFFIX.test('tests/guards/x.test.ts.teeth-bak.notapid')).toBe(false);
            // And the derivation round-trips for both shapes.
            expect('a.ts.teeth-bak'.replace(BACKUP_SUFFIX, '')).toBe('a.ts');
            expect('a.ts.teeth-bak.41234'.replace(BACKUP_SUFFIX, '')).toBe('a.ts');
        });

        it('headBlob answers for a tracked file and null for a missing one', () => {
            // A control on the git read itself. If it threw for everything, every
            // stray would be classified `untracked` and the diagnosis would be
            // uniformly useless while the assertion still passed on an empty tree.
            expect(typeof headBlob('package.json')).toBe('string');
            expect(headBlob('this/path/does/not/exist/in/head.txt')).toBeNull();
        });
    });

    it('no .teeth-bak is left in the tree', () => {
        // BOTH name shapes — #3375 made the backup pid-unique
        // (`<file>.teeth-bak.<pid>`) so two concurrent sweeps cannot consume
        // each other's, and the pid-less form stays matched because a stray
        // written by a pre-#3375 run is still a stray. Matching only the old
        // shape would have left this guard reading an empty selection while a
        // mutation sat in the tree — the failure it exists to prevent, in its
        // own matcher.
        const stray = files.filter((f) => BACKUP_SUFFIX.test(f)).map((f) => path.relative(ROOT, f));

        // A DIAGNOSIS per stray rather than one instruction for all of them.
        // The failure message is the only thing a reader acts on, so it has to
        // be derived from this tree's state and not from an assumption about
        // which copy is newer.
        const diagnosis = stray.map((bak) => {
            const rel = bak.replace(BACKUP_SUFFIX, '');
            const head = headBlob(rel);
            const source = fs.existsSync(path.join(ROOT, rel))
                ? fs.readFileSync(path.join(ROOT, rel), 'utf8')
                : null;
            const backup = fs.readFileSync(path.join(ROOT, bak), 'utf8');
            const verdict = classifyStray({
                tracked: head !== null,
                sourceMatchesHead: head !== null && source === head,
                backupMatchesHead: head !== null && backup === head,
            });
            return `${bak}: ${ADVICE[verdict]}`;
        });

        expect(diagnosis).toEqual([]);
    });

    // ── the mutation with no backup beside it (#3441) ─────────────────────

    interface GutHit { name: string; line: number; body: string }

    /**
     * Selectors whose body is exactly a gut, and which `head` defines with
     * something else — computed by the MUTATOR's own `GUTS`, `gutBodyFor` and
     * `selectorsIn`, inside a real node process.
     *
     * A direct import cannot work: ts-jest compiles this file to CJS and a
     * `.mjs` is not requireable from there — `Must use import to load ES
     * Module`, which is what the first draft of this got. Spawning node runs
     * the ACTUAL module the CLI runs, which is the point: a reimplementation
     * of the rule here would pass while the tool spliced something else.
     * `selector-teeth-reports-its-denominator` reaches the same exports the
     * same way and its comment records the same reason.
     *
     * ONE process for the whole batch. Per-file spawning would pay node's
     * startup 300+ times, and a guard slow enough to be moved out of the
     * default population protects nothing.
     *
     * The payload travels as base64 on STDIN — not argv, which has a length
     * limit this would exceed, and not a temp file, which is the
     * `js/insecure-temporary-file` shape CodeQL correctly flagged on this
     * guard's neighbour.
     *
     * Both halves of the rule are load-bearing. Without the gut-body match it
     * reports every edited selector; without the `head` comparison it reports
     * a stub somebody is writing.
     */
    function guttedSelectorsBatch(
        inputs: { key: string; src: string; head: string }[],
    ): Record<string, GutHit[]> {
        if (inputs.length === 0) return {};
        const script =
            `import { GUTS, gutBodyFor, selectorsIn } from ${JSON.stringify(pathToFileURL(TOOL).href)};`
            + `const chunks = []; for await (const c of process.stdin) chunks.push(c);`
            + `const inputs = JSON.parse(Buffer.concat(chunks).toString('utf8'));`
            + `const gutBodies = new Set([...GUTS.map((g) => gutBodyFor('block', g)),`
            + ` ...GUTS.map((g) => gutBodyFor('expr', g))]);`
            + `const out = {};`
            + `for (const { key, src, head } of inputs) {`
            + `  const headByName = new Map(selectorsIn(head).map((x) => [x.name, x]));`
            + `  const hits = [];`
            + `  for (const sel of selectorsIn(src)) {`
            + `    const body = src.slice(sel.bodyStart, sel.bodyEnd);`
            + `    if (!gutBodies.has(body)) continue;`
            + `    const inHead = headByName.get(sel.name);`
            + `    if (!inHead) continue;`
            + `    if (head.slice(inHead.bodyStart, inHead.bodyEnd) === body) continue;`
            + `    hits.push({ name: sel.name, line: sel.line, body });`
            + `  }`
            + `  out[key] = hits;`
            + `}`
            + `process.stdout.write(JSON.stringify(out));`;
        const out = execFileSync('node', ['--input-type=module', '-e', script], {
            cwd: ROOT,
            encoding: 'utf-8',
            input: JSON.stringify(inputs),
            maxBuffer: 256 * 1024 * 1024,
        });
        return JSON.parse(out.trim()) as Record<string, GutHit[]>;
    }

    /** The single-input convenience the controls below read better with. */
    function guttedSelectors(src: string, head: string): GutHit[] {
        return guttedSelectorsBatch([{ key: 'one', src, head }]).one ?? [];
    }

    /** `GUTS` and `gutBodyFor`, read from the tool once. */
    function toolGutShapes(): { guts: string[]; block: Record<string, string>; expr: Record<string, string> } {
        const script =
            `import { GUTS, gutBodyFor } from ${JSON.stringify(pathToFileURL(TOOL).href)};`
            + `const block = {}, expr = {};`
            + `for (const g of GUTS) { block[g] = gutBodyFor('block', g); expr[g] = gutBodyFor('expr', g); }`
            + `process.stdout.write(JSON.stringify({ guts: GUTS, block, expr }));`;
        const out = execFileSync('node', ['--input-type=module', '-e', script], {
            cwd: ROOT,
            encoding: 'utf-8',
        });
        return JSON.parse(out.trim());
    }

    const SHAPES = toolGutShapes();
    const gutsFromTool = (): string[] => SHAPES.guts;
    const blockGut = (g: string): string => SHAPES.block[g];
    const exprGut = (g: string): string => SHAPES.expr[g];

    describe('the gut detector, on synthetic trees — the controls', () => {
        // The live count is ZERO, so without these the assertion below is a
        // statement about an empty set, and a detector that stopped matching
        // would read exactly like a clean tree.
        const HEAD_SRC = [
            'export function pick(files) {',
            "    return files.filter((f) => f.endsWith('.ts'));",
            '}',
            'export const other = (x) => x.map((y) => y + 1);',
            '',
        ].join('\n');

        it('catches a BLOCK selector gutted in place', () => {
            const mutated = HEAD_SRC.replace(
                "{\n    return files.filter((f) => f.endsWith('.ts'));\n}",
                blockGut('[]'),
            );
            expect(guttedSelectors(mutated, HEAD_SRC).map((h) => h.name)).toEqual(['pick']);
        });

        it('catches an EXPRESSION selector gutted in place', () => {
            // The shape a bare `{}` gut would get wrong if it were not
            // parenthesised, which is why the formatter is shared.
            const mutated = HEAD_SRC.replace('x.map((y) => y + 1)', exprGut('[]'));
            expect(guttedSelectors(mutated, HEAD_SRC).map((h) => h.name)).toEqual(['other']);
        });

        it('every gut in the mutator\'s list is recognised, in both kinds', () => {
            // The list is shared, so this cannot drift — but a FORMATTER change
            // that broke recognition for one kind would still be silent. 18
            // cases, derived.
            for (const gut of gutsFromTool()) {
                const block = HEAD_SRC.replace(
                    "{\n    return files.filter((f) => f.endsWith('.ts'));\n}",
                    blockGut(gut),
                );
                expect({ gut, kind: 'block', hits: guttedSelectors(block, HEAD_SRC).map((h) => h.name) })
                    .toEqual({ gut, kind: 'block', hits: ['pick'] });

                const expr = HEAD_SRC.replace('x.map((y) => y + 1)', exprGut(gut));
                expect({ gut, kind: 'expr', hits: guttedSelectors(expr, HEAD_SRC).map((h) => h.name) })
                    .toEqual({ gut, kind: 'expr', hits: ['other'] });
            }
        });

        it('a clean tree reports nothing', () => {
            expect(guttedSelectors(HEAD_SRC, HEAD_SRC)).toEqual([]);
        });

        it('a NEW stub returning [] is not a mutation of HEAD', () => {
            // The false positive that would block a commit. Somebody writing a
            // selector that genuinely returns `[]` must not be stopped, and
            // HEAD not defining it is what tells the two apart.
            const added = `${HEAD_SRC}\nexport function fresh() ${blockGut('[]')}\n`;
            expect(guttedSelectors(added, HEAD_SRC)).toEqual([]);
        });

        it('a body COMMITTED as a gut is not a mutation either', () => {
            const committed = HEAD_SRC.replace('x.map((y) => y + 1)', exprGut('[]'));
            expect(guttedSelectors(committed, committed)).toEqual([]);
        });

        it('an ordinary edit to a selector reports nothing', () => {
            const edited = HEAD_SRC.replace("f.endsWith('.ts')", "f.endsWith('.tsx')");
            expect(guttedSelectors(edited, HEAD_SRC)).toEqual([]);
        });
    });

    it('no audited file has a selector gutted, backup or not', () => {
        // The population is what `selector-teeth` audits: `tests/guards` and
        // `tests/guardrails`. Untracked files are skipped — nothing in HEAD to
        // compare against, so nothing can be a mutation of it — and that is the
        // one state this detector cannot speak to, which the stray-backup scan
        // above still covers.
        const audited = files.filter(
            (f) =>
                (f.includes(`${path.sep}guards${path.sep}`) || f.includes(`${path.sep}guardrails${path.sep}`))
                && f.endsWith('.ts')
                && !BACKUP_SUFFIX.test(f),
        );
        expect(audited.length).toBeGreaterThan(300);

        // Only the files that DIFFER from HEAD can hold a mutation of it, and
        // one `git diff` answers that for the whole tree. Reading every audited
        // file and `git show`-ing its blob cost 9.6s — a guard slow enough to
        // be moved out of the default population protects nothing, and this
        // one runs on every commit.
        //
        // Untracked files are absent from this list by construction, which is
        // the right exclusion: nothing in HEAD to compare against, so nothing
        // can be a mutation OF it. That is the one state this detector cannot
        // speak to, and the stray-backup scan above still covers it.
        const auditedRel = new Set(audited.map((f) => path.relative(ROOT, f)));
        const changed = execFileSync(
            'git',
            ['diff', '--name-only', 'HEAD', '--', 'tests/guards', 'tests/guardrails'],
            { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
        )
            .split('\n')
            .map((l) => l.trim())
            .filter((l) => l.length > 0 && auditedRel.has(l));

        const batch: { key: string; src: string; head: string }[] = [];
        for (const rel of changed) {
            const head = headBlob(rel);
            if (head === null) continue;
            const abs = path.join(ROOT, rel);
            if (!fs.existsSync(abs)) continue;
            const src = fs.readFileSync(abs, 'utf8');
            if (src === head) continue;
            batch.push({ key: rel, src, head });
        }

        const hits = guttedSelectorsBatch(batch);
        const gutted: string[] = [];
        for (const [rel, fileHits] of Object.entries(hits)) {
            for (const hit of fileHits) {
                gutted.push(
                    `${rel}:${hit.line} — selector \`${hit.name}\` has the body \`${hit.body}\`, `
                        + 'which is what selector-teeth writes. A killed run left this mutation '
                        + 'behind with no .teeth-bak to restore from: '
                        + `recover it with \`git checkout HEAD -- ${rel}\` unless you have other `
                        + 'uncommitted work in that file, in which case restore the body by hand.',
                );
            }
        }
        expect(gutted).toEqual([]);
    });
});
