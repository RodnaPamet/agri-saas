/**
 * Append-only, hash-chained writer for `PlatformAuditLog`. P1.9.
 *
 * Generalised from `org-audit-writer.ts`: same five-step flow, same
 * advisory-lock-then-timestamp ordering, same raw INSERT. The chain key is
 * `scope` rather than `organizationId`.
 *
 * Flow:
 *   1. Open a transaction
 *   2. Acquire the per-SCOPE advisory lock (namespaced `platform:<scope>`)
 *   3. Timestamp AFTER the lock, so concurrent appends to one scope serialise
 *      with strictly-monotonic `occurredAt`
 *   4. Read the latest `entryHash` for that scope
 *   5. Compute `entryHash` over the canonical payload INCLUDING `previousHash`,
 *      and INSERT
 *
 * Steps 3 and 4 are the subtle ones and live in `chain-order.ts`, shared by the
 * three chains. Timestamping before the lock would let two appends take the
 * same `occurredAt`, and a tie broken by a random id is not insertion order:
 * the next writer could chain off the earlier of the two and fork the chain.
 * The lock alone does not prevent it either, since two appends can follow each
 * other inside one millisecond, so the timestamp is also bumped past the last
 * entry's.
 */
import { createHash } from 'crypto';
import { Prisma, PrismaClient, PlatformAuditAction } from '@prisma/client';
import * as prismaModule from '../prisma';
import { computePlatformEntryHash } from './platform-canonical-hash';
import { toCanonicalTimestamp, toStoredJson } from './canonical-hash';
import { inChainOrder, readChainTip } from './chain-order';

/**
 * Lazy getter for the default PrismaClient singleton.
 *
 * `import * as prismaModule` gives a live namespace binding, and reading
 * `prismaModule.prisma` inside the function defers the dereference to
 * call-time. Same reason as `org-audit-writer.ts` and `audit-writer.ts`: it
 * dodges Turbopack's unreliable production-build resolution of a dynamic
 * TS-module `require()`.
 */
function getDefaultPrisma(): PrismaClient {
    return prismaModule.prisma as unknown as PrismaClient;
}

/**
 * The scopes a platform entry may belong to.
 *
 * A closed set because `scope` is the CHAIN KEY. A typo would not fail — it
 * would silently start a second chain whose first entry has `previousHash:
 * null`, and that chain verifies perfectly while the history a reader meant to
 * inspect appears to have a gap. Adding a scope is a deliberate act; getting
 * one wrong should not be possible.
 */
export const PLATFORM_AUDIT_SCOPES = [
    'feature-flags',
    'key-rotation',
    // P5.9 (#1600) — platform moderation acting on an ACCOUNT: suspension and
    // its lifting. A third chain rather than entries on an existing one,
    // because `scope` IS the chain key and an operator reading "the history of
    // moderation actions" must not have key rotations interleaved into it.
    //
    // #1619 adds the moderation DECISIONS (acting on a notice, queueing a
    // statement) to this same scope, so the chain ends up carrying the whole
    // moderation history rather than two halves in two places.
    'moderation',
    // #3095 — corrections to and additions of the agro calendar's windows. Its
    // own chain: "who changed the published agronomy, and why" is one history,
    // and it must not interleave with moderation or key rotation.
    'agro-calendar',
    // #3463 — access keys: who generated and revoked which keys. Spending one
    // is recorded on the key row itself (who and when), not here.
    'access-keys',
    // P11.8 (#1202) — the national launch: opening it, and returning it to
    // cohort. Its own chain, because LAUNCH_OPENED's snapshot IS what the
    // rollback restores, and a reader of "what did the launch change" must not
    // have flag edits or key rotations interleaved into it.
    'launch',
    // #3741 — a person changing how they sign in. Its own chain: these are the
    // person's own acts, not the platform's, and must not interleave with
    // moderation, which also acts on accounts.
    'account',
    // Deleted farms erased for good. Its own chain: "which farms were erased,
    // and when" is one history, and the farm's own trail no longer exists.
    'farm-erasure',
] as const;
export type PlatformAuditScope = (typeof PLATFORM_AUDIT_SCOPES)[number];

export interface AppendPlatformAuditInput {
    scope: PlatformAuditScope;
    action: PlatformAuditAction;
    /** Usually null: these surfaces authenticate with a key, not a session. */
    actorUserId?: string | null;
    /** Defaults to PLATFORM_ADMIN. */
    actorType?: string;
    detailsJson?: unknown;
    requestId?: string | null;
    version?: number;
}

export interface AppendPlatformAuditResult {
    id: string;
    entryHash: string;
    previousHash: string | null;
    occurredAt: string;
}

function generateCuid(): string {
    const uuid = createHash('md5')
        .update(Date.now().toString() + Math.random().toString())
        .digest('hex');
    return 'c' + uuid.substring(0, 24);
}

/**
 * Append one entry to a scope's chain.
 *
 * Throws on an unknown scope rather than writing — see
 * `PLATFORM_AUDIT_SCOPES`. The throw is at the write boundary and not a
 * compile-time check alone, because a caller reaching this through an
 * `any`-shaped seam (a route body, a test double) would otherwise bypass the
 * type.
 *
 * On the CALLER's transaction, for a write whose record must commit or roll
 * back with it (erasing a farm). Everybody else uses
 * {@link appendPlatformAuditEntry}: this holds the scope's lock until the
 * caller commits, so call it last.
 */
