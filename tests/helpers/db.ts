/**
 * Enhanced test database helpers.
 *
 * Extends the existing db-helper.ts with:
 * - migrateTestDb(): run prisma migrate deploy against test DB
 * - resetDatabase(): truncate all tables for clean state
 * - prismaTestClient(): get a connected PrismaClient for tests
 * - getTestDatabaseUrl(): resolve the test database URL
 *
 * Usage (integration tests):
 *   import { DB_AVAILABLE } from './db-helper';
 *   import { prismaTestClient, resetDatabase } from '../helpers/db';
 *   if (!DB_AVAILABLE) { test.skip('DB not available', () => {}); return; }
 *   const prisma = prismaTestClient();
 *   afterAll(() => prisma.$disconnect());
 *   beforeEach(() => resetDatabase(prisma));
 */
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import * as path from 'path';
import * as fs from 'fs';
import { execSync } from 'child_process';
import { createHash } from 'crypto';
import type { ExecSyncOptions } from 'child_process';

/**
 * A per-CHECKOUT suffix for the test database name (`_c<8 hex>`), or `''`.
 *
 * ## The defect (#1171 mode 3)
 *
 * `globalSetup` does two destructive things to the base database before any
 * suite runs: `pg_terminate_backend` on every session attached to it, and
 * `DROP DATABASE ... WITH (FORCE)` on each `_w<n>` clone. Both are correct for
 * ONE run. Two runs in two worktrees resolve the SAME name — `.env.test` and
 * the container default are identical in every checkout — so the second run
 * recreates the databases out from under the first.
 *
 * Measured: `tests/guardrails/rls-coverage.test.ts` failed with Postgres
 * `57P01` (admin shutdown), then passed 22/22 alone. A DB-backed guardrail
 * dying on connection teardown is indistinguishable, from the log, from that
 * guardrail finding a real RLS defect — which is the half that makes this
 * worth fixing rather than remembering. The worked-around rule was "while a
 * sweep runs, do not run jest anywhere else in the repo", and a rule an
 * operator has to remember is not a control.
 *
 * The `_w<n>` axis already separates jest WORKERS. The missing axis is the
 * CHECKOUT, which is what this adds.
 *
 * ## Why an explicitly pinned URL gets no slot
 *
 * `DATABASE_URL_TEST` is how CI names its database, and CI runs
 * `prisma migrate deploy` against that name OUTSIDE jest — so a slot there
 * would migrate one database and test another. Returning the pinned URL
 * verbatim keeps every CI job byte-identical; the slot exists only for the
 * local fall-through sources, which are the only ones that collide.
 *
 * `JEST_DB_SLOT` overrides: 8 lowercase hex to pin a slot, or empty to opt
 * out. It validates rather than coercing, because a malformed slot that
 * silently became `''` would reintroduce the collision it was set to avoid.
 *
 * ## What this does NOT cover
 *
 * TWO RUNS IN ONE CHECKOUT still collide. They share a slot by construction,
 * so the second still terminates the first's sessions and recreates its
 * clones. #1171 names the checkout as the missing axis and that is what this
 * adds; a per-RUN slot would need a database per invocation and would leave
 * strays behind, which is a worse trade for a rarer case. If you need it,
 * `JEST_DB_SLOT` is the lever — give the second run its own.
 *
 * Slot databases ACCUMULATE: one per checkout that has ever run tests, and
 * they outlive the worktree. They are cheap (an empty template clone) and
 * local-only, but to prune them, DROP every `agri_saas_test_c*` while no run
 * is in flight; the next run recreates what it needs.
 */
export function checkoutDbSlot(): string {
    const pinned = process.env.JEST_DB_SLOT;
    if (pinned !== undefined) {
        if (pinned === '') return '';
        if (!/^[0-9a-f]{8}$/.test(pinned)) {
            throw new Error(
                `JEST_DB_SLOT must be 8 lowercase hex characters (or empty to opt out); ` +
                    `got ${JSON.stringify(pinned)}.`,
            );
        }
        return `_c${pinned}`;
    }
    // The checkout this FILE belongs to — each worktree has its own copy, so
    // the path is the axis. Not `process.cwd()`: jest is invoked from
    // subdirectories, which would hand one checkout several slots.
    return slotForPath(path.resolve(__dirname, '../..'));
}

