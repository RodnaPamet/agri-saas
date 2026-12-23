/**
 * The audit chain verifies when it is longer than one batch.
 *
 * `verifyTenantChain` reads the log a page at a time. What that could get wrong
 * is the seam between pages: a row skipped or read twice, the link across it
 * unchecked, or a break past the first page missed. Entries here share
 * timestamps on purpose: a cursor on time alone loses exactly those, and no
 * column says which of them came first.
 */
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';

import { verifyTenantChain } from '@/lib/audit/verify';
import { computeEntryHash } from '@/lib/audit/canonical-hash';
import { DB_URL, DB_AVAILABLE } from './db-helper';

/** Bare client: the rows are written directly, hashes included. */
const raw = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

const START = Date.parse('2026-03-01T00:00:00.000Z');

/**
 * A farm with `n` linked entries, three to a millisecond. `spoil` names the
 * entries whose stored hash is wrong; the entry after one links to the stored
 * value, so each spoilt entry is exactly one break.
 */
async function farmWithChain(n: number, spoil: number[] = []): Promise<string> {
    const tenantId = `t-chain-${randomUUID()}`;
    await raw.tenant.create({ data: { id: tenantId, name: tenantId, slug: tenantId } });
    let previousHash: string | null = null;
    for (let i = 0; i < n; i++) {
        const createdAt = new Date(START + Math.floor(i / 3));
        const row = { entity: 'Task', entityId: `e-${i}`, action: 'UPDATE', detailsJson: { index: i } };
        const real = computeEntryHash({
            tenantId, actorType: 'SYSTEM', actorUserId: null, eventType: row.action,
            entityType: row.entity, entityId: row.entityId, occurredAt: createdAt.toISOString(),
            detailsJson: row.detailsJson, previousHash, version: 1,
        });
        const entryHash: string = spoil.includes(i) ? `spoilt-${i}` : real;
        await raw.auditLog.create({
            data: { ...row, tenantId, actorType: 'SYSTEM', createdAt, previousHash, entryHash, version: 1 },
        });
        previousHash = entryHash;
    }
    return tenantId;
}

describeFn('verifyTenantChain reads in batches', () => {
    afterAll(async () => {
        // The log is append-only, so the farms stay.
        await raw.$disconnect();
    });

    // 10 leaves a short last page, 5 an exact one, 1 is every seam there is.
    it.each([10, 5, 4, 1])('an intact 25-entry chain is intact in batches of %i', async (batchSize) => {
        const farm = await farmWithChain(25);
        const result = await verifyTenantChain(farm, { batchSize });
        expect(result).toMatchObject({ valid: true, breaks: [], totalEntries: 25, hashedEntries: 25 });
    });

    it('finds a break in the second batch, at its position in the whole chain', async () => {
        const farm = await farmWithChain(25, [13]);
        const result = await verifyTenantChain(farm, { batchSize: 10 });
        expect(result.breaks.map((b) => [b.position, b.breakType, b.entityId])).toEqual([
            [13, 'hash_mismatch', 'e-13'],
        ]);
        expect(result.valid).toBe(false);
    });

    it('stops checking at the cap and still counts the whole log', async () => {
        const farm = await farmWithChain(25, [1, 2, 20]);
        const result = await verifyTenantChain(farm, { batchSize: 5, maxBreaks: 2 });
        expect(result.breaks.map((b) => b.position)).toEqual([1, 2]);
        expect(result).toMatchObject({ totalEntries: 25, hashedEntries: 25, unhashedEntries: 0 });
    });

    it('never holds more than a batch', async () => {
        const farm = await farmWithChain(25);
        const sizes: number[] = [];
        const client = {
            $queryRawUnsafe: async (sql: string, ...params: unknown[]) => {
                const rows = await raw.$queryRawUnsafe<unknown[]>(sql, ...params);
                sizes.push(rows.length);
                return rows;
            },
        } as unknown as PrismaClient;
        await verifyTenantChain(farm, { batchSize: 10, client });
        expect(sizes).toEqual([10, 10, 5]);
    });
});
