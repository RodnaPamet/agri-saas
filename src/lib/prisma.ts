import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { env } from '@/env';
import { getAuditContext } from './audit-context';
import { redactSensitiveFields, extractChangedFields } from './audit-redact';
import { withSoftDeleteExtension } from './soft-delete';
import { withPiiEncryptionExtension } from './security/pii-middleware';
import { withEncryptionExtension } from './db/encryption-middleware';
import { withRlsTripwireExtension } from './db/rls-middleware';
import { PG_POOL_MAX } from './db/pool-config';
import { ACQUISITION_PROBE_ON, attachAcquisitionProbe } from './db/acquisition-probe';
import { logger as auditMiddlewareLogger } from '@/lib/observability/logger';
import { recordAuditWriteFailure } from '@/lib/observability/metrics';
// Imported DIRECTLY, not through `@/lib/audit` — seven unit suites mock that
// barrel with a partial factory and anything unlisted resolves to `undefined`
// (#1271). This module is pure and dependency-free.
import { shouldFailClosed } from './audit/fail-closed-entities';
/**
 * The chain writer, as a STATIC namespace import with the dereference deferred
 * to call time.
 *
 * This file and `audit/audit-writer.ts` are a runtime cycle: audit-writer does
 * `import * as prismaModule from '../prisma'` and reads `prismaModule.prisma`
 * inside a function, for exactly this reason. Its ARCHITECTURE NOTE records
 * why, having been bitten by `require('../prisma').prisma` returning
 * `undefined` in a production bundle.
 *
 * The same fix was never applied to THIS edge. `require('./audit/audit-writer')`
 * here returned a module whose `appendAuditEntry` was `undefined` in the
 * `next build --webpack` production bundle, so the audit extension threw
 * `s is not a function` on every audited write and #1269's catch logged and
 * swallowed it. Measured on green main `e1acca2c5`, one E2E shard: 275 failed
 * audit writes across 28 models and NOT ONE success. The extension writes the
 * SYSTEM-actor half of a hash-chained trail, and it was writing nothing.
 *
 * `import * as` gives a live namespace binding, and reading the property when
 * the handler runs happens long after both modules have evaluated — so the
 * cycle is never dereferenced at module-init time. Do not "simplify" this to a
 * named import (it would be dereferenced at init, inside the cycle) and do not
 * put it back to `require()`.
 */
import * as auditWriterModule from './audit/audit-writer';
// Static, exactly like the writer above and for the same reason, but WITHOUT
// the namespace indirection: `db/before-commit` imports only
// AsyncLocalStorage, the logger and the metrics recorder, so it reaches nothing
// that reaches this file and there is no cycle to defer around. After #1287
// this file resolves NOTHING dynamically -- that is the point.
import { enqueueAuditEntry } from './db/before-commit';

// ─── Write actions to intercept ───
const WRITE_ACTIONS = new Set([
    'create',
    'createMany',
    'update',
    'updateMany',
    'delete',
    'deleteMany',
    'upsert',
]);

// Actions that have before/after diff potential
const DIFF_ACTIONS = new Set(['update', 'upsert']);

// ─── Models to exclude from audit logging ───
const EXCLUDED_MODELS = new Set([
    'AuditLog', // Prevent infinite recursion
    // Written only by a device, at a rate the device sets. A chain row per post
    // would push every person off the audit screen (it shows the newest 100) and
    // take the farm's chain lock each time. The readings carry their own time
    // and stream, and setting a stream up or changing it is still audited.
    'DataStreamReading',
    // What a public register calls the company behind an ЕИК claim, kept for
    // Agrent's staff. Nobody at the farm wrote it, and the claim and its review
    // have audit entries of their own.
    'FarmClaimRegisterEntry',
]);

/**
 * Simple cuid-like ID generator for audit log entries.
 */

