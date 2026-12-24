/**
 * `src/generated/assistant-actions.json` matches the action list.
 *
 * The phone copies that file, so a stale one is an app that does not know
 * about an action the server already has. Asked by running the generator's own
 * `--check`, never a copy of it, so the two cannot drift apart.
 *
 * Whether the LIST is complete is `assistant-actions-complete.test.ts`.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { ROOT } from '../../scripts/lib/page-routes';
import { ASSISTANT_ACTIONS } from '../../src/lib/assistant/actions';

const GENERATOR = 'scripts/generate-assistant-actions.ts';
const TARGET = 'src/generated/assistant-actions.json';

const COMMITTED = JSON.parse(readFileSync(path.join(ROOT, TARGET), 'utf8')) as {
    _README: string[];
    actions: { key: string }[];
};

function run(args: string[], target?: string): { status: number; out: string } {
    try {
        const out = execFileSync('npx', ['tsx', GENERATOR, ...args], {
            cwd: ROOT,
            encoding: 'utf8',
            // stderr PIPED, never relayed: the child writes `::error::`, which
            // would annotate a passing test as a failure. See
            // tests/guards/exec-stderr-is-not-relayed.test.ts (#3532).
            stdio: ['ignore', 'pipe', 'pipe'],
            env: target ? { ...process.env, ASSISTANT_ACTIONS_TARGET: target } : process.env,
        });
        return { status: 0, out };
    } catch (e) {
        const err = e as { status?: number; stderr?: string };
        return { status: err.status ?? 1, out: err.stderr ?? '' };
    }
}

describe('the generated action list', () => {
    it('is in sync with src/lib/assistant/actions', () => {
        const { status, out } = run(['--check']);
        console.log(out.trim());
        expect({ status, inSync: out.includes('in sync') }).toEqual({ status: 0, inSync: true });
    });

    it('carries every action, in an order two machines agree on', () => {
        const keys = COMMITTED.actions.map((a) => a.key);
        expect(keys).toHaveLength(ASSISTANT_ACTIONS.length);
        expect(keys.length).toBeGreaterThanOrEqual(300);
        expect(keys).toEqual([...keys].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
    });

    it('is reported when it is stale and when it is missing', () => {
        const dir = mkdtempSync(path.join(tmpdir(), 'assistant-actions-'));
        try {
            const target = path.join(dir, 'actions.json');
            expect(run(['--check'], target)).toMatchObject({ status: 1, out: expect.stringContaining('MISSING') });
            writeFileSync(target, '{}\n');
            expect(run(['--check'], target)).toMatchObject({ status: 1, out: expect.stringContaining('STALE') });
            expect(run([], target).status).toBe(0);
            expect(readFileSync(target, 'utf8')).toBe(readFileSync(path.join(ROOT, TARGET), 'utf8'));
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
