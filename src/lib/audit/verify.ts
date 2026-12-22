/**
 * Audit Trail — Chain Verification
 *
 * Reusable verification logic for the per-tenant audit hash chain.
 * Recomputes hashes using the same canonical serialization as insertion,
 * validates previousHash linkage, and produces detailed diagnostics.
 *
 * IMPORTANT: This module NEVER mutates audit rows.
 *
 * Usage:
 *   import { verifyTenantChain, verifyAllTenants } from '@/lib/audit/verify';
 *   const report = await verifyTenantChain('tenant-123');
 *   const fullReport = await verifyAllTenants();
 *
 * @module audit/verify
 */
import { PrismaClient } from '@prisma/client';
import { prisma } from '../prisma';
import { computeEntryHash } from './canonical-hash';

// ─── Types ──────────────────────────────────────────────────────────

export type BreakType =
    | 'hash_mismatch'          // recomputed hash differs from stored entryHash
    | 'chain_discontinuity'    // previousHash doesn't match prior row's entryHash
    | 'missing_hash';          // entryHash is null on a row that should be hashed

export interface ChainBreak {
    /** 0-indexed position within the hashed rows */
    position: number;
    /** Row ID of the broken entry */
    rowId: string;
    /** Type of break detected */
    breakType: BreakType;
    /** Action field of the broken row */
    action: string;
    /** Entity of the broken row */
    entity: string;
    /** entityId of the broken row */
    entityId: string;
    /** Stored entryHash */
    storedHash: string | null;
    /** Recomputed entryHash (null for chain_discontinuity) */
    recomputedHash: string | null;
    /** Expected previousHash (from prior row) */
    expectedPreviousHash: string | null;
    /** Actual previousHash stored on this row */
    actualPreviousHash: string | null;
    /** When the entry was created */
    createdAt: string;
}

export interface TenantVerificationResult {
    tenantId: string;
    tenantName?: string;
    totalEntries: number;
    hashedEntries: number;
    unhashedEntries: number;
    valid: boolean;
    breaks: ChainBreak[];
    verifiedAt: string;
    durationMs: number;
}

export interface VerificationReport {
    allValid: boolean;
    tenantsVerified: number;
    tenantsWithBreaks: number;
    totalEntriesVerified: number;
    totalBreaks: number;
    results: TenantVerificationResult[];
    verifiedAt: string;
    durationMs: number;
}

export interface VerifyOptions {
    /** Only verify entries created at or after this time */
    from?: Date;
    /** Only verify entries created at or before this time */
    to?: Date;
    /** Maximum number of breaks to report per tenant before stopping */
    maxBreaks?: number;
    /** PrismaClient instance to use (default: global singleton) */
    client?: PrismaClient;
    /** Rows loaded at a time. A test lowers it; nothing else should need to. */
    batchSize?: number;
}

/**
 * Rows held in memory at once. The log only grows, and this runs in the web
 * process, so the walk must not cost more memory as a farm gets older.
 */
const DEFAULT_BATCH_SIZE = 2_000;

// ─── Raw Row Type ───────────────────────────────────────────────────

interface AuditRow {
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
    /** Cursor halves: the stored timestamp and the row's physical position. */
    cursorCreatedAt?: string;
    cursorTid?: string;
}

/**
 * Put entries that share a millisecond into chain order.
 *
 * No column records the order they were written in: `id` is random, and
 * Postgres may place a later row on an earlier page. The links record it. This
 * hides nothing: an entry that does not link comes out where it is found and
 * is reported by the caller as a break.
 */
function inLinkOrder(group: AuditRow[], expectedPreviousHash: string | null): AuditRow[] {
    if (group.length < 2) return group;
    const left = [...group];
    const ordered: AuditRow[] = [];
    let want = expectedPreviousHash;
    while (left.length > 0) {
        let next = left.findIndex((r) => r.entryHash !== null && r.previousHash === want);
        if (next === -1) {
            // Nothing continues the chain (a broken link, or the start of a
            // date-filtered window): begin at an entry no other one precedes.
            const hashes = new Set(left.map((r) => r.entryHash).filter((h) => h !== null));
            next = Math.max(0, left.findIndex((r) => r.entryHash !== null && !hashes.has(r.previousHash ?? '')));
        }
        const [row] = left.splice(next, 1);
        ordered.push(row);
        if (row.entryHash !== null) want = row.entryHash;
    }
    return ordered;
}