/**
 * Build diff JSON for update/upsert operations.
 *
 * Strategy (pragmatic):
 * - Extract changedFields from params.args.data keys
 * - Extract redacted "after" values from the operation result
 * - Optionally include "before" snapshot for single-record updates
 *   (only if we can fetch it cheaply via the where clause)
 *
 * LIMITATION: We do NOT fetch "before" from the DB because:
 * 1. It would add latency to every update
 * 2. The record might already be changed by the time we read it
 * 3. For multi-tenant RLS contexts, a separate query might fail
 * Instead we capture changedFields + after snapshot.
 *
 * `after` never holds the value of a column that is stored encrypted: this
 * handler sees PLAINTEXT (see `buildAuditExtension`), so those values are
 * replaced from the encryption manifests while `changedFields` keeps the name.
 */
function buildDiffJson(
    action: string,
    model: string,
    data: Record<string, unknown> | null | undefined,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- result is the raw Prisma return value; its shape is model-specific and unknown at the middleware layer
    result: any,
): Record<string, unknown> | null {
    if (!DIFF_ACTIONS.has(action) || !data) return null;

    const changedFields = extractChangedFields(data);
    if (changedFields.length === 0) return null;

    // Build redacted "after" snapshot from result, limited to changed fields
    const afterRaw: Record<string, unknown> = {};
    for (const field of changedFields) {
        if (result && field in result) {
            afterRaw[field] = result[field];
        }
    }

    const after = redactSensitiveFields(afterRaw, 0, model);

    return {
        changedFields,
        after,
    };
}

/**
 * Audit-trail extension factory.
 *
 * Returns a Prisma 7 client extension that intercepts every WRITE
 * action ($allModels.create/update/upsert/delete/createMany/
 * updateMany/deleteMany) and writes a hash-chained AuditLog row
 * AFTER the operation completes. Best-effort — never breaks the
 * original write if audit logging itself fails.
 *
 * This was a `$use` middleware in Prisma 5; `$use` was removed in
 * Prisma 7. The new shape composes via `client.$extends({ query })`
 * with per-action handlers.
 *
 * This extension runs OUTSIDE soft-delete, field encryption and PII
 * encryption. `$extends` makes the FIRST-declared query extension the
 * outermost one, so audit is called with the caller's own args and gets the
 * DECRYPTED result back. This said the opposite until 2026-12-22, and the
 * conclusion drawn from it — "values are already encrypted by the time audit
 * sees them" — was false. Two things follow: a delete is logged as the DELETE
 * the caller asked for, and `buildDiffJson` has to redact encrypted columns
 * itself.
 *
 * MUST only be wired in Node.js runtime (not Edge) — `appendAuditEntry`
 * pulls in heavy server deps. The wiring at module bottom guards
 * with `typeof EdgeRuntime === 'undefined'`.
 */
