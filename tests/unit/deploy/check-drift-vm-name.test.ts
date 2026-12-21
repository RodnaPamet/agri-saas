/**
 * `deploy/check-drift.sh` reaches THIS stack's VM as `$VM_NAME`, every time.
 *
 * On 2026-12-21 the P11.1 apply ran the check with `VM_NAME=<user>@agrent`
 * behind an IAP wrapper. Every comparison that used `$VM_NAME` worked, while
 * the backup-file and encryption-key rows, which spelled their host as a
 * literal `agrent`, connected as a different user and reported "could not
 * read" for files that were fine. A false alarm is not harmless in a weekly
 * check, because the next reader learns to ignore it.
 *
 * Executed, not grepped: a stub `gcloud` on PATH records the host of every
 * `compute ssh`, and the run must address the bare name only for the OTHER
 * product's VM, never for this one.
 */
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const SCRIPT = path.resolve(__dirname, '../../../deploy/check-drift.sh');

function runWith(vmName: string): string[] {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drift-host-'));
    const log = path.join(dir, 'hosts.log');
    // Answers any sha256sum with a fixed hash, so the run proceeds past the
    // compose comparison into the backup and key tables; everything else
    // returns nothing. Drift is EXPECTED: only the hosts are asserted.
    fs.writeFileSync(
        path.join(dir, 'gcloud'),
        [
            '#!/usr/bin/env bash',
            `if [ "$1 $2" = "compute ssh" ]; then printf '%s\\n' "$3" >> '${log}'; fi`,
            'case "$*" in *sha256sum*) echo "0000000000000000000000000000000000000000000000000000000000000000  x";; esac',
            'exit 0',
        ].join('\n'),
        { mode: 0o755 },
    );
    spawnSync('bash', [SCRIPT], {
        encoding: 'utf8',
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, VM_NAME: vmName },
        timeout: 60_000,
    });
    const hosts = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : [];
    fs.rmSync(dir, { recursive: true, force: true });
    return hosts;
}

describe('check-drift.sh addresses this stack only through $VM_NAME', () => {
    const hosts = runWith('ops@agrent');

    it('reached the backup and key tables (positive control)', () => {
        // The compose read, the repo inputs, the backup rows and the key rows
        // all ssh. Far fewer means the run exited early and proved nothing.
        expect(hosts.length).toBeGreaterThanOrEqual(10);
        expect(hosts).toContain('inflect-compliance');
    });

    it('never connects to a bare `agrent` when VM_NAME says otherwise', () => {
        expect(hosts.filter((h) => h === 'agrent')).toEqual([]);
        expect(hosts.filter((h) => h === 'ops@agrent').length).toBeGreaterThanOrEqual(8);
    });
});
