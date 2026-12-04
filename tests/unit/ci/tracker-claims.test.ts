/**
 * The tracker-claim audit's semantics, EXECUTED — #2926.
 *
 * The audit answers "does any tracker claim point at a CLOSED issue without
 * saying so", and it fails on `unaudited` as well as on `stale`. Both are
 * decisions a reader has to take on trust unless something runs them.
 *
 * This SPAWNS the script rather than importing its core, which is the
 * convention `release-sbom-audit.test.ts` argues for: strictly stronger,
 * because it covers the CLI wiring and the exit code, and CI reads the exit
 * code rather than the verdict object. The tree and the issue states come from
 * the two test-only overrides, so nothing here touches the network or the real
 * repository.
 */
import { spawnSync } from 'child_process';
import { mkdtempSync, writeFileSync } from 'fs';
import * as os from 'os';
import * as path from 'path';

const SCRIPT = path.resolve(__dirname, '../../../scripts/ci/check-tracker-claims.mjs');

/** Mirrors MIN_CLAIMS in the script. Asserted below, so it cannot drift. */
const FLOOR = 15;

/** Enough claims to clear the floor, every one naming an OPEN issue. */
function padding(n: number): Record<string, string> {
    const tree: Record<string, string> = {};
    for (let i = 0; i < n; i += 1) tree[`src/pad-${i}.ts`] = `// tracked in #${1000 + i}\n`;
    return tree;
}
function openStates(n: number): Record<string, string> {
    const st: Record<string, string> = {};
    for (let i = 0; i < n; i += 1) st[String(1000 + i)] = 'OPEN';
    return st;
}

function audit(tree: Record<string, string>, states: Record<string, string>) {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'trkclaims-'));
    const treeFile = path.join(dir, 'tree.json');
    const stateFile = path.join(dir, 'states.json');
    writeFileSync(treeFile, JSON.stringify(tree));
    writeFileSync(stateFile, JSON.stringify(states));
    const r = spawnSync('node', [SCRIPT], {
        encoding: 'utf8',
        env: {
            ...process.env,
            TRACKER_FILES_OVERRIDE: treeFile,
            TRACKER_STATE_OVERRIDE: stateFile,
        },
    });
    return { code: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

describe('the tracker-claim audit (#2926)', () => {
    it('is clean, exit 0, when every claim names a live issue', () => {
        const { code, out } = audit(padding(FLOOR), openStates(FLOOR));
        expect(out).toContain('verdict=clean');
        expect(out).toContain(`audited=${FLOOR}`);
        expect(out).toContain(`floor ${FLOOR}`);
        expect(code).toBe(0);
    });

    it('is STALE, exit 1, when a closed issue is named without saying so', () => {
        const { code, out } = audit(
            { ...padding(FLOOR), 'src/a.ts': '\n\n// a thing, tracked on #42.\n' },
            { ...openStates(FLOOR), '42': 'CLOSED' },
        );
        expect(out).toContain('verdict=stale');
        // Named, not counted: a reader has to be able to go and fix it.
        expect(out).toContain('src/a.ts:3');
        expect(out).toContain('#42');
        expect(code).toBe(1);
    });

    it('is clean again once that same claim admits the closure', () => {
        // The biconditional's other side, and the reason the rule is not
        // "never name a closed issue" — #2926 measured that as mostly false
        // alarm, because most are closed BECAUSE the work was done.
        const { code, out } = audit(
            { ...padding(FLOOR), 'src/a.ts': '// a thing, tracked on #42 (closed).\n' },
            { ...openStates(FLOOR), '42': 'CLOSED' },
        );
        expect(out).toContain('verdict=clean');
        expect(code).toBe(0);
    });

    it('wants the same admission for a MERGED pull request', () => {
        const { code, out } = audit(
            { ...padding(FLOOR), 'src/a.ts': '// tracked on #42.\n' },
            { ...openStates(FLOOR), '42': 'MERGED' },
        );
        expect(out).toContain('verdict=stale');
        expect(code).toBe(1);
    });

    it('is UNAUDITED, not clean, when a state could not be resolved', () => {
        // A lookup that did not answer produces zero stale sites, which is
        // byte-identical to a clean audit. That is the whole reason for a
        // third verdict.
        const { code, out } = audit(
            { ...padding(FLOOR), 'src/a.ts': '// tracked on #42.\n' },
            openStates(FLOOR), // #42 deliberately absent
        );
        expect(out).toContain('verdict=unaudited');
        expect(out).toContain('UNRESOLVED src/a.ts:1');
        expect(code).toBe(1);
    });

    it('is UNAUDITED when the population falls below the floor', () => {
        const { code, out } = audit(padding(FLOOR - 1), openStates(FLOOR - 1));
        expect(out).toContain('verdict=unaudited');
        expect(out).toContain(`audited=${FLOOR - 1}`);
        expect(code).toBe(1);
    });

    it('is UNAUDITED over an empty tree — silence is not a pass', () => {
        const { code, out } = audit({}, {});
        expect(out).toContain('verdict=unaudited');
        expect(out).toContain('audited=0');
        expect(code).toBe(1);
    });

    it('skips a file that quotes claims as test fixtures', () => {
        // `deferral-comments-name-an-issue` asserts on claim STRINGS, and the
        // numbers in them are its motivating cases. A detector that reported
        // them would report itself — which is the failure mode that gets a
        // guard deleted rather than fixed.
        const { code, out } = audit(
            {
                ...padding(FLOOR),
                'tests/guards/deferral-comments-name-an-issue.test.ts':
                    "expect(TRACKER_CLAIM.test('// Tracked in #2729.')).toBe(true);\n",
            },
            { ...openStates(FLOOR), '2729': 'CLOSED' },
        );
        expect(out).toContain('verdict=clean');
        expect(code).toBe(0);
    });

    it('reports that same claim in any OTHER file — the exemption is narrow', () => {
        const { code, out } = audit(
            { ...padding(FLOOR), 'src/elsewhere.ts': '// Tracked in #2729.\n' },
            { ...openStates(FLOOR), '2729': 'CLOSED' },
        );
        expect(out).toContain('verdict=stale');
        expect(out).toContain('src/elsewhere.ts');
        expect(code).toBe(1);
    });

    it('does not fire on the false positives a looser pattern produced', () => {
        // All three were measured against "the tracker phrase and a #number on
        // the same line", which is why the number must FOLLOW the phrase.
        const { code, out } = audit(
            {
                ...padding(FLOOR),
                'docs/a.md': 'accepted as the posture in #981 rather than tracked as a rota\n',
                'src/b.ts': '// #2948: an implement has no engine and, if tracked at all, is physical\n',
                'docs/c.md': '| 2026-09-10 | **#842** — rewrote SLO 7 and tracked the budget elsewhere |\n',
            },
            { ...openStates(FLOOR), '981': 'CLOSED', '2948': 'CLOSED', '842': 'CLOSED' },
        );
        expect(out).toContain('verdict=clean');
        expect(code).toBe(0);
    });
});