/**
 * The slot for a given checkout root. Pure, so the property that matters —
 * two checkouts never collide — is testable without faking `__dirname`.
 */
export function slotForPath(root: string): string {
    return `_c${createHash('sha256').update(root).digest('hex').slice(0, 8)}`;
}

/**
 * Extend an OWNED database name with the checkout slot.
 *
 * Only ever extends `agri_saas_test` / `ci_testdb`. A name this repo does not
 * own is returned untouched, so it still fails `assertIsTestDatabase` — the
 * alternative (suffixing anything) would rename a foreign database INTO a
 * name that passes the allowlist, which is the opposite of what that
 * allowlist is for.
 */
export function applyCheckoutSlot(url: string): string {
    const slot = checkoutDbSlot();
    if (!slot) return url;
    let name: string;
    try {
        name = getDbName(url);
    } catch {
        return url; // unparseable: let the caller's own validation speak
    }
    if (!/^(agri_saas_test|ci_testdb)$/.test(name)) return url;
    return withDbName(url, `${name}${slot}`);
}

/**
 * The base/template test database URL.
 * Priority: DATABASE_URL_TEST env > .env.test > test container default.
 *
 * `.env` is deliberately NOT a source. It names the DEV database, and reading
 * it here is what let a test run migrate a database nobody meant to touch —
 * see the container-default comment below for the incident. If none of the
 * three sources above is set, tests point at the test container and fail
 * loudly when it is not running, which is the correct outcome: a missing test
 * database is not a licence to use a live one.
 */
export function getBaseTestDatabaseUrl(): string {
    // 1. Explicit test env var (set by CI scripts or jest.setup.js)
    // #1265 — a pin from CI is returned VERBATIM; a value dotenv injected from
    // `.env.test` gets the checkout slot like any other local source.
    //
    // The verbatim rule exists because CI exports `DATABASE_URL_TEST` and runs
    // `prisma migrate deploy` against that exact name OUTSIDE jest, so a slot
    // would migrate one database and test another. What the rule could not see
    // is that **dotenv loads `.env.test` into `process.env`** — the run prints
    // `injected env (1) from .env.test` — so a LOCAL file value arrived through
    // the same door as a CI pin and was treated as one. Branch 2 below reads
    // the identical value from the identical file and DOES slot it, so the same
    // configuration resolved to two different databases depending on whether
    // dotenv had run yet. That is what made the app client and the test client
    // disagree locally (#1265) and produced 23 FK violations when they were
    // aligned.
    //
    // `CI` is the discriminator because it is what actually distinguishes the
    // two worlds, and it is set by GitHub Actions for every job.
    if (process.env.DATABASE_URL_TEST) {
        return process.env.CI
            ? process.env.DATABASE_URL_TEST
            : applyCheckoutSlot(process.env.DATABASE_URL_TEST);
    }

    // 2. .env.test file
    const envTestPath = path.resolve(__dirname, '../../.env.test');
    try {
        const content = fs.readFileSync(envTestPath, 'utf8');
        const match = content.match(/^DATABASE_URL_TEST=["']?([^"'\n]*)["']?$/m)
            || content.match(/^DATABASE_URL=["']?([^"'\n]*)["']?$/m);
        if (match?.[1]) return applyCheckoutSlot(match[1]);
    } catch { /* no .env.test */ }

    // 3. Test container default (docker-compose.test.yml → port 5435).
    //    Repo-SPECIFIC database name on purpose. This used to be
    //    `inflect_test`, which is the same name the inflect-compliance
    //    checkout uses on the same host+port — so a run that fell through
    //    to this fallback silently applied THIS repo's migrations to the
    //    other product's database (observed: a failed migration left
    //    behind in inflect's test DB).
    //
    //    That rename did not close the hole, because this branch used to
    //    only DECLARE the value while a later branch returned `.env` first —
    //    so the fix was unreachable whenever a `.env` existed, which is
    //    always. A fix documented as taking precedence is worthless if an
    //    earlier branch returns before it. It now returns.
    return applyCheckoutSlot(
        'postgresql://test:test@127.0.0.1:5435/agri_saas_test?schema=public',
    );
}

