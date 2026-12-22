/**
 * The production containers that read other people's content hold no privilege
 * they do not use, and none of them can reach the VM's own identity once the
 * host rule is installed.
 *
 * Half of this is DECLARED (`deploy/docker-compose.vm.yml`), so it is parsed as
 * YAML. The host rule is EXECUTED against a stub `iptables` that keeps its rules
 * in a file: "applying twice leaves one rule" and "a failed check is reported"
 * are statements about behaviour.
 *
 * It cannot show that Chromium starts as this user; docs/runbooks/production-vm.md
 * §1d has the operator run one fetch after the first apply for that.
 */
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as yaml from 'js-yaml';

const ROOT = path.resolve(__dirname, '../..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

interface Service {
    user?: string;
    cap_drop?: string[];
    cap_add?: string[];
    privileged?: boolean;
    security_opt?: string[];
    networks?: string[];
    depends_on?: unknown;
    environment?: Record<string, string>;
}
const services = (yaml.load(read('deploy/docker-compose.vm.yml')) as { services: Record<string, Service> }).services;

describe('production containers run without spare privilege', () => {
    it.each(['app', 'worker', 'zarnoborsa'])('%s cannot gain privileges', (name) => {
        expect(services[name].security_opt).toEqual(['no-new-privileges:true']);
    });

    it('no service is privileged or adds a capability', () => {
        const names = Object.keys(services);
        // The population, so an unparsed file cannot pass.
        expect(names.length).toBeGreaterThanOrEqual(10);
        expect(names.filter((n) => services[n].privileged || services[n].cap_add)).toEqual([]);
    });

    it('the browser container is not root and holds no capability', () => {
        const z = services.zarnoborsa;
        // Numeric: a name would depend on which image happens to be built.
        expect(z.user).toMatch(/^[1-9]\d*:[1-9]\d*$/);
        expect(z.cap_drop).toEqual(['ALL']);
        // A uid with no passwd entry gets HOME=/, which Chromium cannot write.
        expect(z.environment?.HOME).toBe('/tmp');
    });

    it('the browser container shares a network with nothing', () => {
        const nets = services.zarnoborsa.networks ?? [];
        expect(nets.length).toBeGreaterThan(0);
        const sharing = Object.entries(services)
            .filter(([n, s]) => n !== 'zarnoborsa' && (s.networks ?? []).some((x) => nets.includes(x)))
            .map(([n]) => n);
        expect(sharing).toEqual([]);
        expect(services.zarnoborsa.depends_on).toBeUndefined();
        // Control: the comparison can see a shared network.
        expect(services.worker.networks).toEqual(services.app.networks);
    });

    it('the uid agrees in every place that has to give it the volume', () => {
        const { user } = services.zarnoborsa;
        const df = read('deploy/zarnoborsa/Dockerfile');
        expect(df).toContain(`chown ${user} /var/lib/agrent/zarnoborsa`);
        expect(df).toMatch(new RegExp(`^USER ${user}$`, 'm'));
        const apply = read('deploy/apply.sh');
        const chown = apply.indexOf(`-R ${user} /handoff`);
        expect(chown).toBeGreaterThan(-1);
        // Before the recreate, and never able to stop it.
        expect(chown).toBeLessThan(apply.indexOf(`-f '\${COMPOSE_BASENAME}' up -d"`));
        expect(apply.slice(chown).split('\n').slice(0, 2).join('\n')).toMatch(/\\\n\s*\|\| err /);
    });
});

describe('the metadata guard', () => {
    const SCRIPT = path.join(ROOT, 'deploy/metadata-guard/agrent-metadata-guard');
    let dir: string;
    const rules = () => {
        const f = path.join(dir, 'rules');
        return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean) : [];
    };

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'metadata-guard-'));
        // One rule per line; -C/-I/-D/-L behave as iptables does for one chain.
        fs.writeFileSync(
            path.join(dir, 'iptables'),
            `#!/usr/bin/env bash
f='${dir}/rules'; touch "$f"
[ "$1" = "-w" ] && shift 2
[ "$1" = "-n" ] && shift
op="$1"; chain="$2"; shift 2
[ -n "\${NO_CHAIN:-}" ] && exit 1
case "$op" in
  -L) exit 0 ;;
  -C) grep -qxF -- "$*" "$f" ;;
  -I) shift; { echo "$*"; cat "$f"; } > "$f.n"; mv "$f.n" "$f" ;;
  -D) grep -vxF -- "$*" "$f" > "$f.n"; mv "$f.n" "$f" ;;
esac
`,
            { mode: 0o755 },
        );
    });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    const run = (verb: string, env: Record<string, string> = {}) =>
        spawnSync('bash', [SCRIPT, verb], {
            encoding: 'utf8',
            env: { ...process.env, ...env, PATH: `${dir}:${process.env.PATH}` },
        }).status;

    it('puts one rule first, once, and takes it away again', () => {
        fs.writeFileSync(path.join(dir, 'rules'), '-j RETURN\n');
        expect(run('check')).toBe(1);
        expect(run('apply')).toBe(0);
        expect(run('apply')).toBe(0);
        expect(rules()).toHaveLength(2);
        expect(rules()[0]).toContain('-d 169.254.169.254/32');
        expect(run('check')).toBe(0);
        expect(run('remove')).toBe(0);
        expect(rules()).toEqual(['-j RETURN']);
    });

    it('leaves DNS on that address alone', () => {
        // The address is also the VM's resolver, for every container on the host.
        run('apply');
        expect(rules()[0]).toMatch(/-p tcp ! --dport 53 /);
    });

    it('fails when Docker has no chain for it, rather than reporting success', () => {
        expect(run('apply', { NO_CHAIN: '1' })).not.toBe(0);
        expect(rules()).toEqual([]);
    });

    it('is restored with Docker, and nothing depends on it', () => {
        const unit = read('deploy/metadata-guard/agrent-metadata-guard.service');
        expect(unit).toMatch(/^After=docker\.service$/m);
        expect(unit).toMatch(/^PartOf=docker\.service$/m);
        expect(unit).toMatch(/^RemainAfterExit=yes$/m);
        expect(unit).not.toMatch(/^(RequiredBy|Before)=/m);
    });
});

