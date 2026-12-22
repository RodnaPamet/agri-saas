/**
 * A failing restore drill says what broke, never what the row held.
 *
 * The drills restore production data in a workflow with a public log, and
 * Postgres quotes the row it failed on. The filter is EXECUTED on real message
 * shapes; the drills are then checked to send every failure through it.
 */
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

const DIR = path.resolve(__dirname, '../../infra/scripts');
const SECRET = 'NOT-FOR-THE-LOG';

function filter(input: string): string {
    const r = spawnSync('bash', ['-c', `set -euo pipefail; . ./restore-log-safe.sh; safe_restore_log`], {
        cwd: DIR,
        input,
        encoding: 'utf8',
    });
    expect(r.status).toBe(0);
    return r.stdout;
}

describe('safe_restore_log', () => {
    it.each([
        ['a COPY failure', `pg_restore: error: COPY failed for table "ChannelPost": ERROR:  invalid input syntax for type integer: "${SECRET}"\nCONTEXT:  COPY ChannelPost, line 4, column n: "${SECRET}"\n`],
        ['a duplicate key', `pg_restore: error: could not execute query: ERROR:  could not create unique index "User_email_key"\nDETAIL:  Key (email)=(${SECRET}) is duplicated.\nCommand was: CREATE UNIQUE INDEX x;\n`],
        ['a value spanning lines', `ERROR:  invalid input syntax for type json: "a "b" ${SECRET}\n${SECRET}"\n`],
        ['an enum value', `ERROR:  invalid input value for enum "Role": "${SECRET}"\n`],
        ['a value out of range', `ERROR:  value "${SECRET}" is out of range for type integer\n`],
        ['a postmaster log', `2026-12-21 10:00:00.000 UTC [31] ERROR:  duplicate key value violates unique constraint "User_pkey"\n2026-12-21 10:00:00.000 UTC [31] DETAIL:  Key (id)=(${SECRET}) already exists.\n2026-12-21 10:00:00.000 UTC [31] STATEMENT:  INSERT INTO x VALUES ('${SECRET}')\n`],
    ])('withholds the value from %s, and still names the failure', (_label, log) => {
        const out = filter(log);
        expect(out).not.toContain(SECRET);
        expect(out).toMatch(/ERROR/);
    });

    it('CONTROL: keeps the names a diagnosis needs', () => {
        const kept = [
            'pg_restore: error: could not execute query: ERROR:  role "app_user" does not exist',
            'ERROR:  could not open extension control file "/usr/share/x.control": No such file or directory',
            '2026-12-21 10:00:00.000 UTC [31] LOG:  restored log file "00000001000000000000000A" from archive',
            '2026-12-21 10:00:00.000 P00  ERROR: [082]: WAL segment was not archived',
        ];
        expect(filter(`${kept.join('\n')}\n`).trimEnd().split('\n')).toEqual(kept);
    });

    it('nothing printable is not a failure of its own', () => {
        expect(filter('DETAIL:  Key (a)=(b)\n')).toBe('');
    });
});

describe('the drills use it', () => {
    const code = (f: string) =>
        fs.readFileSync(path.join(DIR, f), 'utf8').split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');

    it('pg_restore writes its errors to a file, and only the filter reads it', () => {
        const src = code('restore-test-dump.sh');
        expect(src).toMatch(/pg_restore [^\n]*\\\n[^\n]*2>"\$WORK\/restore\.err"/);
        expect(src.match(/restore\.err/g)).toHaveLength(2);
        expect(src).toContain('safe_restore_log < "$WORK/restore.err"');
    });

    it('a recovered cluster never logs straight to the job', () => {
        const printed = code('restore-test-pitr.sh')
            .split('\n')
            .filter((l) => /docker logs/.test(l) && !/> "\$WORK\//.test(l));
        expect(printed.length).toBeGreaterThanOrEqual(2);
        for (const line of printed) expect(line).toContain('| safe_restore_log');
    });

    it('a failed pg_restore still fails the drill', () => {
        // The old line relied on `set -e`; inside an `if !` that no longer
        // applies, so the exit has to be explicit.
        const r = spawnSync('bash', ['-c', `set -euo pipefail; die() { echo "$1"; exit 1; }
            WORK="$(mktemp -d)"; CONTAINER=x; : > "$WORK/db.dump"
            docker() { echo 'pg_restore: error: ERROR:  role "r" does not exist' >&2; return 1; }
            . ./restore-log-safe.sh
            ${code('restore-test-dump.sh').match(/if ! docker exec -i "\$CONTAINER" pg_restore[\s\S]*?\nfi/)![0]}
            echo REACHED`], { cwd: DIR, encoding: 'utf8' });
        expect(r.status).toBe(1);
        expect(r.stdout).toContain('role "r" does not exist');
        expect(r.stdout).not.toContain('REACHED');
    });
});