/**
 * Databases a test run is allowed to create, migrate, clone and DROP.
 *
 * An ALLOWLIST, not a denylist. The predicate this replaced was
 * `base.includes('test')`, which is a denylist wearing an allowlist's
 * clothes: `inflect_compliance_test`, `agrent_production_testbed`,
 * `latest_backup`, `protest_db` and `contest_db` all pass it. Naming a
 * database we recognise means a database nobody anticipated fails CLOSED.
 *
 * `_w<n>` is the per-worker TEMPLATE clone globalSetup creates.
 * `_c<8 hex>` is the per-CHECKOUT slot from `checkoutDbSlot()` (#1171 mode 3).
 *
 * The slot is admitted by a FIXED shape rather than by loosening the pattern:
 * still anchored at both ends, still an allowlist, and `inflect_compliance_test`,
 * `agrent_production_testbed`, `latest_backup`, `protest_db` and `contest_db`
 * all still fail closed. Widening this to something like `(_.*)?` would have
 * admitted every one of them.
 */
const ALLOWED_TEST_DB = /^(agri_saas_test|ci_testdb)(_c[0-9a-f]{8})?(_w\d+)?$/;

/**
 * Throw unless `url` names a database this repo's tests own.
 *
 * Call this BEFORE anything that writes — migrating, terminating
 * connections, creating or dropping. A check that runs after the damage
 * guards nothing.
 */
export function assertIsTestDatabase(url: string, what: string): void {
    const name = getDbName(url);
    if (ALLOWED_TEST_DB.test(name)) return;
    const safe = url.replace(/:[^@]*@/, ':***@');
    throw new Error(
        `${what}: refusing to run against database "${name}".\n` +
            `  resolved URL: ${safe}\n` +
            `  allowed:      agri_saas_test, ci_testdb (plus _w<n> worker clones)\n` +
            `A test run migrates, clones and DROPs databases. Pointing it at a ` +
            `database it does not own has destroyed another product's data in ` +
            `this repo's history.\n` +
            `Fix: start the test container (docker compose -f docker-compose.test.yml up -d), ` +
            `or export DATABASE_URL_TEST=postgresql://test:test@127.0.0.1:5435/agri_saas_test?schema=public`,
    );
}

// ─── Per-worker DB isolation (flake fix 2026-06) ──────────────────────
//
// Integration tests share one DB and TRUNCATE in beforeEach — safe only
// serially (`test:ci --runInBand`). Run in PARALLEL (`jest`), workers
// truncate each other's data mid-test → deadlocks + data races. Fix:
// when Jest runs >1 worker, globalSetup TEMPLATE-clones the migrated
// base DB into one DB per worker (`<base>_w<id>`) and writes a marker;
// each worker then targets its own DB. Serial runs (CI) skip this and
// stay on the shared base DB — that path is unchanged.

/**
 * Cross-process marker written by globalSetup describing the DB mode.
 * Repo-local (NOT os.tmpdir): a predictable name in the world-writable
 * temp dir is a symlink-race vector (CodeQL js/insecure-temporary-file).
 * node_modules/.cache is repo-scoped + gitignored.
 */
export const PER_WORKER_MARKER = path.resolve(
    __dirname,
    '../../node_modules/.cache/inflect-test-perworker.json',
);

interface PerWorkerInfo { perWorker: boolean; count: number; baseName: string; baseUrl: string }

/** Swap the database name in a Postgres URL, preserving everything else. */
export function withDbName(url: string, dbName: string): string {
    const u = new URL(url);
    u.pathname = '/' + dbName;
    return u.toString();
}

