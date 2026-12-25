import { PrismaTx } from '@/lib/db-context';
import { RequestContext } from '../types';
import { appendAuditEntry, type AppendAuditInput } from '@/lib/audit';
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

/** The chain entry for one event. Throws when `detailsJson` has no `category`. */
function toAuditEntry(ctx: RequestContext, payload: AuditEventPayload): AppendAuditInput {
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

    return {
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
}

/**
 * Centralized audit event writer.
 * Routes through appendAuditEntry() for hash-chained, per-tenant audit logging.
 *
 * The row is written on the CALLER's transaction (`db`), so it commits or
 * rolls back with the write it describes. A caller with NO transaction uses
 * {@link logEventStandalone}; never pass the global client here. Nothing can
 * tell the two apart at run time (Prisma 7.10 leaves `$transaction` on a
 * transaction client, and the test for it that stood here was always true), so
 * `log-event-takes-a-transaction` reads the call sites instead.
 *
 * Record WHICH fields changed, never the values of a field we store encrypted
 * (`ENCRYPTED_FIELDS`, the PII map) and never an email address: this table is
 * plaintext, immutable and survives an erasure.
 */
export async function logEvent(db: PrismaTx, ctx: RequestContext, payload: AuditEventPayload): Promise<void> {
    // #1223 — EVERY entry goes on the caller's transaction, which removes the
    // second pool connection; only the cost of a failure differs.
    //
    // FAIL-CLOSED: the error propagates and Postgres has aborted the caller's
    // transaction, so its write cannot commit even if somebody above catches
    // the error. That is the point of the tier — see `fail-closed-entities.ts`.
    //
    // BEST-EFFORT: the writer rolls the insert back to a SAVEPOINT, so the
    // transaction is usable, and the error is swallowed HERE after being
    // reported (#1269).
    const failClosed = shouldFailClosed(payload.entityType);
    const entry = toAuditEntry(ctx, payload);
    try {
        await appendAuditEntry(entry, db as never, { onCallerTransaction: true, isolateFailure: !failClosed });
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

/**
 * {@link logEvent} for a caller with no transaction to share: the advisor's
 * refusal audit, the session and MFA paths, the key rotations. The row gets a
 * transaction of its own, which the chain's lock needs.
 *
 * What it describes has already happened, so there is nothing left to abort
 * and a lost row is REPORTED at both tiers. A fail-closed entity still throws
 * after that; every such caller has a committed act behind it and ignores the
 * error, which used to leave a revoked session or a failed MFA code with no
 * audit row and no sign of it.
 */
export async function logEventStandalone(ctx: RequestContext, payload: AuditEventPayload): Promise<void> {
    try {
        await appendAuditEntry(toAuditEntry(ctx, payload));
    } catch (err) {
        reportLostAuditRow({
            tenantId: ctx.tenantId,
            requestId: ctx.requestId,
            model: payload.entityType,
            operation: payload.action,
            error: err,
            stage: 'log-event-standalone',
        });
        if (shouldFailClosed(payload.entityType)) throw err;
    }
}
