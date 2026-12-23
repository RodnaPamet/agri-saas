import { PrismaTx } from '@/lib/db-context';
import { RequestContext } from '../types';
import { appendAuditEntry } from '@/lib/audit';
// Imported DIRECTLY, not through `@/lib/audit`, and that is load-bearing:
// seven unit suites `jest.mock('@/lib/audit', …)` with a partial factory that
// supplies only `appendAuditEntry`, so anything else reached through that
// barrel resolves to `undefined` and throws
// "isFailClosedAuditEntity is not a function" at the first audited write.
// This module is pure and dependency-free, so a direct import is also the
// honest shape. Do not "tidy" it back to the barrel.
import { shouldFailClosed } from '@/lib/audit/fail-closed-entities';
import { reportLostAuditRow } from '@/lib/db/before-commit';
import { validateAuditDetailsJson, type AuditDetailsJson } from '../schemas/json-columns.schemas';
import { redactProtectedValues } from '@/lib/audit-redact';
import { shadowParseAuditDetails } from './audit-details-shadow';

export interface AuditEventPayload {
    action: string;
    entityType: string;
    entityId: string;
    details?: string;
    /**
     * Structured event payload — source of truth for machine-readable audit.
     *
     * Typed as `AuditDetailsJson` and NOT `Record<string, unknown>`, because
     * `validateAuditDetailsJson` below REFUSES a payload with no `category`
     * discriminator and `logEvent` is on the caller's transaction — so a
     * missing `category` is not a lint nit, it is a 400 (or, for a
     * fail-closed entity, an aborted business write). Ten live write paths
     * shipped without one: «Документи» upload / settings / purge, the Drive
     * copy and requeue, four automation-rule verbs and the SLA breach.
     *
     * The old type admitted every one of them. `.passthrough()` on the schema
     * is what keeps this usable — a bespoke domain payload may still carry
     * whatever fields it likes alongside the discriminator, so the narrowing
     * costs call sites nothing except the field they were already required to
     * send.
     */
    detailsJson?: AuditDetailsJson;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    metadata?: Record<string, any>; // Must be safe/non-secret
}

/**
 * Centralized audit event writer.
 * Routes through appendAuditEntry() for hash-chained, per-tenant audit logging.
 *
 * The row is written on the CALLER's transaction (`db`), so it commits or
 * rolls back with the write it describes.
 *
 * Record WHICH fields changed, never the values of a field we store encrypted
 * (`ENCRYPTED_FIELDS`, the PII map) and never an email address: this table is
 * plaintext, immutable and survives an erasure.
 */
export async function logEvent(db: PrismaTx, ctx: RequestContext, payload: AuditEventPayload): Promise<void> {
    // #1223 — `db` was `_db` and discarded: every one of the 222 call sites
    // already hands this function the caller's transaction, and it opened its
    // own anyway. For compliance-critical entities the row now goes on the
    // caller's transaction, which removes the second pool connection and makes
    // the row atomic with the write it describes. Everything else keeps the
    // best-effort behaviour, because on the caller's transaction a tolerated
    // failure would abort it — see `fail-closed-entities.ts`.
    const failClosed = shouldFailClosed(payload.entityType);
    // A plain JSON copy, with the entity's encrypted fields redacted HERE as
    // well as in the writer: the copy is also concatenated into `details`
    // below, which the writer sees as one opaque string.
    const safeMetadata = payload.metadata
        ? redactProtectedValues(payload.entityType, JSON.parse(JSON.stringify(payload.metadata)))
        : undefined;

    // Build combined details for backward compat
    const standardContext = { requestId: ctx.requestId, ...safeMetadata };
    let combinedDetails = payload.details ? payload.details + '\n\n' : '';
    combinedDetails += `Context: ${JSON.stringify(standardContext)}`;

    // #2109 — report payloads the CANONICAL schema would refuse, and refuse
    // nothing. A statement rather than an expression inside the literal
    // below: the write path is `validateAuditDetailsJson`, the permissive one,
    // and nothing about that should be easy to misread.
    shadowParseAuditDetails(payload.detailsJson, payload.action, payload.entityType);

    const entry = {
            tenantId: ctx.tenantId,
            userId: ctx.userId,
            actorType: 'USER',
            entity: payload.entityType,
            entityId: payload.entityId,
            action: payload.action,
            details: combinedDetails,
            detailsJson: validateAuditDetailsJson(payload.detailsJson),
            requestId: ctx.requestId,
            metadataJson: safeMetadata,
    };

    // #1223 — EVERY entry now goes on the caller's transaction; only the cost
    // of a failure differs.
    //
    // FAIL-CLOSED: the error propagates and the caller's write aborts. That is
    // the point of the tier.
    //
    // BEST-EFFORT: the writer rolls the insert back to a SAVEPOINT, so the
    // transaction is usable, and the error is swallowed HERE after being
    // reported. That is a real behaviour change worth naming: before #1223 an
    // explicit `logEvent` failure propagated and failed the usecase, despite
    // the documented "best-effort, never breaks the original write" contract.
    // It now honours it — and the gap is visible, which is what #1269 added.
    // A caller that hands over the GLOBAL client rather than a transaction
    // (A5, 2026-12-22: the advisor's refusal audit, the session and MFA
    // routes, the key rotations) has no transaction to share. On it the
    // best-effort SAVEPOINT failed with 25P01 ("SAVEPOINT can only be used in
    // transaction blocks") and was swallowed, so every such row was lost, and
    // a fail-closed row lost the chain's advisory lock the moment its own
    // statement ended. An interactive transaction client carries no
    // `$transaction` of its own, so its presence says which one we were given:
    // the global client gets the writer's own transaction, as before #1223.
    const onCallerTransaction = !('$transaction' in (db as object));
    try {
        await appendAuditEntry(
            entry,
            db as never,
            onCallerTransaction ? { onCallerTransaction: true, isolateFailure: !failClosed } : undefined,
        );
    } catch (err) {
        if (failClosed) throw err;
        reportLostAuditRow({
            tenantId: ctx.tenantId,
            requestId: ctx.requestId,
            model: payload.entityType,
            operation: payload.action,
            error: err,
            stage: 'log-event-best-effort',
        });
    }
}