/** The database name from a Postgres URL (`agri_saas_test`). */
export function getDbName(url: string): string {
    return new URL(url).pathname.replace(/^\//, '');
}

/** Admin connection string (to the `postgres` DB, no Prisma-only params). */
export function adminConnectionString(): string {
    const u = new URL(getBaseTestDatabaseUrl());
    u.pathname = '/postgres';
    u.search = '';
    return u.toString();
}

let _perWorker: PerWorkerInfo | undefined;
function readPerWorker(): PerWorkerInfo {
    if (_perWorker !== undefined) return _perWorker;
    try {
        _perWorker = JSON.parse(fs.readFileSync(PER_WORKER_MARKER, 'utf8')) as PerWorkerInfo;
    } catch {
        _perWorker = { perWorker: false, count: 1, baseName: '', baseUrl: '' };
    }
    return _perWorker;
}

/**
 * True when Jest is running >1 worker (per-worker DB isolation active).
 * Timing-sensitive perf tests use this to skip under CPU contention —
 * their latency budgets are only meaningful in a serial run (CI uses
 * `--runInBand`, where this is false).
 */
export function isParallelRun(): boolean {
    return readPerWorker().perWorker;
}

/**
 * The test database URL for THIS worker. Falls back to the shared base
 * URL when per-worker isolation is off (serial runs / CI).
 */
export function getTestDatabaseUrl(): string {
    const info = readPerWorker();
    // Derive from the marker's base URL when per-worker isolation is on,
    // so the test client + jest.setup.js + globalSetup all agree on the
    // exact base (host/creds/dbname) before appending the worker suffix.
    if (!info.perWorker) return getBaseTestDatabaseUrl();
    const workerId = process.env.JEST_WORKER_ID || '1';
    const base = info.baseUrl || getBaseTestDatabaseUrl();
    return withDbName(base, `${getDbName(base)}_w${workerId}`);
}

/**
 * Run prisma migrate deploy against the test database.
 * Should be called in globalSetup or once before all integration tests.
 */
export type MigrationRunner = (cmd: string, opts: ExecSyncOptions) => unknown;

export function migrateTestDb(run: MigrationRunner = execSync): 'migrated' | 'unreachable' {
    // Always migrate the BASE/template DB — globalSetup TEMPLATE-clones
    // it into per-worker DBs, so the migration only needs to run once.
    const url = getBaseTestDatabaseUrl();
    assertIsTestDatabase(url, 'migrateTestDb');
    // DIRECT_DATABASE_URL must be pinned too, not just DATABASE_URL:
    // prisma.config.ts reads `DIRECT_DATABASE_URL ?? DATABASE_URL`, so an
    // exported DIRECT_DATABASE_URL (direnv, a sourced .env, a compose env)
    // silently outranks the URL we just resolved and validated. jest.setup.js
    // pins it only in WORKERS — globalSetup runs before any worker — and it
    // is written to stand aside for an exported value, so it cannot help here.
    try {
        run('npx prisma migrate deploy', {
            cwd: path.resolve(__dirname, '../..'),
            env: { ...process.env, DATABASE_URL: url, DIRECT_DATABASE_URL: url },
            stdio: 'pipe',
            timeout: 60_000,
        });
        return 'migrated';
    } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        // UNREACHABLE is tolerated on purpose: this repo runs guard and unit
        // suites with no database at all, and `DB_AVAILABLE`
        // (tests/integration/db-helper.ts) already skips the suites that need
        // one. The caller must not claim the migration succeeded.
        if (/P1001|ECONNREFUSED|ENOTFOUND|Can't reach database server/i.test(msg)) {
            return 'unreachable';
        }
        // Any OTHER failure is a real migration error. Tolerating it is what
        // let suites run against a database that IS reachable but was never
        // migrated — the dangerous half, because DB_AVAILABLE is a liveness
        // probe and cannot see a failed migration.
        throw err;
    }
}

