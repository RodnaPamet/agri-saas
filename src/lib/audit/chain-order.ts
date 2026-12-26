/**
 * The ORDER of an audit chain: which entry is last, and what comes after it.
 *
 * Shared by the three writers (tenant, org, platform) because they share the
 * problem. The chain is ordered by its timestamp column, which has millisecond
 * precision, and the only other column is a random id. Two entries appended in
 * one millisecond therefore had no recorded order, and "the latest entry" could
 * return the earlier of the two — the next entry then linked past the later
 * one, and verification reported a break nobody caused.
 *
 * Two rules, and each covers a case the other does not:
 *   • {@link readChainTip} picks, among entries at the newest timestamp, the
 *     one no other entry links to — correct for ties already stored;
 *   • {@link nextChainTimestamp} never repeats a timestamp — so no new tie is
 *     written, whatever the clock does.
 */
import { toCanonicalTimestamp } from './canonical-hash';

/** The chained tables. Literals, because they are spelled into SQL. */
const CHAINS = {
    tenant: { table: 'AuditLog', key: 'tenantId', time: 'createdAt' },
    org: { table: 'OrgAuditLog', key: 'organizationId', time: 'occurredAt' },
    platform: { table: 'PlatformAuditLog', key: 'scope', time: 'occurredAt' },
} as const;

type RawReader = {
    $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
};

/**
 * The last entry of one chain and the timestamp the next entry must carry.
 * Call it AFTER taking the chain's advisory lock.
 */
export async function readChainTip(
    tx: RawReader,
    chain: keyof typeof CHAINS,
    chainKey: string,
): Promise<{ previousHash: string | null; occurredAt: string }> {
    const { table, key, time } = CHAINS[chain];
    const rows = await tx.$queryRawUnsafe<Array<{ entryHash: string | null; at?: string | null }>>(
        `SELECT tip."entryHash",
                to_char(tip."${time}", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "at"
           FROM "${table}" tip
          WHERE tip."${key}" = $1
            AND tip."entryHash" IS NOT NULL
            AND tip."${time}" = (
                SELECT max(newest."${time}") FROM "${table}" newest
                 WHERE newest."${key}" = $1 AND newest."entryHash" IS NOT NULL
            )
          ORDER BY EXISTS (
                SELECT 1 FROM "${table}" later
                 WHERE later."${key}" = $1
                   AND later."${time}" = tip."${time}"
                   AND later."previousHash" = tip."entryHash"
            ) ASC, tip."id" DESC
          LIMIT 1`,
        chainKey,
    );
    const tip = rows[0];
    return {
        previousHash: tip?.entryHash ?? null,
        occurredAt: nextChainTimestamp(new Date(), tip?.at ?? null),
    };
}

/**
 * Now, or one millisecond after the last entry when the clock has not moved
 * past it — a second entry in the same millisecond, or a clock stepped back.
 */
export function nextChainTimestamp(now: Date, last: string | null): string {
    const lastMs = last === null ? NaN : Date.parse(last);
    return toCanonicalTimestamp(
        Number.isNaN(lastMs) ? now : new Date(Math.max(now.getTime(), lastMs + 1)),
    );
}

interface Linked {
    previousHash: string | null;
    entryHash: string | null;
}

/**
 * Put entries that share a millisecond into chain order.
 *
 * No column records the order they were written in: `id` is random, and
 * Postgres may place a later row on an earlier page. The links record it. This
 * hides nothing: an entry that does not link comes out where it is found and
 * is reported by the caller as a break.
 */
export function inLinkOrder<R extends Linked>(group: R[], expectedPreviousHash: string | null): R[] {
    if (group.length < 2) return group;
    const left = [...group];
    const ordered: R[] = [];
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
export function groupByTimestamp<R>(rows: R[], timeOf: (row: R) => string): R[][] {
    const groups: R[][] = [];
    for (const row of rows) {
        const current = groups.at(-1);
        if (current && timeOf(current[0]) === timeOf(row)) current.push(row);
        else groups.push([row]);
    }
    return groups;
}

/** A whole chain, read in timestamp order, with every tie in link order. */
export function inChainOrder<R extends Linked>(rows: R[], timeOf: (row: R) => string): R[] {
    let previous: string | null = null;
    return groupByTimestamp(rows, timeOf).flatMap((group) => {
        const ordered = inLinkOrder(group, previous);
        previous = ordered.at(-1)?.entryHash ?? previous;
        return ordered;
    });
}
