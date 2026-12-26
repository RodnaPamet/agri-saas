/**
 * Audit Trail — Hash-Chained Writer
 *
 * Central function for appending audit entries with per-tenant hash chaining.
 *
 * ═══════════════════════════════════════════════════════════════════
 * CHAIN MODEL: Per-Tenant
 * ═══════════════════════════════════════════════════════════════════
 *
 * Each tenant has an independent hash chain:
 *   - First entry: previousHash = null
 *   - Subsequent:  previousHash = entryHash of the prior row (same tenant)
 *
 * CONCURRENCY: PostgreSQL advisory locks (per-tenant)
 *   - pg_advisory_xact_lock(hashtext(tenantId)) serializes appends per tenant
 *   - Automatically releases when the transaction commits/rolls back
 *   - Does NOT block inserts for other tenants
 *
 * HASH COMPUTATION: Application-side (Node.js)
 *   - Uses canonical-hash.ts: SHA-256 of deterministic JSON serialization
 *   - Computed INSIDE the advisory-locked transaction for consistency
 *
 * @module audit/audit-writer
 */
import { createHash } from 'crypto';
import { PrismaClient } from '@prisma/client';
import * as prismaModule from '../prisma';
import { redactProtectedValues } from '../audit-redact';
import { computeEntryHash, toStoredJson } from './canonical-hash';
import { inChainOrder, readChainTip } from './chain-order';

/**
 * Lazy getter for the default PrismaClient singleton.
 *
 * ARCHITECTURE NOTE: audit-writer.ts and prisma.ts form a cyclic
 * graph at runtime:
 *
 *   prisma.ts → import * as auditWriterModule from './audit/audit-writer'
 *   audit-writer.ts → import * as prismaModule from '../prisma'
 *
 * BOTH edges are static namespace imports with the dereference deferred to
 * call time, and that symmetry is deliberate. prisma.ts used the
 * `require()` form this note warns about below until it was found returning a
 * module with no `appendAuditEntry` under `next build --webpack` — 275 failed
 * audit writes and zero successes in one E2E shard. The note described the
 * cure for one edge for months while the other edge had the disease.
 *
 * The cycle is resolved by deferring the dereference of
 * `prismaModule.prisma` to function-call time. The static
 * `import * as` form gives us a live namespace binding; reading
 * `prismaModule.prisma` inside `getDefaultPrisma()` happens after
 * both modules have finished evaluating, so we always observe the
 * fully-constructed extended client.
 *
 * Why this changed: the previous form was
 * `require('../prisma').prisma` inside the function. That worked
 * under Webpack but Turbopack's production bundle resolves dynamic
 * TS-module `require()` unreliably — it returned `undefined`,
 * surfacing as "Cannot read properties of undefined (reading
 * '$transaction')" on the first audit write under prod. Static
 * import + deferred read fixes it without re-introducing the cycle
 * at module-init time.
 */
function getDefaultPrisma(): PrismaClient {
    return prismaModule.prisma as unknown as PrismaClient;
}

// ─── Types ──────────────────────────────────────────────────────────

/**
 * Input for appending a hash-chained audit entry.
 *
 * This covers both structured (new-style) and legacy audit write paths.
 * For structured entries, provide `detailsJson` with a valid category.
 * For legacy/middleware entries, provide `details` as free-form text.
 */
export interface AppendAuditInput {
    tenantId: string;
    userId: string | null;
    actorType?: string;           // defaults to 'USER'
    entity: string;               // e.g., 'Practice', 'Asset'
    entityId: string;             // e.g., 'ctrl-123' or 'batch'
    action: string;               // e.g., 'CONTROL_CREATED', 'UPDATE'

    // Content — at least one should be provided
    details?: string | null;      // Legacy free-text
    detailsJson?: unknown;        // Structured payload (AuditDetails)

    // Optional metadata
    requestId?: string | null;
    recordIds?: unknown;          // For *Many operations
    metadataJson?: unknown;       // Middleware context
    diffJson?: unknown;           // Update diffs