/**
 * Create and return a PrismaClient connected to the test database.
 *
 * Prisma 7 — connections go through the adapter pattern instead of
 * `datasources: { db: { url } }`. The PII encryption middleware is
 * wired via `$extends` (was `$use` in v5). Both adapters take the
 * same env-derived URL.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _client: any = null;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function prismaTestClient(): any {
    if (!_client) {
        const url = getTestDatabaseUrl();
        const adapter = new PrismaPg({ connectionString: url });
        const base = new PrismaClient({ adapter });
        // GAP-21: wire the same PII middleware production uses so
        // integration tests that write to encrypted-only models
        // (User, AuditorAccount, UserIdentityLink) auto-populate the
        // *Hash columns. Tests that need to bypass the middleware
        // (e.g. rls-isolation.test.ts) construct their own raw
        // PrismaClient and provide emailHash explicitly.
        //
        // Lazy require keeps this file importable from jest's
        // globalSetup context (which doesn't apply the moduleNameMapper
        // for the `@/` alias).

        const { withPiiEncryptionExtension } = require('../../src/lib/security/pii-middleware');
        _client = withPiiEncryptionExtension(base);
    }
    return _client;
}

/**
 * Truncate the per-test content tables in the test database.
 * Preserves system tables (_prisma_migrations, etc).
 *
 * ## THE LIST IS NOT THE SET IT CLEARS — measured 2026-12-08
 *
 * `TRUNCATE … CASCADE` propagates TRANSITIVELY to every table with a foreign
 * key into the one being truncated, so the twelve names below clear **54**.
 * Over the base database's 293 FK constraints: `Location` references
 * `FileRecord`, which is listed, so the whole land, machine and log surface
 * goes with it — `Parcel`, `ParcelLease`, `ParcelCropSeason`, `CostEntry`,
 * `InventoryLot`, `YieldRecord`, `MachinePosition`, `LogEntry` and 34 others
 * nobody put on this list.
 *
 * Read the list as a SEED SET, not as an inventory. Reasoning from it directly
 * gets two things backwards:
 *
 *   - "my model is not listed, so its rows survive" — false for 42 of them,
 *     and that is the direction that destroys a fixture somebody is relying on;
 *   - "only nine tables are cleared, so adding one is cheap" — adding a table
 *     adds its whole FK subtree.
 *
 * So the population any completeness check has to range over is the CLOSURE's
 * complement among tenant-scoped models — not "tenant-scoped and unlisted",
 * which over-counts by the whole cascade.
 *
 * **That check exists now: `tests/guards/reset-database-covers-the-tenant-surface.test.ts`**
 * (#2930). It holds the surviving set as a committed ledger, in BOTH
 * directions — an unledgered survivor is the exchange defect again, and a
 * ledger entry that no longer survives would reserve a name for whatever is
 * created next. It needs no database, so it runs in every shard.
 *
 * ## Two instruments, two numbers, and neither is wrong
 *
 * The figures in this docblock were measured against
 * `agri_saas_test_c1a111b87` — 183 tables, 293 FK constraints — which is
 * ANOTHER CHECKOUT's database. This checkout's is `agri_saas_test_cde5cee23`:
 * 178 tables, 268 constraints, closure **52**, 101 tenant-scoped models, **53
 * surviving**. Both readings are correct about the schema they were taken on;
 * the per-checkout hash is why they differ, and `agri_saas_test` itself — what
 * `.env.test` configures — holds ZERO tables, so a raw `pg` read of the
 * configured URL answers about nothing at all.
 *
 * Do not re-derive any of these numbers from this comment. The guard prints
 * its own on every run, as `[reset-database-coverage]`.
 *
 * The guard derives the closure from the SCHEMA TEXT (every
 * `@relation(fields: […])`, which is the side holding the FK) and that was
 * cross-checked against the live `pg_constraint` graph rather than assumed:
 * identical sets, same 52 names. Prisma's DMMF cannot do it — measured
 * 2026-12-11, `relationFromFields` and `isList` are `undefined` on EVERY
 * relation field under Prisma 7, so a DMMF closure returns the seeds unchanged
 * whatever it is asked.
 *
 * `tests/integration/reset-database-clears-the-exchange.test.ts` is the first
 * thing that ever EXECUTED this function with an assertion about what it
 * clears, and it pins all three states: listed, cascaded-into, and surviving.
 */
