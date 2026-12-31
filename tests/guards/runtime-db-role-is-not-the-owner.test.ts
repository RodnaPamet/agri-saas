/**
 * #4099 — the serving processes log in to Postgres as `agrent_app`, never as
 * the owner that runs migrations.
 *
 * docs/runbooks/db-runtime-role.md is the reasoning and the rehearsal. This
 * guard holds the deployment half, read from `deploy/docker-compose.vm.yml`
 * and the two start scripts, because every link is a string in a file no type
 * checker reads, and each one alone would quietly put the owner back:
 *
 *   1. app and worker reach the pooler as `agrent_app`, and the pooler itself
 *      logs in to Postgres as `agrent_app`. A URL naming `${POSTGRES_USER}`
 *      or `${POSTGRES_PASSWORD}` is the owner;
 *   2. the owner's password is blanked in their environment, because
 *      `env_file: .env` passes it to every service that declares it;
 *   3. DIRECT_DATABASE_URL, the owner's URL kept for `prisma migrate`, is unset
 *      AFTER the migration step and BEFORE the server or any job starts;
 *   4. the role is created by `deploy/init-roles.sh` without superuser or
 *      RLS-bypass attributes, and its password never appears on a command line.
 *
 * It reads named files, so it is not a directory walk. Every extraction is
 * asserted non-empty first: a parse that found nothing would pass every rule.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';

const ROOT = path.resolve(__dirname, '../..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

type Service = {
    environment?: Record<string, string>;
    command?: string | string[];
};
const compose = yaml.load(read('deploy/docker-compose.vm.yml')) as {
    services: Record<string, Service>;
};

const RUNTIME = ['app', 'worker'] as const;
const OWNER_REF = /\$\{POSTGRES_(USER|PASSWORD)\b/;

function env(service: string): Record<string, string> {
    const e = compose.services[service]?.environment;
    expect(e).toBeDefined();
    return e as Record<string, string>;
}

describe('runtime database role (#4099)', () => {
    it.each(RUNTIME)('%s connects through the pooler as agrent_app', (svc) => {
        const url = env(svc).DATABASE_URL;
        expect(url).toMatch(/^postgresql:\/\/agrent_app:\$\{AGRENT_APP_DB_PASSWORD[:?}]/);
        expect(url).toContain('@pgbouncer:5432/');
        expect(url).not.toMatch(OWNER_REF);
    });

    it.each(RUNTIME)('%s has the owner password blanked', (svc) => {
        expect(env(svc).POSTGRES_PASSWORD).toBe('');
    });

    it.each(RUNTIME)('%s keeps the owner URL for migrations, on the direct port', (svc) => {
        // Control: if this were absent, the unset checks below would be about
        // a variable that never existed.
        expect(env(svc).DIRECT_DATABASE_URL).toContain('@db:5432/');
    });

    it('the pooler logs in to Postgres as agrent_app and grants no admin console', () => {
        const e = env('pgbouncer');
        expect(e.DB_USER).toBe('agrent_app');
        expect(e.DB_PASSWORD).toMatch(/^\$\{AGRENT_APP_DB_PASSWORD[:?}]/);
        expect(e.ADMIN_USERS).toBeUndefined();
    });

    it('no other service builds a URL through the pooler as the owner', () => {
        const offenders = Object.entries(compose.services).flatMap(([name, s]) =>
            Object.entries(s.environment ?? {})
                .filter(([, v]) => typeof v === 'string' && v.includes('@pgbouncer:') && OWNER_REF.test(v))
                .map(([k]) => `${name}.${k}`),
        );
        expect(offenders).toEqual([]);
    });

    it('the app entrypoint unsets the owner URL after migrating and before the server', () => {
        const sh = read('scripts/entrypoint.sh')
            .split('\n')
            .filter((l) => !l.trimStart().startsWith('#'))
            .join('\n');
        const migrate = sh.indexOf('prisma migrate deploy');
        const unset = sh.search(/^\s*unset DIRECT_DATABASE_URL\s*$/m);
        const start = sh.indexOf('next start');
        expect(migrate).toBeGreaterThan(-1);
        expect(start).toBeGreaterThan(-1);
        expect(unset).toBeGreaterThan(migrate);
        expect(unset).toBeLessThan(start);
    });

    it('the worker unsets the owner URL after waiting and before any process starts', () => {
        const raw = compose.services.worker.command;
        const cmd = Array.isArray(raw) ? raw.join(' ') : String(raw ?? '');
        const wait = cmd.indexOf('wait-for-migrations.sh');
        const unset = cmd.indexOf('unset DIRECT_DATABASE_URL');
        const firstNode = cmd.indexOf('node ');
        expect(wait).toBeGreaterThan(-1);
        expect(firstNode).toBeGreaterThan(-1);
        expect(unset).toBeGreaterThan(wait);
        expect(unset).toBeLessThan(firstNode);
    });

    it('init-roles creates agrent_app without superuser or RLS bypass, password from the environment', () => {
        const sh = read('deploy/init-roles.sh');
        const create = sh.match(/CREATE ROLE agrent_app ([A-Z ]+);/);
        expect(create).not.toBeNull();
        const attrs = create![1].split(/\s+/);
        expect(attrs).toEqual(
            expect.arrayContaining(['LOGIN', 'NOSUPERUSER', 'NOBYPASSRLS', 'NOCREATEROLE', 'NOCREATEDB']),
        );
        expect(sh).toMatch(/\\getenv agrent_app_pw AGRENT_APP_DB_PASSWORD/);
        // The password must not be expanded by the shell into psql's arguments.
        expect(sh).not.toMatch(/psql[^\n]*\$AGRENT_APP_DB_PASSWORD/);
        expect(sh).not.toMatch(/-v\s+\S*=\s*"?\$\{?AGRENT_APP_DB_PASSWORD/);
    });

    it('the env template declares the key', () => {
        expect(read('deploy/env.prod.example')).toMatch(/^AGRENT_APP_DB_PASSWORD=$/m);
    });
});