    // Hash chain version (default 1)
    version?: number;
}

/**
 * Result of a hash-chained audit append.
 */
export interface AppendAuditResult {
    id: string;
    entryHash: string;
    previousHash: string | null;
}

// ─── ID Generator ───────────────────────────────────────────────────

function generateCuid(): string {
    const uuid = createHash('md5').update(
        Date.now().toString() + Math.random().toString()
    ).digest('hex');
    return 'c' + uuid.substring(0, 24);
}

// ─── Core Writer ────────────────────────────────────────────────────

/**
 * Append a hash-chained audit entry within an advisory-locked transaction.
 *
 * This is the ONLY function that should insert into AuditLog. All other
 * audit write paths (logEvent, Prisma middleware, retention-purge,
 * evidence-maintenance) must route through this function.
 *
 * Flow:
 *   1. Open transaction
 *   2. Lock the actor's `User` row, then the per-tenant advisory lock (blocks
 *      other appends for same tenant)
 *   3. Fetch the last entry for this tenant, and a timestamp after it
 *   4. Compute entryHash = SHA-256(canonical(fields + previousHash))
 *   5. INSERT the row with previousHash + entryHash
 *   6. Commit (auto-releases advisory lock)
 *
 * @param input - Audit entry data
 * @returns The appended entry's id, entryHash, and previousHash
 */
/**
 * The subset of a Prisma client this writer needs.
 *
 * Structural on purpose: `PrismaTx` lives in `db-context.ts`, which imports
 * `@/lib/prisma`, which lazily requires THIS file (see the ARCHITECTURE NOTE
 * above). Importing the type would add an edge to a cycle that is already
 * documented as delicate, and the body only ever calls two raw methods.
 */
type AuditWriterClient = {
    $executeRawUnsafe(query: string, ...values: unknown[]): Promise<number>;
    $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
};

/**
 * Monotonic savepoint suffix. Module-scoped on purpose: it only has to be
 * unique WITHIN one transaction, and a process-wide counter is the cheapest
 * way to guarantee that without threading state through.
 */
let savepointSeq = 0;

/**
 * The last append queued on each caller transaction.
 *
 * Two appends started together on one transaction share its connection, so
 * their statements would interleave: both would read the same chain tip and
 * fork the chain, and releasing the first SAVEPOINT would destroy the second.
 * They run one after the other instead. Keyed by the client object, so an
 * entry goes with its transaction.
 */
const appendQueue = new WeakMap<object, Promise<unknown>>();

function afterEarlierAppends<T>(tx: object, append: () => Promise<T>): Promise<T> {
    const earlier = appendQueue.get(tx);
    // `earlier` is the settled-either-way promise below, so one caller's
    // failure is not thrown into the next.
    const run = earlier ? earlier.then(append) : append();
    appendQueue.set(tx, run.then(() => undefined, () => undefined));
    return run;
}