export async function resetDatabase(prisma: PrismaClient): Promise<void> {
    // This list is deliberately NOT exhaustive — `Tenant`, `User` and the
    // rest of the fixture scaffolding survive a reset, and several
    // integration suites depend on that. It is the set of per-test
    // content tables, and it is hand-maintained.
    //
    // It rotted for months without a symptom. Until GRC teardown phase 3
    // it still named `Membership` (never a model in this schema — it is
    // `TenantMembership`), `Risk` (removed by the risk uproot), and 18
    // GRC tables. Every one of those hit the `catch` below, which
    // swallowed the error, so the list got shorter in effect while
    // staying long on the page: a test whose rows were never truncated
    // simply saw leftovers from the previous test and, most of the time,
    // did not care.
    //
    // Hence the throw. An unknown table is now a loud failure naming the
    // entry, not a silent no-op — the whole point of a reset helper is
    // that "it ran" and "it worked" are the same statement.
    // The list has now been wrong in BOTH directions, and the second one cost a
    // day's debugging — #2930. The exchange shipped after this list was
    // written and nobody added its three tables, so a reused base database
    // accumulated them: measured 2026-11-09, 31 `ExchangeListing`, 17
    // `ExchangeThread` and 14 `ExchangeMessage` rows sitting in
    // `agri_saas_test_c1a111b87`.
    //
    // That is harmless for a suite asserting on its OWN rows, and not harmless
    // for one asserting on an AGGREGATE over a shared population:
    // `market-prices-pull` seeds three listings at 200/220/240, asserts a
    // published median of 220, and got 215.38 — because `runMarketPricesPull`
    // reads EVERY ACTIVE listing for the commodity and 31 of somebody else's
    // were there. 6 of 8 failed, with nothing wrong in the code. Deleting the
    // rows: 8 of 8.
    //
    // CI never sees it (a fresh database per run), and the per-worker clones
    // are `CREATE DATABASE … TEMPLATE <base>`, so litter in the base is copied
    // into every worker on every run. It bites only on a reused database,
    // which is every developer machine.
    //
    // Children first, though `CASCADE` makes the order moot today. They are
    // listed individually rather than relying on the FK cascade from
    // `ExchangeListing`, so a future schema change that drops that FK does not
    // silently stop clearing two of the three.
    const tables = [
        'AuditLog', 'TaskLink', 'TaskComment', 'TaskWatcher', 'Task',
        'EvidenceReview', 'Evidence', 'FileRecord', 'Asset',
        'ExchangeMessage', 'ExchangeThread', 'ExchangeListing',
    ];

    // Use raw SQL for speed — TRUNCATE CASCADE handles FK constraints
    for (const table of tables) {
        try {
            await prisma.$executeRawUnsafe(`TRUNCATE TABLE "${table}" CASCADE`);
        } catch (err) {
            throw new Error(
                `resetDatabase: TRUNCATE "${table}" failed — is it still a model? ` +
                    `Remove it from the list in tests/helpers/db.ts if it was dropped. ` +
                    `Cause: ${(err as Error).message}`,
            );
        }
    }
}

/**
 * Disconnect the singleton test client.
 */
export async function disconnectTestClient(): Promise<void> {
    if (_client) {
        await _client.$disconnect();
        _client = null;
    }
}

/**
 * Hard-delete tenants a fixture created, OWNER memberships included (#1432).
 *
 * ## Why a helper rather than three `deleteMany` calls
 *
 * A tenant with an active OWNER **cannot** be hard-deleted, by design.
 * `tenant_membership_last_owner_guard` (migration
 * `20260424220000_epic1_last_owner_trigger`) is `BEFORE UPDATE OR DELETE`, so
 * the OWNER row can be neither demoted, deactivated, nor removed:
 *
 *     LAST_OWNER_GUARD: tenant cmuzt… would have zero active OWNERs
 *
 * and `TenantMembership.tenantId` is not `ON DELETE CASCADE`, so the tenant
 * delete then fails on the FK too. That is the trigger working — production
 * soft-deletes tenants, and `last-owner-guard.test.ts` asserts this exact
 * refusal.
 *
 * Fixtures are the one legitimate exception: they are rows nobody should keep,
 * in a database that exists to be thrown away.
 *
 * ## `SET LOCAL session_replication_role`
 *
 * Transaction-scoped, so it cannot leak into another test the way
 * `ALTER TABLE … DISABLE TRIGGER` would, and it takes no DDL lock. Measured on
 * the test container: with it set, deleting four memberships including the
 * OWNER succeeds; without it the first row is refused.
 *
 * It needs superuser, which the test role has (`test`, `usesuper = true`) and
 * which `app_user` deliberately does not — so this cannot be reached from
 * application code even by accident.
 *
 * ## It VERIFIES, and that is the point
 *
 * The teardown this replaces was three `deleteMany(…).catch(() => {})` calls.
 * Every one failed and every one was swallowed, so a teardown that removed
 * nothing was indistinguishable from one that worked: **18 leaked tenants
 * across 6 runs** when measured, and the suite green throughout. Same shape as
 * `resetDatabase`'s rotted table list above.
 *
 * So this counts what is left and throws. A teardown that cannot clean up must
 * say so rather than leave the next reader to find it in `psql`.
 */
