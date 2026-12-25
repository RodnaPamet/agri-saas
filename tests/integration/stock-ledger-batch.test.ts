/**
 * A batch of ledger rows is the same rows, one step of the chain.
 *
 * `appendStockTransactions` hashes and links in memory what
 * `appendStockTransaction` used to do one round trip at a time. A chain that
 * links wrongly cannot be repaired afterwards (the table refuses UPDATE), so the
 * two are held to each other here, and the verifier has the last word.
 */
import { PrismaClient, type StockTransactionType } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';
import { DB_URL, DB_AVAILABLE } from './db-helper';
import { hashForLookup } from '@/lib/security/encryption';
import { catalogUnitId } from '../helpers/catalog-units';
import { makeRequestContext } from '../helpers/make-context';
import { runInTenantContext } from '@/lib/db-context';
import {
    appendStockTransaction,
    appendStockTransactions,
    verifyLotBalances,
    verifyStockChain,
    type StockBatchInput,
} from '@/lib/inventory/stock-ledger';
import { computeStockEntryHash, decimalToCanonical, toCanonicalTimestamp } from '@/lib/inventory/stock-hash';

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

const TAG = `ledger-batch-${randomUUID().slice(0, 8)}`;
const tenants: string[] = [];
let userId = '';
let unitId = '';

const DAY = new Date('2026-03-14T09:00:00.000Z');

async function farm() {
    const id = `t-${TAG}-${tenants.length}`;
    tenants.push(id);
    await prisma.tenant.create({ data: { id, name: id, slug: id } });
    const item = await prisma.item.create({
        data: { tenantId: id, name: 'Fertilizer', category: 'FERTILIZER', defaultUnitId: unitId },
    });
    const lot = async () =>
        (await prisma.inventoryLot.create({
            data: { tenantId: id, itemId: item.id, lotCode: randomUUID().slice(0, 8), unitId, quantityOnHand: 0 },
        })).id;
    const ctx = makeRequestContext('OWNER', { userId, tenantId: id, tenantSlug: id });
    return {
        ctx,
        lots: [await lot(), await lot()] as const,
        batch: (inputs: StockBatchInput[]) =>
            runInTenantContext(ctx, (db) => appendStockTransactions(db, ctx, inputs), { timeout: 60_000 }),
        rows: () =>
            prisma.stockTransaction.findMany({
                where: { tenantId: id },
                orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            }),
        onHand: async (lotId: string) =>
            Number((await prisma.inventoryLot.findUniqueOrThrow({ where: { id: lotId } })).quantityOnHand),
        expectHealthy: async (entries: number) => {
            const chain = await runInTenantContext(ctx, (db) => verifyStockChain(db, id));
            expect(chain).toMatchObject({ valid: true, totalEntries: entries });
            const balances = await runInTenantContext(ctx, (db) => verifyLotBalances(db, id));
            expect(balances.drift).toEqual([]);
        },
    };
}

type Farm = Awaited<ReturnType<typeof farm>>;

/** Every kind of value the hash covers: long decimals, a missing cost, a zero cost, no day of its own. */
const story = ({ lots: [a, b] }: Farm): StockBatchInput[] => {
    const row = (lotId: string, type: StockTransactionType, quantityDelta: number, more: Partial<StockBatchInput> = {}) =>
        ({ lotId, type, quantityDelta, unitId, occurredAt: DAY, ...more }) satisfies StockBatchInput;
    return [
        row(a, 'RECEIPT', 100.1234, { costAmount: 250.31, costCurrency: 'EUR', reason: 'Доставка' }),
        row(b, 'RECEIPT', 40),
        row(a, 'CONSUMPTION', -33.33333, { costAmount: -0, costCurrency: 'EUR', logEntryId: 'entry-1' }),
        row(a, 'CONSUMPTION', -0.1, { actorUserId: null }),
        row(b, 'CONSUMPTION', 1e-4),
    ];
};

beforeAll(async () => {
    if (!DB_AVAILABLE) return;
    const email = `${TAG}@example.test`;
    userId = (await prisma.user.create({ data: { email, emailHash: hashForLookup(email) } })).id;
    unitId = await catalogUnitId(prisma, 'kg');
});

