/**
 * The EU restore drill's GitHub half, EXECUTED (owner ruling 2026-12-22).
 *
 * `.github/workflows/restore-test.yml` no longer restores anything on the
 * runner: it submits `infra/restore-drill/cloudbuild.yaml` as a regional Cloud
 * Build and waits. That makes three small scripts the whole of what decides
 * whether a month's drill reads green, and every one of their failure modes
 * points TOWARD green — an empty status read as "still running" forever, a
 * SUCCESS with no result object, a result object from some other build. So
 * they are run here against a stub `gcloud`, not grepped.
 */
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const ROOT = path.resolve(__dirname, '..', '..');
const DRILL = path.join(ROOT, 'infra', 'restore-drill');
const BUILD_ID = '0f8c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b';

const jsYaml = require('js-yaml') as { load: (s: string) => unknown };
type BuildStep = { id?: string; name?: string; entrypoint?: string; args?: string[]; env?: string[] };
const BUILD_STEPS = (jsYaml.load(fs.readFileSync(path.join(DRILL, 'cloudbuild.yaml'), 'utf8')) as {
    steps: BuildStep[];
}).steps;
const resultStep = () => BUILD_STEPS.find((s) => s.id === 'result')!;

/** What Cloud Build does to an arg or env value before the step sees it. */
const SUBSTITUTIONS: Record<string, string> = {
    BUILD_ID,
    _RESULT_URI: 'gs://staging-eu/results/',
    _BACKUP_BUCKET: 'dumps',
    _BACKUP_PREFIX: 'agrent/',
    _WAL_BUCKET: 'wal',
};
function cloudBuildSubstitute(v: string): string {
    return v.replace(/\$\{?([A-Z_][A-Z0-9_]*)\}?/g, (m, k: string) => {
        if (!(k in SUBSTITUTIONS)) throw new Error(`cloudbuild.yaml uses an unknown substitution ${m}`);
        return SUBSTITUTIONS[k]!;
    });
}

/**
 * An environment holding exactly these keys. The cast only satisfies the
 * project's ProcessEnv augmentation (it declares NODE_ENV required); adding a
 * NODE_ENV would put something in the step's environment that Cloud Build
 * does not.
 */
const exactEnv = (e: Record<string, string>): NodeJS.ProcessEnv => e as NodeJS.ProcessEnv;

const which = (tool: string): string => {
    const r = spawnSync('bash', ['-c', `command -v ${tool}`], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`test host lacks ${tool}`);
    return r.stdout.trim();
};
const BASH = which('bash');

/**
 * A PATH of the runner image's tools as this test needs them: coreutils, the
 * stub gcloud and docker, and `python3` ONLY when asked — the image has it
 * solely through runner.Dockerfile's link.
 */
function imagePath(dir: string, python3: boolean): string {
    const bin = path.join(dir, 'image-bin');
    fs.mkdirSync(bin, { recursive: true });
    for (const t of ['bash', 'env', 'tr', 'cat', 'cp', 'head', 'wc', 'sed', 'date', 'mkdir', 'rm', 'touch', 'grep']) {
        const dest = path.join(bin, t);
        if (!fs.existsSync(dest)) fs.symlinkSync(which(t), dest);
    }
    for (const t of ['gcloud', 'docker']) {
        const dest = path.join(bin, t);
        if (!fs.existsSync(dest)) fs.symlinkSync(path.join(dir, t === 'gcloud' ? 'gcloud' : 'docker'), dest);
    }
    const py = path.join(bin, 'python3');
    if (python3 && !fs.existsSync(py)) fs.symlinkSync(which('python3'), py);
    return bin;
}

/** A stub gcloud: statuses popped from a file, a result object from a file. */
const STUB = `#!/usr/bin/env bash
set -euo pipefail
d="$STUB_DIR"
case "$1 $2" in
  "builds submit") echo "$*" > "$d/submit.args"; echo "$STUB_BUILD_ID" ;;
  "builds describe")
    line="$(head -1 "$d/statuses" 2>/dev/null || true)"
    if [ "$(wc -l < "$d/statuses")" -gt 1 ]; then sed -i.bak 1d "$d/statuses"; fi
    if [ "$line" = "ERR" ]; then exit 1; fi
    echo "$line" ;;
  "builds cancel") touch "$d/cancelled" ;;
  "storage cat") if [ -f "$d/result.json" ]; then cat "$d/result.json"; else exit 1; fi ;;
  "storage cp") cp "$4" "$d/uploaded.json"; echo "$5" > "$d/uploaded.dest" ;;
  *) echo "unexpected gcloud $*" >&2; exit 9 ;;
esac
`;