describe('check-drift.sh reads the metadata guard', () => {
    // The remote answer is stubbed; only the guard's own lines are asserted.
    const drift = (answer: string) => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-drift-'));
        fs.writeFileSync(path.join(dir, 'answer'), answer);
        fs.writeFileSync(
            path.join(dir, 'gcloud'),
            `#!/usr/bin/env bash
case "$*" in
  *agrent-metadata-guard*) cat '${dir}/answer' ;;
  *sha256sum*) echo "${'0'.repeat(64)}  x" ;;
esac
exit 0
`,
            { mode: 0o755 },
        );
        const r = spawnSync('bash', [path.join(ROOT, 'deploy/check-drift.sh')], {
            encoding: 'utf8',
            env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
            timeout: 60_000,
        });
        fs.rmSync(dir, { recursive: true, force: true });
        return `${r.stdout}${r.stderr}`.split('\n').filter((l) => /metadata.guard/.test(l)).join('\n');
    };
    const sha = (f: string) =>
        spawnSync('sha256sum', [path.join(ROOT, 'deploy/metadata-guard', f)], { encoding: 'utf8' }).stdout.slice(0, 64);
    const files = () => `sha=${sha('agrent-metadata-guard')}\nsha=${sha('agrent-metadata-guard.service')}\n`;

    it('not installed is a notice', () => {
        const out = drift('guard=absent\n');
        expect(out).toContain('NOTICE');
        expect(out).not.toContain('DRIFT');
    });

    it('installed, matching and in place is in sync', () => {
        expect(drift(`${files()}rule=present\n`)).toContain('its rule is in place');
    });

    it('a missing rule, a changed file and no answer are each reported', () => {
        expect(drift(`${files()}rule=missing\n`)).toContain('its rule is NOT in place');
        expect(drift(`sha=${'1'.repeat(64)}\nrule=present\n`)).toContain('DRIFT');
        expect(drift('')).toContain('could not read');
    });
});