/** Consecutive rows that share a timestamp. */
function groupByTimestamp(rows: AuditRow[]): AuditRow[][] {
    const groups: AuditRow[][] = [];
    for (const row of rows) {
        const current = groups.at(-1);
        if (current && current[0].createdAtIso === row.createdAtIso) current.push(row);
        else groups.push([row]);
    }
    return groups;
}

// ─── Single Tenant Verification ─────────────────────────────────────

/**
 * Verify the hash chain for a single tenant.
 *
 * Reads the audit entries in chronological order, a batch at a time,
 * recomputes each hash using the same canonical serialization used during
 * insertion, and checks the previousHash linkage between consecutive entries,
 * across batches included.
 *
 * The cursor is `(createdAt, ctid)`: two entries can share a millisecond, so
 * `createdAt` alone would skip or repeat rows at a batch edge. It decides only
 * which rows a page holds. Entries sharing a millisecond are checked in the
 * order they LINK in ({@link inLinkOrder}), and a group cut by a page edge
 * waits for the rest of it.
 *
 * @param tenantId - Tenant to verify
 * @param opts - Optional filters and configuration
 * @returns Detailed verification result with break diagnostics
 */
export async function verifyTenantChain(
    tenantId: string,
    opts: VerifyOptions = {},
): Promise<TenantVerificationResult> {
    const startTime = Date.now();
    const db = opts.client || prisma;
    const maxBreaks = opts.maxBreaks ?? 10;
    const batchSize = opts.batchSize ?? DEFAULT_BATCH_SIZE;

    // Build WHERE clause with optional range filters
    const conditions = [`"tenantId" = $1`];
    const params: unknown[] = [tenantId];
    let paramIdx = 2;

    if (opts.from) {
        conditions.push(`"createdAt" >= $${paramIdx}`);
        params.push(opts.from);
        paramIdx++;
    }
    if (opts.to) {
        conditions.push(`"createdAt" <= $${paramIdx}`);
        params.push(opts.to);
        paramIdx++;
    }

    let totalEntries = 0;
    let hashedEntries = 0;
    const breaks: ChainBreak[] = [];

    let expectedPreviousHash: string | null = null;

    let position = 0;
    /** A group the last page may have cut short; checked with the next one. */
    let held: AuditRow[] = [];
    let cursor: { createdAt: string; tid: string } | null = null;

    /** The window's conditions, narrowed to what the cursor has not reached. */
    const remaining = (): { where: string; params: unknown[] } =>
        cursor
            ? {
                  where:
                      `${conditions.join(' AND ')} AND ` +
                      `("createdAt", ctid) > ($${paramIdx}::timestamp, $${paramIdx + 1}::tid)`,
                  params: [...params, cursor.createdAt, cursor.tid],
              }
            : { where: conditions.join(' AND '), params };

    for (;;) {
        const page = remaining();
        const rows: AuditRow[] = await db.$queryRawUnsafe(
            `SELECT "id", "tenantId", "userId", "actorType", "entity", "entityId",
                    "action", "detailsJson", "previousHash", "entryHash", "version",
                    to_char("createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAtIso",
                    "createdAt"::text AS "cursorCreatedAt", ctid::text AS "cursorTid"
             FROM "AuditLog"
             WHERE ${page.where}
             ORDER BY "createdAt" ASC, ctid ASC
             LIMIT ${batchSize}`,
            ...page.params,
        );

        totalEntries += rows.length;
        hashedEntries += rows.filter((r) => r.entryHash !== null).length;

        const groups = groupByTimestamp([...held, ...rows]);
        const more = rows.length === batchSize;
        held = more ? (groups.pop() ?? []) : [];

        for (const group of groups) {
            for (const row of inLinkOrder(group, expectedPreviousHash)) {
                if (row.entryHash === null) continue;
                if (breaks.length >= maxBreaks) break;
                const i = position++;

                // ── Check previousHash linkage ──
                if (i === 0) {
                    // First entry in chain: previousHash should be null
                    // (unless range-filtered, in which case we accept whatever it has)
                    if (!opts.from && row.previousHash !== null) {
                        breaks.push({
                            position: i,
                            rowId: row.id,
                            breakType: 'chain_discontinuity',
                            action: row.action,
                            entity: row.entity,
                            entityId: row.entityId,
                            storedHash: row.entryHash,
                            recomputedHash: null,
                            expectedPreviousHash: null,
                            actualPreviousHash: row.previousHash,
                            createdAt: row.createdAtIso,
                        });
                    }
                } else if (row.previousHash !== expectedPreviousHash) {
                    breaks.push({
                        position: i,
                        rowId: row.id,
                        breakType: 'chain_discontinuity',
                        action: row.action,
                        entity: row.entity,
                        entityId: row.entityId,
                        storedHash: row.entryHash,
                        recomputedHash: null,
                        expectedPreviousHash,
                        actualPreviousHash: row.previousHash,
                        createdAt: row.createdAtIso,
                    });
                }

                // ── Recompute entry hash ──
                const recomputed = computeEntryHash({
                    tenantId: row.tenantId,
                    actorType: row.actorType,
                    actorUserId: row.userId,
                    eventType: row.action,
                    entityType: row.entity,
                    entityId: row.entityId,
                    occurredAt: row.createdAtIso,
                    detailsJson: row.detailsJson,
                    previousHash: row.previousHash,
                    version: row.version,
                });

                if (recomputed !== row.entryHash) {
                    breaks.push({
                        position: i,
                        rowId: row.id,
                        breakType: 'hash_mismatch',
                        action: row.action,
                        entity: row.entity,
                        entityId: row.entityId,
                        storedHash: row.entryHash,
                        recomputedHash: recomputed,
                        expectedPreviousHash: i === 0 ? null : expectedPreviousHash,
                        actualPreviousHash: row.previousHash,
                        createdAt: row.createdAtIso,
                    });
                }

                expectedPreviousHash = row.entryHash;
            }
        }

        const last = rows.at(-1);
        if (!more || !last?.cursorCreatedAt || !last.cursorTid) break;
        cursor = { createdAt: last.cursorCreatedAt, tid: last.cursorTid };

        if (breaks.length >= maxBreaks) {
            // Nothing past here will be checked, so count it instead of
            // loading it. The totals describe the window either way.
            const rest = remaining();
            const [counts]: Array<{ total: number; hashed: number }> = await db.$queryRawUnsafe(
                `SELECT count(*)::int AS "total", count("entryHash")::int AS "hashed"
                 FROM "AuditLog"
                 WHERE ${rest.where}`,
                ...rest.params,
            );
            totalEntries += counts?.total ?? 0;
            hashedEntries += counts?.hashed ?? 0;
            break;
        }
    }

    return {
        tenantId,
        totalEntries,
        hashedEntries,
        unhashedEntries: totalEntries - hashedEntries,
        valid: breaks.length === 0,
        breaks,
        verifiedAt: new Date().toISOString(),
        durationMs: Date.now() - startTime,
    };
}