function buildAuditExtension() {
    // Per-action wrapper — same shape for create/update/upsert/delete/etc.
    // The Prisma 7 query extension API has separate handlers for each
    // operation; we factor the common audit logic into one function.
    const handle = async ({
        model,
        operation,
        args,
        query,
    }: {
        model: string;
        operation: string;
        args: Record<string, unknown>;
        query: (a: typeof args) => Promise<unknown>;
    }) => {
        // Fast-path non-write operations and excluded models. Reads
        // don't need audit; AuditLog itself must skip to avoid an
        // infinite write loop.
        if (!WRITE_ACTIONS.has(operation)) {
            return query(args);
        }
        if (EXCLUDED_MODELS.has(model)) {
            return query(args);
        }

        // ⚠️ Capture audit context BEFORE running the query —
        // Prisma's underlying execution may detach from the AsyncLocalStorage
        // chain.
        const ctx = getAuditContext();
        const tenantId = ctx?.tenantId;
        if (!tenantId) {
            return query(args);
        }

        const actorUserId = ctx?.actorUserId || null;
        const requestId = ctx?.requestId || null;
        const source = ctx?.source || 'api';

        // For upsert, the update payload is in args.update, not args.data.
        // `args` is typed as `object` by the Prisma query-extension API —
        // casting to a narrowed record shape is the correct probe pattern.
        const argsRecord = args as Record<string, unknown>;
        const updateData =
            operation === 'upsert'
                ? (argsRecord.update as Record<string, unknown> | null | undefined) ?? null
                : (argsRecord.data as Record<string, unknown> | null | undefined) ?? null;

        // Execute the original operation first — never block it
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- query() returns the Prisma result whose shape depends on the model/operation; narrowing it generically is impossible without generated overloads
        const result: any = await query(args);

        // Best-effort audit logging — never throw
        try {
            const action = operation.toUpperCase();

            // Extract record ID(s) from the result
            let entityId = 'unknown';
            let recordIds: { count: number } | null = null;

            if (
                operation === 'create' ||
                operation === 'update' ||
                operation === 'upsert' ||
                operation === 'delete'
            ) {
                entityId = result?.id || 'unknown';
            } else if (operation === 'createMany') {
                entityId = 'batch';
                recordIds = { count: result?.count ?? 0 };
            } else if (operation === 'updateMany' || operation === 'deleteMany') {
                entityId = 'batch';
                recordIds = { count: result?.count ?? 0 };
            }

            const metadataJson: Record<string, unknown> = { source };
            const argsWhere = argsRecord.where as Record<string, unknown> | null | undefined;
            if (
                argsWhere &&
                (operation === 'updateMany' || operation === 'deleteMany')
            ) {
                metadataJson.filterKeys = Object.keys(argsWhere);
            }

            const diffJson = buildDiffJson(operation, model, updateData, result);

            const detailsJson: Record<string, unknown> = {
                category: 'entity_lifecycle',
                entityName: model,
                operation: auditOperationFor(operation),
            };
            if (diffJson) {
                detailsJson.changedFields = diffJson.changedFields;
                detailsJson.after = diffJson.after;
            }
            detailsJson.summary = `${action} ${model}${entityId !== 'unknown' ? ` ${entityId}` : ''}`;

            const payload = {
                tenantId,
                userId: actorUserId,
                actorType: 'SYSTEM',
                entity: model,
                entityId,
                action,
                details: null,
                requestId,
                recordIds,
                metadataJson,
                diffJson,
                detailsJson,
            };

            // #1223 — prefer the CALLER's open transaction.
            //
            // This handler is given `model`, `operation`, `args` and `query` —
            // never the transaction client — so it cannot write on the open
            // transaction itself. It queues instead, and the helpers in
            // `db-context.ts` that DO hold `tx` drain the queue before COMMIT.
            // That removes the second pool connection this write needed, which
            // is what lost the row at `PG_POOL_MAX`: measured 12 writes, 11
            // audit rows, every one of them this path.
            //
            // `enqueueAuditEntry` returns false when there is no open queue — a
            // Prisma write outside `withTenantDb` / `runInTenantContext` is
            // legitimate (jobs, scripts, the staging seed) and must still be
            // audited, so that case falls back to the writer's own
            // transaction exactly as before.
            // The writer is resolved HERE and handed to the queue, never
            // re-resolved inside it. `prisma.ts -> ./audit/audit-writer` is the
            // proven edge of the cycle: this extension used it for every
            // audited write before the queue existed, and the no-scope fallback
            // below still does. Resolving the same module from inside
            // `db/before-commit.ts` crosses the cycle the other way, and the
            // production webpack build returned it WITHOUT the export — `e is
            // not a function`, 274 lost rows in one E2E shard, tenant creation
            // and invite creation both 500ing on the fail-closed tier, and
            // every unit test green. Keep the resolution on this side.
            // Both bindings are STATIC imports now (see the top of this file).
            // The writer is handed to the queue rather than re-resolved inside
            // it, so there is exactly one place that names the module and the
            // drain cannot disagree with this fallback about which writer it
            // got. The namespace deref happens HERE, at call time, which is
            // what keeps the cycle undereferenced at module-init.
            const queued = enqueueAuditEntry({
                input: payload,
                failClosed: shouldFailClosed(model),
                model,
                operation,
                write: auditWriterModule.appendAuditEntry,
            });
            if (!queued) {
                await auditWriterModule.appendAuditEntry(payload);
            }
        } catch (auditError) {
            // #1223 — the business write has ALREADY COMMITTED by the time we
            // get here (`query(args)` resolved above), so this catch is what
            // keeps an audit-subsystem failure from taking a succeeded write
            // down with it. That contract is deliberate and it stays. What
            // changes is that the gap is no longer INVISIBLE.
            //
            // This used to log only under `NODE_ENV === 'development'`, which
            // meant that in PRODUCTION a lost hash-chained audit row produced
            // no log, no metric, no error and no trace. Measured at
            // `PG_POOL_MAX` concurrency: 12 writes committed, 0 audit rows,
            // 0 rejections — the trail had a hole and nothing said so. A
            // silent gap in a hash-chained trail is worse than a loud one,
            // because the chain's whole value is that gaps are detectable.
            //
            // NOTHING in here may throw. A failure to REPORT the lost row must
            // not become a failure of a write that already succeeded — that
            // would turn an observability change into a behaviour change,
            // which is the one thing this must not do. Each reporter is
            // guarded separately so a broken logger does not also cost the
            // metric.
            //
            // Scope note: `action` and `entityId` are declared INSIDE the try
            // and are not available here; `operation` is a handler parameter,
            // so the verb is still recoverable. `diffJson.after` holds the
            // changed row and `metadataJson` is caller-supplied, so neither
            // goes into a log line.
            try {
                auditMiddlewareLogger.error('audit.write_failed', {
                    component: 'audit-middleware',
                    tenantId,
                    requestId,
                    model,
                    operation,
                    error:
                        auditError instanceof Error
                            ? auditError.message
                            : String(auditError),
                });
            } catch {
                // A broken logger must not break a committed write.
            }
            try {
                recordAuditWriteFailure({ model, action: operation.toUpperCase() });
            } catch {
                // A broken meter must not break a committed write.
            }
        }

        return result;
    };

    return {
        name: 'audit-middleware',
        query: {
            $allModels: {
                async create({ model, operation, args, query }: { model: string; operation: string; args: Record<string, unknown>; query: (a: typeof args) => Promise<unknown> }) {
                    return handle({ model, operation, args, query });
                },
                async createMany({ model, operation, args, query }: { model: string; operation: string; args: Record<string, unknown>; query: (a: typeof args) => Promise<unknown> }) {
                    return handle({ model, operation, args, query });
                },
                async update({ model, operation, args, query }: { model: string; operation: string; args: Record<string, unknown>; query: (a: typeof args) => Promise<unknown> }) {
                    return handle({ model, operation, args, query });
                },
                async updateMany({ model, operation, args, query }: { model: string; operation: string; args: Record<string, unknown>; query: (a: typeof args) => Promise<unknown> }) {
                    return handle({ model, operation, args, query });
                },
                async upsert({ model, operation, args, query }: { model: string; operation: string; args: Record<string, unknown>; query: (a: typeof args) => Promise<unknown> }) {
                    return handle({ model, operation, args, query });
                },
                async delete({ model, operation, args, query }: { model: string; operation: string; args: Record<string, unknown>; query: (a: typeof args) => Promise<unknown> }) {
                    return handle({ model, operation, args, query });
                },
                async deleteMany({ model, operation, args, query }: { model: string; operation: string; args: Record<string, unknown>; query: (a: typeof args) => Promise<unknown> }) {
                    return handle({ model, operation, args, query });
                },
            },
        },
    } as const;
}