afterAll(async () => {
    if (!DB_AVAILABLE) return;
    await prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = 'replica'`);
        await tx.$executeRawUnsafe(`DELETE FROM "StockTransaction" WHERE "tenantId" = ANY($1::text[])`, tenants);
    });
    await prisma.$disconnect();
});

describeFn('appendStockTransactions', () => {
    it('writes the rows that one call after another would write', async () => {
        const [one, many] = [await farm(), await farm()];
        for (const input of story(one)) {
            await runInTenantContext(one.ctx, (db) => appendStockTransaction(db, one.ctx, input));
        }
        await many.batch(story(many));

        const [a, b] = [await one.rows(), await many.rows()];
        const same = (rows: typeof a, f: Farm) =>
            rows.map((r) => ({
                lot: f.lots.indexOf(r.lotId),
                type: r.type,
                quantity: r.quantityDelta.toFixed(4),
                cost: r.costAmount?.toFixed(2) ?? null,
                currency: r.costCurrency,
                reason: r.reason,
                entry: r.logEntryId,
                actor: r.actorUserId,
                day: r.occurredAt.toISOString(),
            }));
        expect(same(b, many)).toEqual(same(a, one));
        expect(b).toHaveLength(5);

        // Each batched row carries the hash the audited formula gives for it.
        b.forEach((r, i) => {
            expect(r.previousHash).toBe(i === 0 ? null : b[i - 1].entryHash);
            expect(r.entryHash).toBe(
                computeStockEntryHash({
                    tenantId: r.tenantId,
                    lotId: r.lotId,
                    type: r.type,
                    quantityDelta: decimalToCanonical(r.quantityDelta, 4)!,
                    unitId: r.unitId,
                    occurredAt: toCanonicalTimestamp(r.occurredAt),
                    logEntryId: r.logEntryId,
                    reason: r.reason,
                    costAmount: decimalToCanonical(r.costAmount, 2),
                    costCurrency: r.costCurrency,
                    actorUserId: r.actorUserId,
                    previousHash: r.previousHash,
                    version: 1,
                }),
            );
        });
        for (const i of [0, 1] as const) {
            expect(await many.onHand(many.lots[i])).toBe(await one.onHand(one.lots[i]));
        }
        await one.expectHealthy(5);
        await many.expectHealthy(5);
    });

    it('answers in the order asked, with the balance of every lot it touched', async () => {
        const f = await farm();
        const { rows, onHand } = await f.batch(story(f));
        const stored = await f.rows();
        expect(rows).toEqual(
            stored.map((r) => ({
                id: r.id,
                entryHash: r.entryHash,
                previousHash: r.previousHash,
                deduplicated: false,
            })),
        );
        expect(onHand).toEqual(new Map([[f.lots[0], '66.6901'], [f.lots[1], '40.0001']]));
    });

    it('a repeated key adds no row, inside one batch and across two', async () => {
        const f = await farm();
        const [a, b] = f.lots;
        const use = (lotId: string, key: string): StockBatchInput =>
            ({ lotId, type: 'CONSUMPTION', quantityDelta: -5, unitId, occurredAt: DAY, idempotencyKey: key });

        const first = await f.batch([use(a, 'k1'), use(a, 'k1'), use(a, 'k2')]);
        expect(first.rows.map((r) => r.deduplicated)).toEqual([false, true, false]);
        expect(first.rows[1].id).toBe(first.rows[0].id);

        const second = await f.batch([use(b, 'k3'), use(a, 'k2')]);
        expect(second.rows.map((r) => r.deduplicated)).toEqual([false, true]);
        expect(second.rows[1].id).toBe(first.rows[2].id);
        expect(second.onHand).toEqual(new Map([[b, '-5.0000'], [a, '-10.0000']]));
        await f.expectHealthy(3);
    });

    it('an empty batch does nothing', async () => {
        const f = await farm();
        expect(await f.batch([])).toEqual({ rows: [], onHand: new Map() });
        expect(await f.rows()).toHaveLength(0);
    });

    it('links across the chunks of a large batch, and the next append goes after it', async () => {
        const f = await farm();
        const inputs = Array.from({ length: 2_500 }, (_, i): StockBatchInput => ({
            lotId: f.lots[i % 2],
            type: 'RECEIPT',
            quantityDelta: 1,
            unitId,
            occurredAt: DAY,
            idempotencyKey: `big-${i}`,
        }));
        const started = Date.now();
        await f.batch(inputs);
        console.info(`2,500 rows in ${Date.now() - started} ms`);
        await runInTenantContext(f.ctx, (db) =>
            appendStockTransaction(db, f.ctx, { lotId: f.lots[0], type: 'CONSUMPTION', quantityDelta: -1, unitId }),
        );
        expect(await f.onHand(f.lots[0])).toBe(1_249);
        await f.expectHealthy(2_501);
    }, 60_000);

    it('two batches at once end up in one unbroken chain', async () => {
        const f = await farm();
        await Promise.all([f.batch(story(f)), f.batch(story(f)), f.batch(story(f))]);
        await f.expectHealthy(15);
    });
});