// ─── All Tenants Verification ───────────────────────────────────────

/**
 * Verify the hash chain for all tenants in the system.
 *
 * @param opts - Optional filters and configuration
 * @returns Aggregate verification report
 */
export async function verifyAllTenants(
    opts: VerifyOptions = {},
): Promise<VerificationReport> {
    const startTime = Date.now();
    const db = opts.client || prisma;

    const tenants: Array<{ id: string; name: string }> = await db.$queryRawUnsafe(
        `SELECT "id", "name" FROM "Tenant" ORDER BY "name"`,
    );

    const results: TenantVerificationResult[] = [];
    let totalEntriesVerified = 0;
    let totalBreaks = 0;
    let tenantsWithBreaks = 0;

    for (const tenant of tenants) {
        const result = await verifyTenantChain(tenant.id, opts);
        result.tenantName = tenant.name;
        results.push(result);
        totalEntriesVerified += result.hashedEntries;
        totalBreaks += result.breaks.length;
        if (!result.valid) tenantsWithBreaks++;
    }

    return {
        allValid: tenantsWithBreaks === 0,
        tenantsVerified: tenants.length,
        tenantsWithBreaks,
        totalEntriesVerified,
        totalBreaks,
        results,
        verifiedAt: new Date().toISOString(),
        durationMs: Date.now() - startTime,
    };
}