export async function hardDeleteTenants(
    prisma: PrismaClient,
    tenantIds: readonly string[],
): Promise<void> {
    if (tenantIds.length === 0) return;

    // The same guard every destructive helper here runs. A function whose job
    // is to switch OFF an integrity trigger must not be pointable at a
    // database it does not own.
    assertIsTestDatabase(getTestDatabaseUrl(), 'hardDeleteTenants');

    const ids = [...tenantIds];
    await prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = 'replica'`);
        await tx.$executeRawUnsafe(
            `DELETE FROM "TenantMembership" WHERE "tenantId" = ANY($1::text[])`,
            ids,
        );
        await tx.$executeRawUnsafe(
            `DELETE FROM "TenantOnboarding" WHERE "tenantId" = ANY($1::text[])`,
            ids,
        );
        await tx.$executeRawUnsafe(`DELETE FROM "Tenant" WHERE id = ANY($1::text[])`, ids);
    });

    const left = await prisma.tenant.count({ where: { id: { in: ids } } });
    if (left > 0) {
        throw new Error(
            `hardDeleteTenants: ${left} of ${ids.length} tenant(s) survived teardown.\n` +
                `This used to be swallowed by \`.catch(() => {})\`, which is how #1432 ` +
                `leaked 18 tenants across 6 runs while the suite reported green.\n` +
                `If a new FK now references Tenant, add it to this helper — do not ` +
                `re-add the catch.`,
        );
    }
}

/**
 * Hard-delete organizations a fixture created, and whatever still points at
 * them (#1432).
 *
 * `organization.delete()` in a teardown fails on a foreign key the moment the
 * suite has done anything — `OrgAuditLog` alone is enough, and an org-members
 * test writes one by design. That failure was swallowed too, so six
 * organizations leaked alongside the eighteen tenants.
 *
 * ## The dependent tables are DERIVED, not listed
 *
 * `resetDatabase` above is the cautionary tale: a hand-maintained table list
 * that rotted for months behind a `catch`, still naming `Membership` (never a
 * model here), `Risk` (uprooted) and 18 GRC tables. A list is wrong the moment
 * the schema moves and nothing says so.
 *
 * So this asks the catalogue which tables reference `Organization` and clears
 * those. Add an FK tomorrow and this handles it with no edit — which is the
 * only way a teardown helper stays true to a schema it does not control.
 *
 * Tables already emptied by `hardDeleteTenants` (`Tenant`,
 * `TenantMembership.provisionedByOrgId`) are harmless to re-clear: the delete
 * matches nothing.
 *
 * ## Audit rows
 *
 * `OrgAuditLog` is hash-chained and immutable by design, and this deletes it.
 * That is correct HERE and nowhere else: these are rows a fixture minted in a
 * database built to be dropped. Nothing in `src/` may do this, which is why
 * the helper lives in `tests/` behind `assertIsTestDatabase`.
 */
export async function hardDeleteOrganizations(
    prisma: PrismaClient,
    orgIds: readonly string[],
): Promise<void> {
    if (orgIds.length === 0) return;
    assertIsTestDatabase(getTestDatabaseUrl(), 'hardDeleteOrganizations');

    const ids = [...orgIds];
    const dependents = await prisma.$queryRawUnsafe<
        Array<{ table_name: string; column_name: string }>
    >(`
        SELECT tc.table_name, kcu.column_name
          FROM information_schema.table_constraints tc
          JOIN information_schema.key_column_usage kcu
            ON kcu.constraint_name = tc.constraint_name
          JOIN information_schema.constraint_column_usage ccu
            ON ccu.constraint_name = tc.constraint_name
         WHERE tc.constraint_type = 'FOREIGN KEY'
           AND ccu.table_name = 'Organization'
           AND tc.table_name <> 'Organization'
    `);

    await prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = 'replica'`);
        for (const { table_name, column_name } of dependents) {
            // Identifiers come from the catalogue, not from a caller, so there
            // is nothing here a test could inject. Quoted because this schema
            // uses PascalCase table names.
            await tx.$executeRawUnsafe(
                `DELETE FROM "${table_name}" WHERE "${column_name}" = ANY($1::text[])`,
                ids,
            );
        }
        await tx.$executeRawUnsafe(`DELETE FROM "Organization" WHERE id = ANY($1::text[])`, ids);
    });

    const left = await prisma.organization.count({ where: { id: { in: ids } } });
    if (left > 0) {
        throw new Error(
            `hardDeleteOrganizations: ${left} of ${ids.length} organization(s) survived ` +
                `teardown, after clearing ${dependents.length} referencing table(s).\n` +
                `Do not re-add a \`.catch\` — that is how #1432 leaked 6 organizations ` +
                `across 6 runs with the suite green.`,
        );
    }
}