export async function appendPlatformAuditEntryOnTx(
    tx: Prisma.TransactionClient,
    input: AppendPlatformAuditInput,
): Promise<AppendPlatformAuditResult> {
    if (!(PLATFORM_AUDIT_SCOPES as readonly string[]).includes(input.scope)) {
        throw new Error(
            `appendPlatformAuditEntry: unknown scope '${input.scope}'. ` +
                `Add it to PLATFORM_AUDIT_SCOPES — an unlisted scope starts a ` +
                `SECOND chain that verifies cleanly while the history you meant ` +
                `to append to looks untouched.`,
        );
    }

    const id = generateCuid();
    const actorType = input.actorType || 'PLATFORM_ADMIN';
    const version = input.version ?? 1;
    const actorUserId = input.actorUserId ?? null;
    // Hashed as it is stored — see `toStoredJson`.
    const detailsForHash: unknown = toStoredJson(input.detailsJson) ?? null;

    // 2. Per-SCOPE advisory lock. The `platform:` prefix namespaces against
    //    the `org:` locks and the bare tenant locks, so a scope named the
    //    same as a tenant id cannot collide with it.
    await tx.$executeRawUnsafe(
        `SELECT pg_advisory_xact_lock(hashtext($1))`,
        'platform:' + input.scope,
    );

    // 3-4. The last entry of THIS scope's chain, and a timestamp strictly
    //      later than it. After the lock — see the module docblock.
    const { previousHash, occurredAt } = await readChainTip(tx, 'platform', input.scope);

    // 5. Hash over the canonical payload, previousHash included.
    const entryHash = computePlatformEntryHash({
        scope: input.scope,
        actorType,
        actorUserId,
        action: input.action,
        occurredAt,
        detailsJson: detailsForHash,
        previousHash,
        version,
    });

    await tx.$executeRawUnsafe(
        `INSERT INTO "PlatformAuditLog" (
            "id", "scope", "actorUserId", "actorType",
            "action", "detailsJson", "requestId",
            "occurredAt", "entryHash", "previousHash", "version"
        ) VALUES (
            $1, $2, $3, $4,
            $5::"PlatformAuditAction", $6::jsonb, $7,
            $8::timestamp, $9, $10, $11
        )`,
        id,
        input.scope,
        actorUserId,
        actorType,
        input.action,
        JSON.stringify(detailsForHash),
        input.requestId ?? null,
        occurredAt,
        entryHash,
        previousHash,
        version,
    );

    return { id, entryHash, previousHash, occurredAt };
}

/** {@link appendPlatformAuditEntryOnTx} in a transaction of its own. */
export async function appendPlatformAuditEntry(
    input: AppendPlatformAuditInput,
    client?: PrismaClient,
): Promise<AppendPlatformAuditResult> {
    const db = client || getDefaultPrisma();
    return db.$transaction((tx) => appendPlatformAuditEntryOnTx(tx, input));
}

export interface PlatformChainVerdict {
    scope: string;
    entries: number;
    intact: boolean;
    /** The first entry whose stored hash disagrees with a recomputation. */
    brokenAt: { id: string; occurredAt: string; reason: string } | null;
}

/**
 * Recompute a scope's chain and report whether it is intact.
 *
 * Checks BOTH properties, because either alone is satisfiable by a forgery:
 *   - every entry's `entryHash` matches a recomputation of its own payload, and
 *   - every entry's `previousHash` equals the preceding entry's `entryHash`.
 *
 * Hash-only would pass a chain whose rows were reordered; link-only would pass
 * a chain whose contents were rewritten with consistent links.
 */
export async function verifyPlatformChain(
    scope: string,
    client?: PrismaClient,
): Promise<PlatformChainVerdict> {
    const db = client || getDefaultPrisma();
    const stored = await db.$queryRawUnsafe<
        Array<{
            id: string;
            scope: string;
            actorType: string;
            actorUserId: string | null;
            action: string;
            detailsJson: unknown;
            occurredAt: Date;
            entryHash: string;
            previousHash: string | null;
            version: number;
        }>
    >(
        `SELECT "id", "scope", "actorType", "actorUserId", "action"::text AS action,
                "detailsJson", "occurredAt", "entryHash", "previousHash", "version"
           FROM "PlatformAuditLog"
          WHERE "scope" = $1
          ORDER BY "occurredAt" ASC, "id" ASC`,
        scope,
    );
    const rows = inChainOrder(stored, (r) => toCanonicalTimestamp(r.occurredAt));

    let expectedPrevious: string | null = null;
    for (const row of rows) {
        const occurredAt = toCanonicalTimestamp(row.occurredAt);
        if (row.previousHash !== expectedPrevious) {
            return {
                scope,
                entries: rows.length,
                intact: false,
                brokenAt: {
                    id: row.id,
                    occurredAt,
                    reason: `previousHash is ${row.previousHash ?? 'null'}, expected ${expectedPrevious ?? 'null'}`,
                },
            };
        }
        const recomputed = computePlatformEntryHash({
            scope: row.scope,
            actorType: row.actorType,
            actorUserId: row.actorUserId,
            action: row.action,
            occurredAt,
            detailsJson: row.detailsJson ?? null,
            previousHash: row.previousHash,
            version: row.version,
        });
        if (recomputed !== row.entryHash) {
            return {
                scope,
                entries: rows.length,
                intact: false,
                brokenAt: {
                    id: row.id,
                    occurredAt,
                    reason: `entryHash does not match a recomputation of its own payload`,
                },
            };
        }
        expectedPrevious = row.entryHash;
    }

    return { scope, entries: rows.length, intact: true, brokenAt: null };
}
