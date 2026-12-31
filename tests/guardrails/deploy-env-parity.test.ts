/**
 * Guardrail: deploy/env.prod.example stays in parity with src/env.ts.
 *
 * The deploy doc (deploy/env.prod.example) is the keys-only companion an
 * operator fills in on the VM. If a new REQUIRED-in-production env var lands in
 * src/env.ts but never reaches the example, the first anyone learns of it is a
 * prod boot crash. This test derives the required set straight from the live
 * schema source and fails CI if the example is missing any of them.
 *
 * "Required in production" =
 *   • a server var with neither `.optional()` nor `.default(...)` (always
 *     required), OR
 *   • one of the vars that is optional-shaped in the schema but enforced in
 *     production by a `NODE_ENV`-gated superRefine / a non-Vercel ternary
 *     (`ALSO_REQUIRED_IN_PROD` — a small, reviewed list).
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { blankNonCode } from '../helpers/blank-non-code';

const ROOT = path.resolve(__dirname, '../..');
// `src/env.ts` blanked (#1774) — a docblock naming a variable must not read
// as a declaration of it. `env.prod.example` below is NOT blanked: it is a
// dotenv file, where `#` starts a comment and a `//` only ever appears inside
// a URL value.
const ENV_TS = blankNonCode(fs.readFileSync(path.join(ROOT, 'src/env.ts'), 'utf8'));
const EXAMPLE = fs.readFileSync(path.join(ROOT, 'deploy/env.prod.example'), 'utf8');

// Optional-shaped in the schema but prod-required via a NODE_ENV superRefine
// (REDIS_URL, DATA_ENCRYPTION_KEY) or a non-Vercel ternary (NEXTAUTH_URL,
// AUTH_URL). A new prod-conditional var must be added here in the same PR.
const ALSO_REQUIRED_IN_PROD = ['REDIS_URL', 'DATA_ENCRYPTION_KEY', 'NEXTAUTH_URL', 'AUTH_URL'];

/**
 * A THIRD category the "required" rule cannot see: vars whose schema DEFAULT
 * silently switches a feature OFF.
 *
 * `requiredServerVars` treats `.default(...)` as "safe to omit", and for most
 * vars it is — the default is a working value. But a default can also be a
 * fail-closed sentinel, and then omitting the key from the example produces no
 * boot error, no log line, and a feature that simply does not work.
 *
 * `NATIVE_AUTH_REDIRECT_ALLOWLIST` is the measured case. It is
 * `z.string().default("")` in src/env.ts; `isAllowedRedirect` returns false on
 * an empty allowlist by design; and on 2026-08-21 the key was absent from
 * /opt/agrent/.env entirely, so every native sign-in redirect was refused in
 * production while CI, the schema and this guard were all green.
 *
 * Each entry must be listed in deploy/env.prod.example WITH a comment saying
 * what the default disables — the key alone is not enough, because an operator
 * reading `NATIVE_AUTH_REDIRECT_ALLOWLIST=` learns nothing from it.
 */
const FEATURE_DISABLING_DEFAULTS = [
    'NATIVE_AUTH_REDIRECT_ALLOWLIST',
    // P1.1 — `LOOKUP_HMAC_KEY` defaults to "", which BOOTSTRAPS the lookup
    // hash off DATA_ENCRYPTION_KEY. Nothing breaks and nothing logs; what is
    // silently absent is the ability to rotate the master KEK, because while
    // bootstrapped the lookup hash still moves with it and nothing rehashes
    // `User.emailHash`. Exactly this category: no boot error, no log line, a
    // capability that simply does not work — and the capability in question is
    // the recovery path from a leaked key.
    'LOOKUP_HMAC_KEY',
];

function serverBlock(src: string): string {
    const start = src.indexOf('server: {');
    if (start < 0) throw new Error('could not locate server block in src/env.ts');
    // Bound at whichever section follows the server block first.
    const candidates = ['\n    client:', '\n    runtimeEnv', 'experimental__runtimeEnv']
        .map((m) => src.indexOf(m, start))
        .filter((i) => i > 0);
    const end = candidates.length ? Math.min(...candidates) : src.length;
    return src.slice(start, end);
}

