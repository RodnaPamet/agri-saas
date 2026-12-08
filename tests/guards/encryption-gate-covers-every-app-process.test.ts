/**
 * Every long-lived process the DEPLOYMENT runs from this repo's image awaits
 * the production encryption gate — #2972.
 *
 * ## The defect is that the hardcoded list is CORRECT
 *
 * `tests/guardrails/encryption-key-enforcement.test.ts` names the processes by
 * hand, in two `it()` blocks — `scripts/worker.ts` and `scripts/scheduler.ts`.
 * Measured 2026-11-10 and again 2026-12-08: those are exactly the two callers
 * of `assertProductionEncryptionReady` outside its own module, and exactly the
 * two long-lived node processes the compose file runs from the app image. So
 * nothing is ungated today and that guard is green for the right reason.
 *
 * It goes green for the WRONG reason the moment a third process exists: a
 * two-entry list cannot fail on a process it does not name. The new one would
 * start in production with nothing checking that `DATA_ENCRYPTION_KEY` is
 * present, over 32 characters and not the dev fallback — and CLAUDE.md's claim
 * that "three independent checks refuse to start a prod process" would quietly
 * become a claim about two of however many there are. #2948 stage 2 already
 * specifies a Codec 8 listener as its own process.
 *
 * Same family as `public-route-exemptions-are-edge-reachable` (#1745) and
 * `server-pages-check-suspension` (#1665): a gate named correctly, with a
 * population nobody printed.
 *
 * ## Why the obvious derivation was rejected, measured
 *
 * #2972 tried grepping `scripts/*.ts` for a `SIGTERM` handler or a
 * `main().catch` tail: **29 files**, nearly all of them seeds, backfills,
 * one-shot reports, `validate-env` and `worker-healthcheck`. A one-shot CLI
 * that connects to Postgres is not what this gate is about, and nothing in the
 * source tells the two apart. **A SIGTERM handler is not the definition of a
 * long-lived process.**
 *
 * ## The population that IS authoritative, and the discriminator that matters
 *
 * `deploy/docker-compose.vm.yml` — what the deployment runs as a service is
 * exactly the set this gate ranges over, it is in the repo, and
 * `deploy/check-drift.sh` sha-compares it against the VM so it cannot drift
 * silently.
 *
 * But "a service with a long-lived command" is still too wide, and the live
 * file proves it: `zarnoborsa` is `restart: always` running a `while true`
 * shell loop, and it is a scraper in its OWN image (`agrent-zarnoborsa:local`)
 * writing JSON to a file. It must not be gated, and it is excluded BY ITS
 * IMAGE rather than by a hand-written exemption — which is the whole point,
 * since a listed exemption is the thing that goes stale. `db`, `pgbouncer`,
 * `redis`, `caddy`, `clamav` and `watchtower` fall out the same way.
 *
 * So the population is: services running **this repo's app image**, and within
 * their `command:`, every `node dist/<name>.mjs` entrypoint. Each must map to
 * a `scripts/<name>.ts` that AWAITS the gate.
 *
 * The web container is deliberately not in it: it has no `command:` and runs
 * the image's entrypoint, where the gate lives in `src/instrumentation.ts` —
 * which the sibling guardrail asserts. This file covers the processes that
 * BYPASS instrumentation, which is the hole #698 was about.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import * as yaml from 'js-yaml';

const ROOT = join(__dirname, '..', '..');
const COMPOSE = 'deploy/docker-compose.vm.yml';

/** This repo's published image, as `ghcr-publish.yml` builds it. */
const APP_IMAGE = 'ghcr.io/rodnapamet/agri-saas';

interface ComposeFile {
    services?: Record<string, { image?: string; command?: unknown }>;
}

/** `command:` in any of its YAML spellings, flattened to one string. */
function commandText(command: unknown): string {
    if (typeof command === 'string') return command;
    if (Array.isArray(command)) return command.map((c) => String(c)).join(' ');
    return '';
}

const compose = yaml.load(readFileSync(join(ROOT, COMPOSE), 'utf8')) as ComposeFile;
const services = Object.entries(compose.services ?? {});

/** Services running THIS repo's image — the only ones this gate is about. */
const appServices = services.filter(([, s]) => (s.image ?? '').startsWith(APP_IMAGE));

