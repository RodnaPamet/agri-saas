/**
 * A sweep may not consume another LIVE sweep's backup — #3375.
 *
 * `scripts/selector-teeth.mjs` used one fixed backup path per file, and
 * `restoreIfStray` restored from it and DELETED it at startup. The marker is
 * telemetry rather than a lock, so two sweeps could overlap, and when they did
 * run B consumed run A's backup, run A died `ENOENT` at its own restore, and
 * the source was left MUTATED with no backup beside it. Observed 2026-12-04.
 *
 * That final state is the one worth preventing, because every control built to
 * notice it keys on the backup — `[recovered]` needs one to restore from and
 * `selector-teeth-no-stray-mutations` filters for one. The tree held a
 * neutered guard and every check said it was clean.
 *
 * ## Why this is a child process
 *
 * The script is ESM and the jest runtime here is CommonJS on Node 22, so a
 * direct `import` fails with "Must use import to load ES Module". The marker
 * suite next door spawns the script for the same reason. Spawning also buys
 * the thing that matters: **a real live foreign pid**. The decision this is
 * about cannot be produced inside one process, which is exactly why the old
 * behaviour went unchallenged — there was no second sweep to test against.
 */
import { execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const ROOT = path.resolve(__dirname, '..', '..');
const SCRIPT = path.join(ROOT, 'scripts/selector-teeth.mjs');

interface Probe {
    found: { path: string; pid: number | null }[];
    adoptable: string[];
}

/** Ask the REAL script which of the backups beside `file` it would adopt. */
function probe(file: string): Probe {
    const src = `
        import { strayBackupsOf, adoptableBackups } from ${JSON.stringify(SCRIPT)};
        const found = strayBackupsOf(${JSON.stringify(file)});
        const adoptable = adoptableBackups(found, process.pid).map((e) => e.path);
        console.log(JSON.stringify({ found, adoptable }));
    `;
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', src], {
        encoding: 'utf8',
        cwd: ROOT,
    });
    return JSON.parse(out.trim().split('\n').pop() as string) as Probe;
}

/** A pid that is certainly dead: spawn something trivial and reap it. */
function deadPid(): number {
    const r = execFileSync(process.execPath, ['-e', 'console.log(process.pid)'], {
        encoding: 'utf8',
    });
    return Number(r.trim());
}

describe('the backup name carries the owning pid (#3375)', () => {
    it('the name a run WRITES carries its own pid', () => {
        // The discovery and adoption cases below are about backups this test
        // wrote by hand, so none of them touches the naming — measured: with
        // `BAK` reverted to the single fixed path, all three still passed.
        // This is the half that makes two runs independent in the first place.
        const src = `
            import { backupPathFor } from ${JSON.stringify(SCRIPT)};
            console.log(JSON.stringify({ own: backupPathFor('a.test.ts'), pid: process.pid }));
        `;
        const out = execFileSync(process.execPath, ['--input-type=module', '-e', src], {
            encoding: 'utf8',
            cwd: ROOT,
        });
        const { own, pid } = JSON.parse(out.trim().split('\n').pop() as string);
        expect(own).toBe(`a.test.ts.teeth-bak.${pid}`);
        // And it must be a shape `strayBackupsOf` recognises, or a run would
        // write a backup its own recovery path cannot find.
        expect(own).toMatch(/\.teeth-bak\.\d+$/);
    });


    let dir: string;
    let file: string;
    let live: ReturnType<typeof spawn> | null = null;

    beforeAll(() => {
        // `mkdtemp`, never a predictable name in a world-writable directory —
        // the symlink-race vector the script's own marker comment cites
        // (CodeQL js/insecure-temporary-file).
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teeth-bak-'));
        file = path.join(dir, 'subject.test.ts');
        fs.writeFileSync(file, 'export const original = true;\n');
    });

    afterAll(() => {
        if (live && live.pid) {
            try {
                process.kill(live.pid);
            } catch {
                /* already gone */
            }
        }
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('adopts a DEAD owner’s backup and a legacy pid-less one', () => {
        const dead = deadPid();
        const deadBak = `${file}.teeth-bak.${dead}`;
        const legacyBak = `${file}.teeth-bak`;
        fs.writeFileSync(deadBak, 'dead-owner\n');
        fs.writeFileSync(legacyBak, 'legacy\n');

        const { found, adoptable } = probe(file);
        // The discovery half: a floor, because an empty selection would make
        // every assertion below pass over nothing.
        expect(found.length).toBeGreaterThanOrEqual(2);
        expect(adoptable.sort()).toEqual([deadBak, legacyBak].sort());

        fs.unlinkSync(deadBak);
        fs.unlinkSync(legacyBak);
    });

    it('LEAVES a live foreign owner’s backup alone — the #3375 state', async () => {
        // A real process, held open for the duration. This is the case one
        // process cannot fabricate, and the one whose absence let run B eat
        // run A's only copy.
        live = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)'], {
            stdio: 'ignore',
        });
        expect(live.pid).toBeGreaterThan(0);
        const liveBak = `${file}.teeth-bak.${live.pid}`;
        fs.writeFileSync(liveBak, 'live-owner\n');

        const { found, adoptable } = probe(file);
        expect(found.map((e) => e.path)).toContain(liveBak);
        expect(adoptable).toEqual([]);

        // And the control in the other direction: the same backup becomes
        // adoptable once its owner is gone, so the refusal is about LIVENESS
        // and not about the name.
        //
        // AWAIT THE EXIT, do not just `kill`. A killed child that nobody has
        // reaped is a ZOMBIE, and a zombie pid still answers `kill(pid, 0)` —
        // measured here, where a ten-second poll never saw the backup become
        // adoptable. Waiting for `'exit'` is what reaps it. (A real sweep is
        // reaped by the shell that started it, so this is a property of the
        // test harness rather than a gap in the script.)
        const exited = new Promise<void>((done) => live!.once('exit', () => done()));
        process.kill(live.pid!);
        await exited;
        live = null;
        expect(probe(file).adoptable).toEqual([liveBak]);

        fs.unlinkSync(liveBak);
    }, 30_000);

    it('ignores a non-numeric tail, so an unrelated file is never restored over the source', () => {
        const decoy = `${file}.teeth-bak.notapid`;
        fs.writeFileSync(decoy, 'not a backup\n');
        const { found } = probe(file);
        expect(found.map((e) => e.path)).not.toContain(decoy);
        fs.unlinkSync(decoy);
    });
});