interface Run {
    code: number;
    out: Record<string, string>;
    dir: string;
    stdout: string;
}

function stubDir(statuses: string[], result?: object): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drill-stub-'));
    // The directory is baked in, so the stub needs nothing from the environment.
    fs.writeFileSync(path.join(dir, 'gcloud'), STUB.replace('d="$STUB_DIR"', `d=${JSON.stringify(dir)}`), { mode: 0o755 });
    fs.writeFileSync(path.join(dir, 'docker'), '#!/usr/bin/env bash\necho "client 29.9.3 / daemon 29.9.3"\n', { mode: 0o755 });
    fs.writeFileSync(path.join(dir, 'statuses'), statuses.join('\n') + '\n');
    if (result) fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify(result));
    return dir;
}

function run(script: string, dir: string, env: Record<string, string> = {}): Run {
    const outFile = path.join(dir, 'github_output');
    fs.writeFileSync(outFile, '');
    const r = spawnSync('bash', [path.join(DRILL, script), ...(env.ARGS ? env.ARGS.split(' ') : [])], {
        cwd: ROOT,
        encoding: 'utf8',
        env: exactEnv({
            PATH: process.env.PATH ?? '',
            GCLOUD: path.join(dir, 'gcloud'),
            STUB_DIR: dir,
            STUB_BUILD_ID: BUILD_ID,
            GITHUB_OUTPUT: outFile,
            PROJECT_ID: 'proj',
            DRILL_REGION: 'europe-west1',
            DRILL_SA: 'agrent-restore-drill@proj.iam.gserviceaccount.com',
            STAGING_BUCKET: 'staging-eu',
            BACKUP_BUCKET: 'dumps',
            BACKUP_PREFIX: 'agrent/',
            WAL_BUCKET: 'wal',
            POLL_INTERVAL_S: '0',
            DESCRIBE_RETRIES: '3',
            ...env,
        }),
    });
    const out: Record<string, string> = {};
    for (const line of fs.readFileSync(outFile, 'utf8').split('\n')) {
        const i = line.indexOf('=');
        if (i > 0) out[line.slice(0, i)] = line.slice(i + 1); // last write wins
    }
    return { code: r.status ?? -1, out, dir, stdout: `${r.stdout}${r.stderr}` };
}

const passed = (buildId = BUILD_ID) => ({
    build_id: buildId,
    legs: { dump: { passed: true, exit: '0' }, pitr: { passed: true, exit: '0' } },
});

