/**
 * After any restore into production, deletions made after the recovery point
 * are re-applied before the service reopens (owner ruling 2026-12-22, ADR 0002
 * OD64). That is a runbook step, so this guard holds the runbook: the step
 * exists, both restore procedures send the operator to it, and the bucket
 * soft-delete periods it depends on are recorded.
 *
 * It cannot prove anybody follows the step. It stops the step, or a path to
 * it, being edited away.
 */
import * as fs from 'fs';
import * as path from 'path';

const runbook = fs.readFileSync(path.resolve(__dirname, '../../docs/backup-restore.md'), 'utf8');
const ANCHOR = '#re-apply-deletions-made-after-the-recovery-point';

function section(heading: string): string {
    const start = runbook.indexOf(heading);
    expect(start).toBeGreaterThanOrEqual(0);
    // The next markdown heading — not a `# comment` inside a bash block.
    const rest = runbook.slice(start + heading.length);
    const next = rest.search(/\n#{2,3} /);
    return heading + (next === -1 ? rest : rest.slice(0, next));
}

describe('backup-restore.md: re-apply deletions after a restore', () => {
    it('the step exists and says where the list comes from', () => {
        const step = section('### Re-apply deletions made after the recovery point');
        expect(step).toMatch(/Required after ANY restore into production/);
        expect(step).toMatch(/the OLD cluster/);
        expect(step).toMatch(/"pseudonymisedAt" > :T/);
        expect(step).toMatch(/"deletionRequestedAt" > :T/);
        // The disk-loss exception is stated, not hidden.
        expect(step).toMatch(/When the old cluster is gone, so is the list/);
        expect(step).toContain('#3762');
    });

    it('both restore procedures link to it', () => {
        expect(section('### Recovering to a point in time')).toContain(ANCHOR);
        expect(section('## Recovering for real')).toContain(ANCHOR);
    });

    it('records both buckets’ soft-delete, which nothing in the repo enforces', () => {
        expect(runbook).toMatch(/\| Soft-delete \| soft-delete 7 days/);
        expect(runbook).toMatch(/agrent-wal-hazel.*soft-delete 30 days/);
    });
});