// ─── Singleton ───
//
// Prisma 7 — `PrismaClient` requires an adapter for connections.
// The runtime adapter is `@prisma/adapter-pg` which speaks to
// Postgres directly. CLI tooling (prisma migrate / generate /
// studio) reads the URL via `prisma.config.ts` at the repo root.
//
// Middleware moved from `prisma.$use(...)` (removed in Prisma 7) to
// `client.$extends({ query: { ... } })`. Composition order is
// CALL order: the FIRST `.$extends(...)` is the OUTERMOST wrapper
// (intercepts the caller first) and the last is closest to the DB. This
// comment claimed the reverse until 2026-12-22; it is measured by
// `tests/integration/audit-rows-carry-no-protected-values.test.ts`.
//
//     baseClient
//       .$extends(audit)           // outermost — plaintext args + results
//       .$extends(softDelete)      // delete → update transform
//       .$extends(fieldEncryption)
//       .$extends(piiEncryption)
//       .$extends(rlsTripwire)     // innermost — closest to the DB
//
// The Epic A.1 RLS tripwire and Epic B field-level encryption work
// on per-transaction clients inside `runInTenantContext` (in
// `src/lib/db/rls-middleware.ts` + `src/lib/db/encryption-middleware.ts`)
// — they re-extend the inner transactional client, NOT this
// singleton.