/** Every `node dist/<name>.mjs` an app-image service launches. */
const entrypoints = appServices.flatMap(([name, s]) =>
    [...commandText(s.command).matchAll(/node\s+(?:\S*\/)?dist\/([A-Za-z0-9._-]+)\.mjs/g)].map(
        (m) => ({ service: name, bundle: m[1] }),
    ),
);

describe('the encryption gate covers every app process the deployment runs (#2972)', () => {
    it('prints its denominator', () => {
        console.log(
            `[encryption-gate-population] ${COMPOSE}: ${services.length} service(s), `
                + `${appServices.length} on ${APP_IMAGE} `
                + `(${appServices.map(([n]) => n).join(', ')}), `
                + `${entrypoints.length} node entrypoint(s): `
                + `${entrypoints.map((e) => e.bundle).join(', ')}`,
        );
        // Floors. An empty selection passes every assertion below, and both
        // ways of emptying it are real: a renamed image, or a `command:`
        // spelling the matcher stops recognising.
        expect(services.length).toBeGreaterThanOrEqual(6);
        expect(appServices.length).toBeGreaterThanOrEqual(2);
        expect(entrypoints.length).toBeGreaterThanOrEqual(2);
    });

    it('every launched bundle has a source that AWAITS the gate', () => {
        const ungated: string[] = [];
        for (const { service, bundle } of entrypoints) {
            const rel = `scripts/${bundle}.ts`;
            let src: string;
            try {
                src = readFileSync(join(ROOT, rel), 'utf8');
            } catch {
                // A bundle with no `scripts/<name>.ts` is its own finding: the
                // compose file launches something this repo cannot account
                // for, and silence would be the wrong answer.
                ungated.push(`${service} -> ${bundle}: no ${rel}`);
                continue;
            }
            if (!/await\s+assertProductionEncryptionReady\s*\(/.test(src)) {
                ungated.push(`${service} -> ${rel}: does not AWAIT assertProductionEncryptionReady`);
            }
            // `void`-ing it is the #698 defect and is invisible to a
            // presence-only check.
            if (/void\s+assertProductionEncryptionReady\s*\(/.test(src)) {
                ungated.push(`${service} -> ${rel}: calls the gate with \`void\``);
            }
        }
        expect(ungated).toEqual([]);
    });

    it('the sidecar in its own image is excluded BY IMAGE, not by an exemption', () => {
        // `zarnoborsa` is `restart: always` around a `while true` loop, so any
        // rule keyed on "long-lived command" selects it — and it is a scraper
        // in its own image that writes a JSON file and touches no encrypted
        // column. This asserts the shape of the exclusion, because an
        // exemption LIST is the thing that goes stale while an image check
        // cannot.
        const sidecars = services.filter(([, s]) => !(s.image ?? '').startsWith(APP_IMAGE));
        expect(sidecars.length).toBeGreaterThan(0);
        for (const [, s] of sidecars) {
            expect((s.image ?? '').startsWith(APP_IMAGE)).toBe(false);
        }
        // And the specific one that motivated the rule is still shaped that
        // way — if it ever moves onto the app image, it belongs in the gated
        // population and this says so.
        const zarno = compose.services?.zarnoborsa;
        if (zarno) expect((zarno.image ?? '').startsWith(APP_IMAGE)).toBe(false);
    });

    describe('the detector', () => {
        // The live population is clean, so the matcher is proved against
        // crafted compose fragments — including the three `command:`
        // spellings this file uses, since a matcher that handled only one
        // would silently select nothing from the other two.
        const extract = (command: unknown) =>
            [...commandText(command).matchAll(/node\s+(?:\S*\/)?dist\/([A-Za-z0-9._-]+)\.mjs/g)].map(
                (m) => m[1],
            );

        it('finds bundles in a LIST command — the shape the worker uses', () => {
            expect(extract(['./scripts/wait-for-migrations.sh && node dist/scheduler.mjs && node dist/worker.mjs']))
                .toEqual(['scheduler', 'worker']);
        });

        it('finds bundles in a STRING command', () => {
            expect(extract('node dist/listener.mjs')).toEqual(['listener']);
        });

        it('finds an absolute path, the shape the sidecar uses', () => {
            expect(extract("sh -c 'node /opt/x/dist/fetch.mjs --out /tmp/a.json'")).toEqual(['fetch']);
        });

        it('finds nothing in a command that launches no bundle', () => {
            expect(extract('redis-server --requirepass x --appendonly yes')).toEqual([]);
            expect(extract(undefined)).toEqual([]);
        });
    });
});