function requiredServerVars(src: string): string[] {
    const block = serverBlock(src);
    // Server vars are declared at an 8-space indent as `NAME: z...`.
    const re = /\n {8}([A-Z][A-Z0-9_]*):\s*z/g;
    const matches = [...block.matchAll(re)];
    const required = new Set<string>();
    for (let i = 0; i < matches.length; i++) {
        const name = matches[i][1];
        const from = matches[i].index ?? 0;
        const to = i + 1 < matches.length ? (matches[i + 1].index ?? block.length) : block.length;
        const text = block.slice(from, to);
        const isOptional = text.includes('.optional()');
        const hasDefault = text.includes('.default(');
        if ((!isOptional && !hasDefault) || ALSO_REQUIRED_IN_PROD.includes(name)) {
            required.add(name);
        }
    }
    return [...required].sort();
}

function exampleKeys(src: string): Set<string> {
    const keys = new Set<string>();
    for (const line of src.split(/\r?\n/)) {
        const m = line.match(/^([A-Z][A-Z0-9_]*)=/);
        if (m) keys.add(m[1]);
    }
    return keys;
}

describe('deploy/env.prod.example parity with src/env.ts', () => {
    const required = requiredServerVars(ENV_TS);
    const keys = exampleKeys(EXAMPLE);

    it('derives a non-trivial required set (sanity)', () => {
        expect(required.length).toBeGreaterThanOrEqual(8);
        // Anchor a few load-bearing ones so a parse regression is caught.
        expect(required).toEqual(
            expect.arrayContaining(['DATABASE_URL', 'REDIS_URL', 'DATA_ENCRYPTION_KEY', 'AUTH_SECRET']),
        );
    });

    it.each(required)('deploy/env.prod.example lists prod-required var %s', (name) => {
        expect(keys.has(name)).toBe(true);
    });

    it('no template key is a variable src/env.ts does not declare (#2571)', () => {
        // The REVERSE direction, added by #2571 because the issue predicted
        // this guard "would be the thing that fails on removal" and it was
        // not: every assertion here ranged over the SCHEMA, so a key listed in
        // the template with nothing behind it was outside the population.
        //
        // Measured while removing five unread `AI_RISK_*` keys: deleting them
        // from the schema and LEAVING them in the template kept this file
        // green. A documented variable that nothing reads is the defect #2571
        // is about, one level up — an operator sets it, nothing happens, and
        // no error says so.
        //
        // Each exemption is a variable deliberately NOT in `src/env.ts`, with
        // the reason, because "not in the schema" has two very different
        // causes and only one of them is a mistake.
        const NOT_IN_SCHEMA_BY_DESIGN: Readonly<Record<string, string>> = {
            POSTGRES_DB: 'consumed by the postgres CONTAINER via docker-compose, never by the app',
            POSTGRES_USER: 'consumed by the postgres CONTAINER via docker-compose, never by the app',
            POSTGRES_PASSWORD: 'consumed by the postgres CONTAINER via docker-compose, never by the app',
            AGRENT_APP_DB_PASSWORD: 'consumed by docker-compose to build the runtime DATABASE_URL and by deploy/init-roles.sh, never read by the app as itself (#4099)',
            REDIS_PASSWORD: 'consumed by the redis CONTAINER (--requirepass) via docker-compose, never by the app',
            AUTH_CREDENTIALS_UI_HIDDEN:
                'read as a RAW process.env in lib/auth/password-accounts.ts, deliberately — it is a request-time toggle an operator flips without a rebuild, which routing it through the validated env surface would prevent. no-fallbacks.test.ts records that choice.',
        };

        const schemaKeys = new Set(
            [...ENV_TS.matchAll(/^\s{8}([A-Z][A-Z0-9_]+):\s/gm)].map((m) => m[1]),
        );
        // A control: the parse has to find the schema at all, or the set
        // difference below is every template key and the exemption map would
        // look far too small rather than passing silently.
        expect(schemaKeys.size).toBeGreaterThanOrEqual(80);

        const unexplained = [...keys]
            .filter((k) => !schemaKeys.has(k) && !(k in NOT_IN_SCHEMA_BY_DESIGN))
            .sort();
        console.log(
            `[deploy-env-parity] ${keys.size} template key(s), ${schemaKeys.size} schema key(s), `
                + `${Object.keys(NOT_IN_SCHEMA_BY_DESIGN).length} not-in-schema by design`,
        );
        expect(unexplained).toEqual([]);

        // And no stale exemption: a variable that has since joined the schema,
        // or left the template, should lose its line rather than keep a name
        // pre-approved for whatever is written there next.
        for (const name of Object.keys(NOT_IN_SCHEMA_BY_DESIGN)) {
            expect({
                name,
                stillInTemplate: keys.has(name),
                stillAbsentFromSchema: !schemaKeys.has(name),
            }).toEqual({ name, stillInTemplate: true, stillAbsentFromSchema: true });
            expect(NOT_IN_SCHEMA_BY_DESIGN[name].length).toBeGreaterThan(40);
        }
    });

    it.each(FEATURE_DISABLING_DEFAULTS)(
        'deploy/env.prod.example lists %s, whose default disables a feature',
        (name) => {
            expect(keys.has(name)).toBe(true);
        },
    );

    it.each(FEATURE_DISABLING_DEFAULTS)('%s is EXPLAINED, not just listed', (name) => {
        // The key on its own teaches an operator nothing. What they need is the
        // sentence saying an empty value turns the feature off — that is the
        // whole reason this category exists.
        const lines = EXAMPLE.split(/\r?\n/);
        const at = lines.findIndex((l) => l.startsWith(`${name}=`));
        expect(at).toBeGreaterThan(-1);

        // Walk UP from the key and count only the CONTIGUOUS comment block that
        // belongs to it. A windowed search ("any # lines within N chars") passes
        // on the strength of the PREVIOUS var's comments — measured: stripping
        // this var's entire explanation left such a check green.
        let n = 0;
        for (let i = at - 1; i >= 0 && lines[i].startsWith('#'); i--) n++;
        if (n < 3) {
            throw new Error(
                `${name} is listed in deploy/env.prod.example with ${n} comment line(s) ` +
                    `directly above it. It needs an explanation of what its DEFAULT disables — ` +
                    `the bare key teaches an operator nothing, which is the whole reason this ` +
                    `category exists.`,
            );
        }
    });

    it('every FEATURE_DISABLING_DEFAULTS entry really has a default in src/env.ts', () => {
        // No stale entries: if a var is promoted to required, or deleted, this
        // list must shrink in the same diff rather than quietly guarding nothing.
        const block = serverBlock(ENV_TS);
        for (const name of FEATURE_DISABLING_DEFAULTS) {
            const re = new RegExp(`\\n {8}${name}:\\s*z[^\\n]*`, 'g');
            const decl = block.match(re)?.[0];
            if (decl === undefined) {
                throw new Error(
                    `${name} is in FEATURE_DISABLING_DEFAULTS but is not declared in ` +
                        `src/env.ts's server block. Remove the stale entry, or fix the name.`,
                );
            }
            // If it lost its default it is now genuinely required, and belongs
            // in the derived set rather than this list.
            expect(decl).toContain('.default(');
        }
    });
});

describe('deploy shell scripts parse cleanly (bash -n)', () => {
    it.each(['deploy/apply.sh', 'deploy/check-drift.sh'])('%s has no syntax errors', (rel) => {
        const res = spawnSync('bash', ['-n', path.join(ROOT, rel)], { encoding: 'utf8' });
        expect(res.stderr || '').toBe('');
        expect(res.status).toBe(0);
    });
});