type ExtendedClient = ReturnType<typeof buildClient>;

function buildClient(): PrismaClient {
    // `??  ''` is load-bearing for build-time analysis. Next 16's
    // "Collecting page data" phase imports every route module to
    // discover route metadata, which transitively loads this module.
    // In that environment `SKIP_ENV_VALIDATION=1` is set but
    // `DATABASE_URL` is often unset — passing `undefined` to
    // `PrismaPg`'s `connectionString` throws ("p is not a function"
    // in the minified chunk) and the whole route fails to collect.
    // Falling back to an empty string lets module load succeed; the
    // first real query will surface the missing-URL error at request
    // time, not module-import time.
    const adapter = new PrismaPg({
        connectionString: env.DATABASE_URL ?? '',
        // EXPLICIT, because the alternative was `pg`'s default of 10 — a
        // ceiling nobody chose and no file records. `connection_limit` in the
        // URL would not do it: with a driver adapter the pool is `pg`'s and
        // that parameter is read by nobody. The derivation (pgbouncer's 25
        // transaction-mode server connections, two pooled containers, one slot
        // reserved) lives in `./db/pool-config` and is re-checked against
        // `deploy/docker-compose.vm.yml` by a guard.
        max: PG_POOL_MAX,
    });

    // The DEFAULT path is unchanged — `new PrismaClient({ adapter })`, no
    // `log:`, no listener. Prisma emits query events only when asked, and
    // asking has a cost, so the probe's `log:` is added ONLY when its
    // environment variable is set (#2381). See ./db/acquisition-probe.
    if (!ACQUISITION_PROBE_ON) return new PrismaClient({ adapter });

    const probed = new PrismaClient({
        adapter,
        log: [{ emit: 'event', level: 'query' }],
    });
    // Asserted rather than assumed: with `log:` set and nothing attached, the
    // events are emitted and dropped — all of the cost, none of the
    // measurement, and an empty output file that reads as 'no queries'.
    if (!attachAcquisitionProbe(probed)) {
        throw new Error(
            'ACQUISITION_PROBE_ON is true but attachAcquisitionProbe declined. '
                + 'The client would emit query events nobody reads.',
        );
    }
    return probed;
}