describe('submit-and-wait.sh: green only when the build proves it ran', () => {
    it('SUCCESS with this build\'s result and both legs passed is green (the control)', () => {
        const r = run('submit-and-wait.sh', stubDir(['QUEUED', 'WORKING', 'SUCCESS'], passed()));
        expect(r.code).toBe(0);
        expect(r.out).toMatchObject({ build_id: BUILD_ID, status: 'SUCCESS', dump: 'passed', pitr: 'passed' });
    });

    it('submits regionally, as the drill SA, staging the source in the EU bucket', () => {
        const r = run('submit-and-wait.sh', stubDir(['SUCCESS'], passed()));
        const args = fs.readFileSync(path.join(r.dir, 'submit.args'), 'utf8');
        expect(args).toContain('--region=europe-west1');
        expect(args).toContain('--service-account=projects/proj/serviceAccounts/agrent-restore-drill@proj.iam.gserviceaccount.com');
        expect(args).toContain('--gcs-source-staging-dir=gs://staging-eu/source');
        expect(args).toContain('_RESULT_URI=gs://staging-eu/results/');
        expect(args).toContain('--async');
        expect(args).not.toContain('--worker-pool');
    });

    it('a named private pool is used when the default pool has no quota', () => {
        const r = run('submit-and-wait.sh', stubDir(['SUCCESS'], passed()), { WORKER_POOL: 'agrent-drill' });
        expect(r.code).toBe(0);
        expect(fs.readFileSync(path.join(r.dir, 'submit.args'), 'utf8'))
            .toContain('--worker-pool=projects/proj/locations/europe-west1/workerPools/agrent-drill');
    });

    it.each(['FAILURE', 'TIMEOUT', 'CANCELLED', 'INTERNAL_ERROR', 'EXPIRED', 'SOMETHING_NEW'])(
        'a build that ended %s fails, even with a passing result object',
        (status) => {
            const r = run('submit-and-wait.sh', stubDir([status], passed()));
            expect(r.code).not.toBe(0);
            expect(r.out.status).toBe(status);
        },
    );

    it('a status read that keeps FAILING ends after the retries, as "could not look"', () => {
        const r = run('submit-and-wait.sh', stubDir(['ERR']));
        expect(r.code).not.toBe(0);
        expect(r.out.status).toBe('unknown');
        expect(r.stdout).toMatch(/could not look/);
    });

    it('an EMPTY status with exit 0 counts toward the same retries — not polled until the deadline', () => {
        // Three empty answers take no time; reaching the 3 s deadline instead
        // would be the bug.
        const r = run('submit-and-wait.sh', stubDir(['']), { POLL_DEADLINE_S: '3' });
        expect(r.code).not.toBe(0);
        expect(r.out.status).toBe('unknown');
        expect(r.stdout).toMatch(/could not read the build's status 3 times/);
        expect(r.stdout).not.toMatch(/had not finished/);
    });

    it('an empty answer between real ones is retried, not fatal (the control)', () => {
        const r = run('submit-and-wait.sh', stubDir(['WORKING', '', 'SUCCESS'], passed()));
        expect(r.code).toBe(0);
    });

    it('a transient status read failure is retried, not fatal', () => {
        const r = run('submit-and-wait.sh', stubDir(['WORKING', 'ERR', 'SUCCESS'], passed()));
        expect(r.code).toBe(0);
    });

    it('SUCCESS with NO result object fails: the drill did not prove it ran', () => {
        const r = run('submit-and-wait.sh', stubDir(['SUCCESS']));
        expect(r.code).not.toBe(0);
        expect(r.out).toMatchObject({ dump: 'unknown', pitr: 'unknown' });
        expect(r.stdout).toMatch(/result object is missing/);
    });

    it('a result object from ANOTHER build fails', () => {
        const r = run('submit-and-wait.sh', stubDir(['SUCCESS'], passed('ffffffff-0000-4000-8000-000000000000')));
        expect(r.code).not.toBe(0);
        expect(r.stdout).toMatch(/other-build/);
    });

    it.each(['dump', 'pitr'])(
        'SUCCESS whose result records the %s leg failed is still red (a second line, not trust)',
        (failedLeg) => {
            const doc = passed();
            (doc.legs as Record<string, { passed: boolean; exit: string }>)[failedLeg] = { passed: false, exit: '1' };
            const r = run('submit-and-wait.sh', stubDir(['SUCCESS'], doc));
            expect(r.code).not.toBe(0);
            expect(r.out[failedLeg]).toBe('failed');
        },
    );

    it('a failed build still reports WHICH leg failed', () => {
        const r = run('submit-and-wait.sh', stubDir(['FAILURE'], {
            build_id: BUILD_ID,
            legs: { dump: { passed: false, exit: '1' }, pitr: { passed: true, exit: '0' } },
        }));
        expect(r.code).not.toBe(0);
        expect(r.out).toMatchObject({ dump: 'failed', pitr: 'passed' });
    });
});

describe('write-result.sh: the build\'s verdict and the object the workflow checks', () => {
    function inWorkspace(codes: { dump?: string; pitr?: string }, facts: string): { dir: string; ws: string } {
        const dir = stubDir([]);
        const ws = path.join(dir, 'workspace');
        fs.mkdirSync(ws);
        if (codes.dump !== undefined) fs.writeFileSync(path.join(ws, 'drill-dump.exit'), `${codes.dump}\n`);
        if (codes.pitr !== undefined) fs.writeFileSync(path.join(ws, 'drill-pitr.exit'), `${codes.pitr}\n`);
        fs.writeFileSync(path.join(ws, 'drill-result.env'), facts);
        return { dir, ws };
    }

    // The step is run the way Cloud Build runs it: its args and env come from
    // cloudbuild.yaml with Cloud Build's substitutions applied, and NOTHING
    // else is in the environment — no BUILD_ID unless the step declares it
    // (automapSubstitutions is opt-in), and a PATH holding only the tools the
    // runner image has, with `python3` present only because runner.Dockerfile
    // links it. /workspace is rewritten to a temp directory, nothing else.
    function runWriter(dir: string, ws: string, opts: { python3?: boolean } = {}): Run {
        const step = resultStep();
        const sub = (v: string) => cloudBuildSubstitute(v).split('/workspace').join(ws);
        const env: Record<string, string> = { PATH: imagePath(dir, opts.python3 ?? true), HOME: dir };
        for (const kv of step.env ?? []) {
            const i = kv.indexOf('=');
            env[kv.slice(0, i)] = sub(kv.slice(i + 1));
        }
        const [script, ...args] = (step.args ?? []).map(sub);
        const src = fs.readFileSync(path.join(ROOT, script!), 'utf8').split('/workspace').join(ws);
        const copy = path.join(dir, 'write-result.sh');
        fs.writeFileSync(copy, src, { mode: 0o755 });
        const r = spawnSync(BASH, [copy, ...args], { encoding: 'utf8', env: exactEnv(env) });
        return { code: r.status ?? -1, out: {}, dir, stdout: `${r.stdout}${r.stderr}` };
    }

    it('BUILD_ID reaches the step only because the step DECLARES it', () => {
        expect(resultStep().env).toContain('BUILD_ID=$BUILD_ID');
    });

    it('without python3 on PATH the result step fails — which is why the runner image links it', () => {
        const { dir, ws } = inWorkspace({ dump: '0', pitr: '0' }, '');
        const r = runWriter(dir, ws, { python3: false });
        expect(r.code).not.toBe(0);
        expect(r.stdout).toMatch(/no python3 on PATH/);
        expect(fs.readFileSync(path.join(DRILL, 'runner.Dockerfile'), 'utf8'))
            .toMatch(/^RUN ln -s \/usr\/lib\/google-cloud-sdk\/platform\/bundledpythonunix\/bin\/python3 \/usr\/local\/bin\/python3$/m);
    });

    it('both legs 0: passes, and the object names this build and carries facts by leg', () => {
        const { dir, ws } = inWorkspace({ dump: '0', pitr: '0' },
            'dump_object=agrent-20261221T011500Z.dump\npitr_last_transaction=2026-12-21 23:59:01+00\npitr_social_tables=DirectMessage=3 ChannelPost=12\n');
        const r = runWriter(dir, ws);
        expect(r.code).toBe(0);
        const doc = JSON.parse(fs.readFileSync(path.join(dir, 'uploaded.json'), 'utf8'));
        expect(doc.build_id).toBe(BUILD_ID);
        expect(doc.legs.dump).toMatchObject({ passed: true, facts: { object: 'agrent-20261221T011500Z.dump' } });
        expect(doc.legs.pitr.facts.social_tables).toBe('DirectMessage=3 ChannelPost=12');
        expect(doc.finished_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    });

    it('a failed leg fails the build, after the object is written', () => {
        const { dir, ws } = inWorkspace({ dump: '0', pitr: '1' }, '');
        const r = runWriter(dir, ws);
        expect(r.code).not.toBe(0);
        const doc = JSON.parse(fs.readFileSync(path.join(dir, 'uploaded.json'), 'utf8'));
        expect(doc.legs.pitr).toMatchObject({ passed: false, exit: '1' });
    });

    it('a leg that wrote NO exit code is a failure, never a pass', () => {
        const { dir, ws } = inWorkspace({ dump: '0' }, '');
        const r = runWriter(dir, ws);
        expect(r.code).not.toBe(0);
        const doc = JSON.parse(fs.readFileSync(path.join(dir, 'uploaded.json'), 'utf8'));
        expect(doc.legs.pitr).toMatchObject({ passed: false, exit: 'missing' });
    });
});

describe('cancel-if-running.sh: nothing outlives a cancelled run', () => {
    it('cancels a build that is still running', () => {
        const r = run('cancel-if-running.sh', stubDir(['WORKING']), { BUILD_ID });
        expect(r.code).toBe(0);
        expect(fs.existsSync(path.join(r.dir, 'cancelled'))).toBe(true);
    });

    it('leaves a finished build alone (the control)', () => {
        const r = run('cancel-if-running.sh', stubDir(['FAILURE']), { BUILD_ID });
        expect(r.code).toBe(0);
        expect(fs.existsSync(path.join(r.dir, 'cancelled'))).toBe(false);
    });

    it('does nothing when no build was submitted', () => {
        const r = run('cancel-if-running.sh', stubDir([]), { BUILD_ID: '' });
        expect(r.code).toBe(0);
        expect(r.stdout).toMatch(/nothing to cancel/);
    });
});

describe('the chain is wired: workflow → submit-and-wait → cloudbuild.yaml → both legs', () => {
        const yaml = require('js-yaml') as { load: (s: string) => unknown };
    type Step = { id?: string; name?: string; run?: string; args?: string[]; if?: string; env?: string[] };
    const wf = yaml.load(fs.readFileSync(path.join(ROOT, '.github/workflows/restore-test.yml'), 'utf8')) as {
        jobs: Record<string, { steps: Step[] }>;
    };
    const steps = wf.jobs['restore-test']!.steps;
    const build = yaml.load(fs.readFileSync(path.join(DRILL, 'cloudbuild.yaml'), 'utf8')) as {
        options: Record<string, unknown>;
        timeout: string;
        steps: Step[];
    };

    it('the runner restores NOTHING itself: no run block calls a restore script or copies an object', () => {
        const runs = steps.map((s) => s.run ?? '').join('\n');
        expect(runs).not.toMatch(/infra\/scripts\/restore-test-(dump|pitr)\.sh/);
        expect(runs).not.toMatch(/gcloud storage (cp|cat)/);
        expect(steps.find((s) => s.id === 'drill')?.run).toBe('./infra/restore-drill/submit-and-wait.sh');
    });

    it('a cancelled or failed run cancels its build', () => {
        const cancel = steps.find((s) => /cancel-if-running\.sh/.test(s.run ?? ''));
        expect(cancel?.if).toMatch(/cancelled\(\)/);
        expect(cancel?.if).toMatch(/failure\(\)/);
    });

    it('the build logs to Cloud Logging only, carries its own timeout, and pins every image by digest', () => {
        expect(build.options.logging).toBe('CLOUD_LOGGING_ONLY');
        expect(build.timeout).toBe('5400s');
        for (const s of build.steps) {
            if (s.name === 'restore-drill-runner') continue; // built by the first step
            expect(s.name).toMatch(/@sha256:[0-9a-f]{64}$/);
        }
        const dockerfile = fs.readFileSync(path.join(DRILL, 'runner.Dockerfile'), 'utf8');
        const froms = dockerfile.match(/^FROM .+$/gm) ?? [];
        expect(froms.length).toBe(2);
        for (const f of froms) expect(f).toMatch(/@sha256:[0-9a-f]{64}( AS \S+)?$/);
        expect(dockerfile).not.toMatch(/apt-get|apk add|pip install|curl /);
        // One docker:cli pin, used three times; moved by hand, so moved together.
        const pins = new Set(
            [...(fs.readFileSync(path.join(DRILL, 'cloudbuild.yaml'), 'utf8') + dockerfile)
                .matchAll(/docker:[0-9.]+-cli@sha256:[0-9a-f]{64}/g)].map((m) => m[0]),
        );
        expect(pins.size).toBe(1);
    });

    it('runner-ready fails by name without python3, and passes with the image\'s link', () => {
        const step = BUILD_STEPS.find((s) => s.id === 'runner-ready')!;
        expect(step.entrypoint).toBe('bash');
        const args = (step.args ?? []).map(cloudBuildSubstitute);
        for (const python3 of [false, true]) {
            const dir = stubDir([]);
            const r = spawnSync(BASH, args, { encoding: 'utf8', env: exactEnv({ PATH: imagePath(dir, python3) }) });
            expect(r.status === 0).toBe(python3);
        }
    });

    it('runs dump, then PITR, then the result step that decides the build', () => {
        const ids = build.steps.map((s) => s.id);
        expect(ids.indexOf('runner-ready')).toBeGreaterThan(-1);
        expect(ids.indexOf('runner-ready')).toBeLessThan(ids.indexOf('dump'));
        expect(ids.indexOf('dump')).toBeLessThan(ids.indexOf('pitr'));
        expect(ids[ids.length - 1]).toBe('result');
        expect(build.steps.find((s) => s.id === 'dump')?.args).toEqual(['infra/restore-drill/run-leg.sh', 'dump']);
        expect(build.steps.find((s) => s.id === 'pitr')?.args).toEqual(['infra/restore-drill/run-leg.sh', 'pitr']);
        const leg = fs.readFileSync(path.join(DRILL, 'run-leg.sh'), 'utf8');
        expect(leg).toMatch(/script=\.\/infra\/scripts\/restore-test-dump\.sh/);
        expect(leg).toMatch(/script=\.\/infra\/scripts\/restore-test-pitr\.sh/);
    });
});

describe('restore-log-redact.sh: a failure never prints a row', () => {
    const redact = (input: string) =>
        spawnSync(BASH, ['-c', `. ${JSON.stringify(path.join(ROOT, 'infra/scripts/restore-log-redact.sh'))}; redact_errors 20`], {
            input,
            encoding: 'utf8',
        }).stdout;

    it('keeps the ERROR line, drops DETAIL and CONTEXT, and masks every quoted or parenthesised value', () => {
        const out = redact([
            'pg_restore: error: could not execute query: ERROR:  duplicate key value violates unique constraint "User_email_key"',
            'DETAIL:  Key (email)=(ivan@example.test) already exists.',
            'CONTEXT:  COPY User, line 3: "cuid1\tivan@example.test\tИван"',
            "ERROR:  invalid input syntax for type uuid: 'not-a-uuid-secret'",
            '2026-12-22 04:01:02 UTC [1] FATAL:  role "app_user" does not exist',
            'LOG:  database system is ready to accept connections',
            // A context line can carry "error" and an UNQUOTED value: only the
            // line filter stops it, not the masking.
            'CONTEXT:  ERROR:  while loading row 42 for Петров',
        ].join('\n'));
        expect(out).toMatch(/duplicate key value violates unique constraint "…"/);
        expect(out).toMatch(/FATAL:  role "…" does not exist/);
        expect(out).toMatch(/uuid: '…'/);
        for (const leak of ['ivan@example.test', 'Иван', 'Петров', 'not-a-uuid-secret', 'User_email_key', 'DETAIL', 'CONTEXT', 'LOG:']) {
            expect(out).not.toContain(leak);
        }
    });

    it('both drills route stderr through it and never print a raw log', () => {
        for (const f of ['restore-test-dump.sh', 'restore-test-pitr.sh']) {
            const src = fs.readFileSync(path.join(ROOT, 'infra/scripts', f), 'utf8');
            expect(src).toMatch(/\. "\$\(dirname "\$0"\)\/restore-log-redact\.sh"/);
            // Every `docker logs --tail` is filtered; no raw tail of a log file.
            for (const line of src.split('\n').filter((l) => /docker logs --tail/.test(l))) {
                expect(line).toMatch(/\| redact_errors/);
            }
            expect(src).not.toMatch(/^\s*tail -\d+ "\$WORK/m);
            expect(src).not.toMatch(/\$\(tr '\\n' ' ' < "\$WORK\/[a-z.]+\.err"/);
        }
        const dump = fs.readFileSync(path.join(ROOT, 'infra/scripts/restore-test-dump.sh'), 'utf8');
        expect(dump).toMatch(/pg_restore[^\n]*\\\n[^\n]*2> "\$WORK\/pg_restore\.err"/);
    });
});
