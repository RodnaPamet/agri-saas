/**
 * `logEvent` on the GLOBAL client (A5, 2026-12-22).
 *
 * Since #1223 every row is written on the caller's transaction, and a
 * best-effort row inside a SAVEPOINT. Some callers hand over the global client
 * instead of a transaction (the advisor's refusal audit, the session and MFA
 * routes, the key rotations). On it Postgres refuses the SAVEPOINT (25P01,
 * "SAVEPOINT can only be used in transaction blocks"), the failure was
 * swallowed as best-effort, and every such row was lost. A transaction client
 * carries no `$transaction` of its own; the global client does, and now gets
 * the writer's own transaction.
 */
import { logEvent } from '@/app-layer/events/audit';
import { makeRequestContext } from '../helpers/make-context';

/** Records every statement, answering "the chain is empty". */
function recorder() {
    const sql: string[] = [];
    const client = {
        $executeRawUnsafe: async (q: string) => {
            sql.push(q);
            return 1;
        },
        $queryRawUnsafe: async <T,>(q: string) => {
            sql.push(q);
            return [] as unknown as T;
        },
    };
    return { sql, client };
}

const payload = {
    action: 'AI_ADVISORY_REFUSED',
    entityType: 'AiAdvisory',
    entityId: 'req-1',
    details: 'no sources for high-stakes query',
};

describe('logEvent — which transaction the row goes on', () => {
    it('the global client: the writer opens its own transaction, and no SAVEPOINT is issued', async () => {
        const inner = recorder();
        const opened: number[] = [];
        const outerSql: string[] = [];
        const global = {
            $executeRawUnsafe: async (q: string) => {
                outerSql.push(q);
                return 1;
            },
            $queryRawUnsafe: async <T,>(q: string) => {
                outerSql.push(q);
                return [] as unknown as T;
            },
            $transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
                opened.push(1);
                return fn(inner.client);
            },
        };

        await logEvent(global as never, makeRequestContext('ADMIN'), payload);

        expect(opened).toHaveLength(1);
        expect(outerSql).toEqual([]);
        expect(inner.sql.some((q) => /INSERT INTO "AuditLog"/i.test(q))).toBe(true);
        expect(inner.sql.some((q) => /SAVEPOINT/i.test(q))).toBe(false);
    });

    it('a transaction client: the row goes on it, inside a SAVEPOINT for a best-effort entity', async () => {
        const tx = recorder();

        await logEvent(tx.client as never, makeRequestContext('ADMIN'), payload);

        expect(tx.sql.some((q) => /^SAVEPOINT /i.test(q))).toBe(true);
        expect(tx.sql.some((q) => /INSERT INTO "AuditLog"/i.test(q))).toBe(true);
    });
});