function buildExtended() {
    const base = buildClient();
    if (typeof EdgeRuntime !== 'undefined') {
        // Edge Runtime — extensions either don't bundle or import
        // server-only deps (audit-writer pulls in node:crypto). Ship
        // the bare client; reads/writes won't have audit/PII logic
        // but Edge code paths don't perform writes that need them.
        return base as unknown as ReturnType<typeof base.$extends>;
    }
    // `withRlsTripwireExtension` is now imported statically at the
    // top of this file. The "circular import" comment that lived
    // here previously was only theoretical — `rls-middleware.ts`
    // only references `@/lib/prisma` from inside a function body
    // (`getPrismaClient()` for `runWithoutRls`), so there is no
    // module-init cycle. Turbopack's production bundle didn't
    // resolve the dynamic `require('./db/rls-middleware')` correctly
    // during Next 16's "Collecting page data" phase ("p is not a
    // function") which made the static form load-bearing.
    //
    // Composition order, outermost (sees the caller first) to innermost:
    //   audit → soft-delete → field-encryption → PII → RLS-tripwire
    // The nesting below reads the other way round, and that is the trap:
    // `$extends` runs the FIRST-declared query extension first. What each
    // position buys:
    //   • audit gets the caller's plaintext args and the decrypted result, so
    //     it redacts encrypted columns itself (`buildDiffJson`);
    //   • field-encryption runs after soft-delete, on whatever write is left;
    //   • field-encryption and PII cover disjoint models, so their order
    //     relative to each other does not matter;
    //   • the tripwire only observes.
    // Do not reverse the chain to "hide" plaintext from audit: audit would
    // then store ciphertext snapshots, which are no use to a reader either.
    return withRlsTripwireExtension(
        withPiiEncryptionExtension(
            withEncryptionExtension(
                withSoftDeleteExtension(
                    base.$extends(buildAuditExtension()),
                ),
            ),
        ),
    );
}

const globalForPrisma = globalThis as unknown as {
    prisma?: ExtendedClient;
};


/**
 * The audit vocabulary for a Prisma action — #2109.
 *
 * This was `action.toLowerCase()`, which put PRISMA METHOD NAMES into a field
 * the canonical schema declares as past-tense verbs. Measured on production:
 * 991 of 1,203 rows failed `AuditDetailsSchema` on this one field alone —
 * `upsert` (654), `createmany` (88), `updatemany` (82), `create` (72),
 * `update` (53), `deletemany` (42). The two halves of the system disagreed
 * about a vocabulary, not a structure.
 *
 * The batch verbs collapse to the singular past tense on purpose. Batch-ness
 * is already on the entry twice — `entityId` is the literal `'batch'` and
 * `metadataJson.recordIds.count` carries the number — so a `createdmany` verb
 * would be a third spelling of the same fact, and one the schema would then
 * have to carry for ever.
 *
 * `upsert` keeps its own verb rather than flattening to `updated`, per the
 * owner's ruling: an audit row asserting `updated` about a row the upsert
 * CREATED is worse than one saying `upserted`.
 */
function auditOperationFor(action: string): string {
    switch (action) {
        case 'create':
        case 'createMany':
            return 'created';
        case 'update':
        case 'updateMany':
            return 'updated';
        case 'delete':
        case 'deleteMany':
            return 'deleted';
        case 'upsert':
            return 'upserted';
        default:
            // An action this map does not know. Returned lowercased, which is
            // the OLD behaviour and therefore fails the schema loudly rather
            // than inventing a verb — the right direction once `logEvent`
            // enforces, because a new Prisma action should be a decision here
            // and not a silent pass.
            return action.toLowerCase();
    }
}

export const prisma = (globalForPrisma.prisma ?? buildExtended()) as ExtendedClient;

if (env.NODE_ENV !== 'production') globalForPrisma.prisma = prisma;

// Diagnostic — log once per process that the extended client is
// constructed. Pairs with the per-invocation logging inside
// pii-middleware.ts to distinguish:
//   • both seen           → extension works
//   • constructed, no inv. → adapter is on a different prisma instance
//   • no constructed log  → Edge Runtime path skipped extension wiring
if (typeof EdgeRuntime === 'undefined') {
    auditMiddlewareLogger.info('pii.middleware_registered', {
        component: 'pii-middleware',
        runtime: 'node',
        nodeEnv: env.NODE_ENV,
    });
}

/**
 * Explicit global export for admin operations / scripts that need
 * to bypass RLS by running without a tenant context.
 */
export function getPrisma() {
    return prisma;
}

export { withTenantDb } from './db-context';

export default prisma;