export async function appendAuditEntry(
    rawInput: AppendAuditInput,
    client?: PrismaClient | AuditWriterClient,
    opts?: { onCallerTransaction?: boolean; isolateFailure?: boolean },
): Promise<AppendAuditResult> {
    // Values of encrypted columns stop here, for every caller. BEFORE the hash
    // is computed, so the chain covers exactly what is stored, and before the
    // stream below, so a SIEM receives the same row. `details` is prose and is
    // the caller's to keep clean — see `redactProtectedValues`.
    //
    // Each payload becomes the JSON the row will store FIRST (`toStoredJson`).
    // Then the hash cannot cover a Date or a Decimal the row holds as text,
    // and the redaction, which walks plain objects only, reaches the inside of
    // anything that had a `toJSON`.
    const input: AppendAuditInput = {
        ...rawInput,
        detailsJson: redactProtectedValues(rawInput.entity, toStoredJson(rawInput.detailsJson)),
        metadataJson: redactProtectedValues(rawInput.entity, toStoredJson(rawInput.metadataJson)),
        diffJson: redactProtectedValues(rawInput.entity, toStoredJson(rawInput.diffJson)),
    };
    // A job runs as `system` or `system:<job>`, which names no `User` row, and
    // `AuditLog.userId` is a foreign key: stored as it is, the insert fails and
    // the row is lost (#3880). Rewritten HERE so every path is covered. The
    // job's name moves to `detailsJson`, which is hashed. A real id is a cuid
    // and cannot start this way.
    const systemActor = input.userId?.startsWith('system') ? input.userId : null;
    if (systemActor) input.userId = null;
    const id = generateCuid();
    const actorType = systemActor ? 'SYSTEM' : input.actorType || 'USER';
    const version = input.version ?? 1;
    // Capture the wall-clock timestamp here for the streamer payload.
    // The actual hash-chain `occurredAt` is recomputed inside the
    // transaction (after the advisory lock) — using a slightly earlier
    // timestamp for the streamed copy is acceptable; it only changes
    // the SIEM-visible "sent at" by milliseconds.
    const streamOccurredAt = new Date().toISOString();

    // Build the structured detailsJson for hashing.
    // If caller provides detailsJson, use it directly.
    // If only legacy details text is provided, wrap it in a custom payload.
    const details: unknown = input.detailsJson ?? {
        category: 'custom',
        legacyText: input.details || null,
    };
    const detailsForHash: unknown = systemActor ? { ...(details as object), systemActor } : details;

    const db = client || getDefaultPrisma();

    // #1223 — the chain append runs EITHER in its own transaction (the
    // best-effort default) OR directly on a transaction the caller already
    // holds. The second form is what removes the second pool connection, and
    // it is chosen EXPLICITLY by the caller rather than sniffed from the
    // client: Prisma 7.10 leaves `$transaction` on a transaction client too, so
    // neither its type nor its shape says which one this is.
    const appendChainEntry = async (tx: AuditWriterClient) => {
        // 0. The actor's `User` row, before the chain lock: the order the
        //    account erasure takes the two in (#3836). The INSERT's foreign key
        //    takes this same lock anyway, only later, so nothing waits here
        //    that did not wait there. See `db/user-row-lock.ts`.
        if (input.userId) {
            await tx.$executeRawUnsafe(
                `SELECT 1 FROM "User" WHERE "id" = $1 FOR KEY SHARE`,
                input.userId,
            );
        }

        // 1. Acquire per-tenant advisory lock
        //    hashtext() returns a 32-bit int from a string — perfect for advisory locks
        await tx.$executeRawUnsafe(
            `SELECT pg_advisory_xact_lock(hashtext($1))`,
            input.tenantId,
        );

        // 2. The entry to link to, and a timestamp later than it. After the
        //    lock, so concurrent appends each see the one before them.
        const { previousHash, occurredAt } = await readChainTip(tx, 'tenant', input.tenantId);

        // 3. Compute entry hash
        const entryHash = computeEntryHash({
            tenantId: input.tenantId,
            actorType,
            actorUserId: input.userId,
            eventType: input.action,
            entityType: input.entity,
            entityId: input.entityId,
            occurredAt,
            detailsJson: detailsForHash,
            previousHash,
            version,
        });

        // 4. INSERT with all fields including hash chain
        //    Uses the same canonical timestamp for createdAt as was used for hashing.
        //    We pass the ISO string directly (not a Date object) to avoid timezone
        //    conversion issues when the PG server timezone differs from UTC.
        await tx.$executeRawUnsafe(
            `INSERT INTO "AuditLog" (
                "id", "tenantId", "userId", "actorType",
                "entity", "entityId", "action",
                "details", "detailsJson",
                "requestId", "recordIds", "metadataJson", "diffJson",
                "previousHash", "entryHash", "version",
                "createdAt"
            ) VALUES (
                $1, $2, $3, $4,
                $5, $6, $7,
                $8, $9::jsonb,
                $10, $11::jsonb, $12::jsonb, $13::jsonb,
                $14, $15, $16,
                $17::timestamp
            )`,
            id,
            input.tenantId,
            input.userId,
            actorType,
            input.entity,
            input.entityId,
            input.action,
            input.details ?? null,
            JSON.stringify(detailsForHash),
            input.requestId ?? null,
            input.recordIds ? JSON.stringify(input.recordIds) : null,
            input.metadataJson ? JSON.stringify(input.metadataJson) : null,
            input.diffJson ? JSON.stringify(input.diffJson) : null,
            previousHash,
            entryHash,
            version,
            occurredAt,
        );

        return { id, entryHash, previousHash };
    };

    /**
     * Run the chain append on a transaction the CALLER owns.
     *
     * With `isolate`, the insert is wrapped in a SAVEPOINT. This is the only
     * way to tolerate a failure on somebody else's transaction: a failed
     * statement ABORTS a Postgres transaction, so catching the error and
     * carrying on leaves a transaction whose COMMIT silently becomes a
     * ROLLBACK — #1102/#1168 verbatim, and the reason this repo had no
     * savepoints until #1223.
     *
     * Note the advisory lock is NOT released by rolling back to a savepoint:
     * `pg_advisory_xact_lock` is held until the transaction ends. A failed
     * isolated append therefore still holds the per-tenant lock for the rest
     * of the caller's transaction, which is the same contention the
     * fail-closed path already accepted.
     *
     * Savepoint names are generated, because a name reused inside one
     * transaction silently releases the earlier savepoint of that name — and
     * nested audited writes are ordinary here.
     */
    const appendChainEntryOnCaller = async (
        tx: AuditWriterClient,
        isolate: boolean,
    ): Promise<AppendAuditResult> => {
        if (!isolate) return appendChainEntry(tx);
        const name = `audit_sp_${++savepointSeq}`;
        await tx.$executeRawUnsafe(`SAVEPOINT ${name}`);
        try {
            const r = await appendChainEntry(tx);
            await tx.$executeRawUnsafe(`RELEASE SAVEPOINT ${name}`);
            return r;
        } catch (err) {
            // Restore the transaction to a usable state, THEN rethrow so the
            // caller's own best-effort catch reports the gap (#1269's log and
            // counter). Swallowing here would make the loss invisible again.
            await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${name}`);
            throw err;
        }
    };

    const result = opts?.onCallerTransaction
        ? // On the CALLER's transaction: no second connection, and the advisory
          // lock is held for the rest of that transaction.
          //
          // `isolateFailure` decides what a failure costs. Without it a failure
          // aborts the caller's write — the fail-closed semantics the
          // compliance-critical entities are routed here for. With it the
          // insert runs inside a SAVEPOINT, so a failure is rolled back to that
          // point and the caller's transaction stays usable: best-effort
          // semantics WITHOUT the second pool connection that made the row
          // losable in the first place (#1223).
          await afterEarlierAppends(db, () =>
              appendChainEntryOnCaller(db as AuditWriterClient, opts?.isolateFailure === true),
          )
        : await (db as PrismaClient).$transaction(appendChainEntry);

    // Epic C.4 — best-effort outbound streaming. The audit row is
    // committed at this point when we opened our own transaction; on the
    // CALLER's transaction it is written but NOT yet committed, so a SIEM may
    // see an event whose transaction later rolls back. That is the accepted
    // cost of making the audit row atomic with the write it describes — and it
    // is the honest direction to fail in, since the alternative is a committed
    // write with no trail. A thrown error in the
    // streamer must not propagate. The streamer enqueues into a
    // per-tenant in-memory buffer and returns synchronously; HTTP
    // POSTs happen out-of-band on a 5s / 100-event flush.
    try {
        // Lazy import: the streamer pulls in node:crypto + a logger
        // chain; loading it here keeps the cold-start cost off the
        // happy path for tenants that don't use streaming.
        const { streamAuditEvent } = await import(
            '@/app-layer/events/audit-stream'
        );
        streamAuditEvent({
            id: result.id,
            entryHash: result.entryHash,
            previousHash: result.previousHash,
            tenantId: input.tenantId,
            userId: input.userId,
            actorType,
            entity: input.entity,
            entityId: input.entityId,
            action: input.action,
            // `details` is intentionally NOT forwarded — it can carry
            // human-readable PII. SIEMs consume `detailsJson`.
            detailsJson: input.detailsJson ? detailsForHash : null,
            metadataJson: input.metadataJson ?? null,
            requestId: input.requestId ?? null,
            occurredAt: streamOccurredAt,
        });
    } catch {
        // Streamer is fail-safe; this catch is belt-and-braces.
    }

    return result;
}

// ─── Chain Verification ─────────────────────────────────────────────

export interface ChainVerificationResult {
    tenantId: string;
    totalEntries: number;
    hashedEntries: number;
    unhashedEntries: number;
    valid: boolean;
    firstBreakAt?: number; // 0-indexed position of first chain break
    firstBreakId?: string;
}

/**
 * Verify the hash chain integrity for a given tenant.
 *
 * Reads all hashed audit entries in chronological order, recomputes
 * each entryHash, and checks that previousHash links match.
 *
 * @param tenantId - The tenant to verify
 * @returns Verification result with chain validity
 */
export async function verifyAuditChain(tenantId: string, client?: PrismaClient): Promise<ChainVerificationResult> {
    const db = client || getDefaultPrisma();

    const rows: Array<{
        id: string;
        tenantId: string;
        userId: string | null;
        actorType: string;
        entity: string;
        entityId: string;
        action: string;
        detailsJson: unknown;
        previousHash: string | null;
        entryHash: string | null;
        version: number;
        createdAtIso: string;
    }> = await db.$queryRawUnsafe(
        `SELECT "id", "tenantId", "userId", "actorType", "entity", "entityId",
                "action", "detailsJson", "previousHash", "entryHash", "version",
                to_char("createdAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAtIso"
         FROM "AuditLog"
         WHERE "tenantId" = $1
         ORDER BY "createdAt" ASC`,
        tenantId,
    );

    const totalEntries = rows.length;
    const hashedRows = inChainOrder(rows.filter(r => r.entryHash !== null), (r) => r.createdAtIso);
    const hashedEntries = hashedRows.length;
    const unhashedEntries = totalEntries - hashedEntries;

    // Verify the hashed subset
    let valid = true;
    let firstBreakAt: number | undefined;
    let firstBreakId: string | undefined;
    let expectedPreviousHash: string | null = null;

    for (let i = 0; i < hashedRows.length; i++) {
        const row = hashedRows[i];

        // Check previousHash linkage
        if (i === 0) {
            // First hashed entry: previousHash should be null (or the chain just started)
            // We accept whatever previousHash the first entry has
            expectedPreviousHash = null;
        }

        if (row.previousHash !== expectedPreviousHash) {
            // Check if this is the absolute first in the chain (previousHash = null is OK)
            if (!(i === 0 && row.previousHash === null)) {
                valid = false;
                firstBreakAt = i;
                firstBreakId = row.id;
                break;
            }
        }

        // Recompute entry hash and verify
        const detailsForHash = row.detailsJson;
        const recomputed = computeEntryHash({
            tenantId: row.tenantId,
            actorType: row.actorType,
            actorUserId: row.userId,
            eventType: row.action,
            entityType: row.entity,
            entityId: row.entityId,
            occurredAt: row.createdAtIso,
            detailsJson: detailsForHash,
            previousHash: row.previousHash,
            version: row.version,
        });

        if (recomputed !== row.entryHash) {
            valid = false;
            firstBreakAt = i;
            firstBreakId = row.id;
            break;
        }

        expectedPreviousHash = row.entryHash;
    }

    return {
        tenantId,
        totalEntries,
        hashedEntries,
        unhashedEntries,
        valid,
        firstBreakAt,
        firstBreakId,
    };
}
