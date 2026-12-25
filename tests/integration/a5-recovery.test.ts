/**
 * A5 — each feature released and rolled back on its own (reasoning roadmap,
 * owner decisions 2026-12-22), against a real Postgres.
 *
 * The two features are the lot trace (A1′ completeness, A2 witnesses, A3 the
 * evidence view) and advice (routing through the safety advisor, retrieval
 * with vectors). Neither may write to the stock ledger, and each has its own
 * way back. This file holds:
 *
 *   1. A trace is a READ: the inventory rows (lots, links, transactions) hash
 *      the same before and after, and the trace writes no audit row.
 *   2. The INVENTORY module gate also stops the trace (and all stock work, so
 *      it is not a switch for the trace alone): off, the trace route's gate
 *      refuses and the ledger is untouched; on again, the same trace.
 *   3. A model outage: a question with sources fails with an error rather
 *      than an answer, and a high-stakes question with no sources gets the
 *      safe-fallback refusal. The ledger is untouched.
 *   4. The vector branch's switch, `ai.keyword-only-retrieval`: with the
 *      embedder down, and with the flag on, retrieval returns the same set.
 *   5. Tenants stay apart through a retry: the second call, as another
 *      tenant, reads none of the first tenant's chunks or lots.
 *   6. Both chains still verify afterwards (the audit chain and the stock
 *      chain).
 */
const mockEmbed = jest.fn();
jest.mock('@/app-layer/ai/provider', () => {
    const actual = jest.requireActual('@/app-layer/ai/provider');
    return {
        ...actual,
        getEmbeddingProvider: () => ({ embed: mockEmbed }),
        embeddingBackendConfigured: () => true,
    };
});
jest.mock('@/app-layer/ai/budget', () => ({
    ...jest.requireActual('@/app-layer/ai/budget'),
    assertAiSpendAllowed: jest.fn().mockResolvedValue({ ok: true }),
}));
// The answer model is down (A5.3's provider outage).
const mockComplete = jest.fn();
jest.mock('@/app-layer/ai/routing', () => ({
    ...jest.requireActual('@/app-layer/ai/routing'),
    completeWithRouting: (...a: unknown[]) => mockComplete(...a),
}));
// The flag table is per worker database but its cache is shared, so this
// file drives the one flag it reads directly instead of writing a row.
const mockFlag = jest.fn();
jest.mock('@/lib/feature-flags', () => ({
    ...jest.requireActual('@/lib/feature-flags'),
    isFeatureEnabled: (...a: unknown[]) => mockFlag(...a),
}));

import { PrismaClient, Role, MembershipStatus } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';
import { DB_URL, DB_AVAILABLE } from './db-helper';
import { hashForLookup } from '@/lib/security/encryption';
import { makeRequestContext } from '../helpers/make-context';
import { runInTenantContext } from '@/lib/db-context';
import { appendStockTransaction, appendLotLink, verifyStockChain } from '@/lib/inventory/stock-ledger';
import { traceLot } from '@/app-layer/usecases/inventory';
import { assertModuleEnabled, getEnabledModules, setEnabledModules } from '@/app-layer/usecases/modules';
import { askAdvisor } from '@/app-layer/usecases/agronomy-advisor';
import { retrieve } from '@/app-layer/ai/rag/retrieve';
import { verifyTenantChain } from '@/lib/audit/verify';

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

const TAG = `a5-${randomUUID().slice(0, 8)}`;
const TENANT_A = `t-${TAG}-a`;
const TENANT_B = `t-${TAG}-b`;

let ownerA = '';
let ownerB = '';
let seedLotId = '';
let harvestLotId = '';
let rustChunkId = '';

async function makeTenant(id: string, slug: string): Promise<string> {
    await prisma.tenant.create({ data: { id, name: id, slug } });
    const email = `${slug}-owner@example.test`;
    const u = await prisma.user.create({ data: { email, emailHash: hashForLookup(email) } });
    await prisma.tenantMembership.create({
        data: { tenantId: id, userId: u.id, role: Role.OWNER, status: MembershipStatus.ACTIVE },
    });
    return u.id;
}

const ctxA = () => makeRequestContext('OWNER', { userId: ownerA, tenantId: TENANT_A, tenantSlug: `${TAG}-a` });
const ctxB = () => makeRequestContext('OWNER', { userId: ownerB, tenantId: TENANT_B, tenantSlug: `${TAG}-b` });

/** Every inventory row the tenant holds, as one digest. A read changes none of them. */
async function ledgerDigest(tenantId: string): Promise<string> {
    const rows = await prisma.$queryRawUnsafe<{ digest: string; n: bigint }[]>(
        `SELECT md5(coalesce(string_agg(x, '|' ORDER BY x), '')) AS digest, count(*) AS n FROM (
            SELECT t::text AS x FROM "StockTransaction" t WHERE "tenantId" = $1
            UNION ALL SELECT l::text FROM "LotLink" l WHERE "tenantId" = $1
            UNION ALL SELECT i::text FROM "InventoryLot" i WHERE "tenantId" = $1
        ) s`,
        tenantId,
    );
    expect(Number(rows[0].n)).toBeGreaterThan(0); // a digest of nothing proves nothing
    return rows[0].digest;
}

const auditCount = (tenantId: string) => prisma.auditLog.count({ where: { tenantId } });

beforeAll(async () => {
    if (!DB_AVAILABLE) return;
    await prisma.$connect();
    ownerA = await makeTenant(TENANT_A, `${TAG}-a`);
    ownerB = await makeTenant(TENANT_B, `${TAG}-b`);

    const unitKg = await prisma.unit.create({ data: { key: `${TAG}-kg`, name: 'Kilogram', symbol: 'kg', measure: 'WEIGHT' } });
    const seed = await prisma.item.create({
        data: { tenantId: TENANT_A, name: 'A5 Seed', category: 'SEED', defaultUnitId: unitKg.id },
    });
    const wheat = await prisma.item.create({
        data: { tenantId: TENANT_A, name: 'A5 Wheat', category: 'HARVESTED_PRODUCE', defaultUnitId: unitKg.id },
    });
    seedLotId = (await prisma.inventoryLot.create({
        data: { tenantId: TENANT_A, itemId: seed.id, lotCode: `SEED-${TAG}`, unitId: unitKg.id, quantityOnHand: 0 },
    })).id;
    harvestLotId = (await prisma.inventoryLot.create({
        data: { tenantId: TENANT_A, itemId: wheat.id, lotCode: `HARV-${TAG}`, unitId: unitKg.id, quantityOnHand: 0 },
    })).id;
    const ctx = ctxA();
    await runInTenantContext(ctx, async (db) => {
        await appendStockTransaction(db, ctx, { lotId: seedLotId, type: 'RECEIPT', quantityDelta: 40, unitId: unitKg.id });
        await appendLotLink(db, ctx, { parentLotId: seedLotId, childLotId: harvestLotId, type: 'DERIVATION' });
    });

    // Tenant A's own advice passage (tenant-private, so no other file's
    // GLOBAL chunks can move what this one reads).
    rustChunkId = (await prisma.knowledgeChunk.create({
        data: {
            tenantId: TENANT_A,
            source: TAG,
            sourceType: 'EXTERNAL',
            sourceRef: `${TAG}-rust`,
            text: 'Жълтата ръжда по пшеницата се появява при хладно и влажно време; фунгицидът се пръска при флаговия лист.',
            language: 'bg',
        },
        select: { id: true },
    })).id;
});

beforeEach(() => {
    mockEmbed.mockReset();
    mockEmbed.mockRejectedValue(new Error('connect ECONNREFUSED 127.0.0.1:8080'));
    mockComplete.mockReset();
    mockComplete.mockRejectedValue(new Error('answer model unavailable (503)'));
    mockFlag.mockReset();
    mockFlag.mockResolvedValue(false);
});

afterAll(async () => {
    if (!DB_AVAILABLE) return;
    try {
        await prisma.knowledgeChunk.deleteMany({ where: { source: TAG } });
        await prisma.$transaction(async (tx) => {
            await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = 'replica'`);
            await tx.$executeRawUnsafe(`DELETE FROM "LotLink" WHERE "tenantId" = $1`, TENANT_A);
            await tx.$executeRawUnsafe(`DELETE FROM "StockTransaction" WHERE "tenantId" = $1`, TENANT_A);
        });
    } catch {
        /* globalSetup resets the database */
    }
    await prisma.$disconnect();
});

describeFn('A5 — each feature released and rolled back on its own', () => {
    test('1. a trace is a read: the ledger digest and the audit count do not move', async () => {
        const before = await ledgerDigest(TENANT_A);
        const auditBefore = await auditCount(TENANT_A);

        const first = await traceLot(ctxA(), seedLotId);
        const second = await traceLot(ctxA(), seedLotId);

        expect(first.descendants.map((d) => d.id)).toEqual([harvestLotId]);
        expect(first.completeness).toEqual({
            upstream: { status: 'COMPLETE', reasons: [] },
            downstream: { status: 'COMPLETE', reasons: [] },
        });
        expect(second).toEqual(first);
        expect(await ledgerDigest(TENANT_A)).toBe(before);
        expect(await auditCount(TENANT_A)).toBe(auditBefore);
    });

    test('2. the INVENTORY module is the trace switch, and turning it off and on touches no ledger row', async () => {
        const ctx = ctxA();
        const before = await ledgerDigest(TENANT_A);
        const traced = await traceLot(ctx, seedLotId);
        const enabled = await getEnabledModules(ctx);
        expect(enabled).toContain('INVENTORY');

        await setEnabledModules(ctx, enabled.filter((m) => m !== 'INVENTORY'));
        // What the trace route asks before it reads.
        await expect(assertModuleEnabled(ctx, 'INVENTORY')).rejects.toThrow();
        expect(await ledgerDigest(TENANT_A)).toBe(before);

        await setEnabledModules(ctx, enabled);
        await expect(assertModuleEnabled(ctx, 'INVENTORY')).resolves.toBeUndefined();
        expect(await traceLot(ctx, seedLotId)).toEqual(traced);
        expect(await ledgerDigest(TENANT_A)).toBe(before);
    });

    test('3. a model outage gives an error, never an answer; a high-stakes question with no sources is refused', async () => {
        const before = await ledgerDigest(TENANT_A);

        // Sources found, the answer model down: the call fails, nothing is said.
        await expect(
            askAdvisor(ctxA(), 'Кога се пръска срещу жълта ръжда по пшеницата?', { includeGlobal: false }),
        ).rejects.toThrow(/unavailable/);
        expect(mockComplete).toHaveBeenCalledTimes(1);

        // No sources, high stakes: the safe fallback, and the model is never asked.
        mockComplete.mockClear();
        const auditBefore = await auditCount(TENANT_A);
        const refused = await askAdvisor(ctxA(), 'Каква е дозата на глифозат за декар?', { includeGlobal: false });
        expect(refused.refused).toBe(true);
        expect(refused.sources).toEqual([]);
        expect(mockComplete).not.toHaveBeenCalled();
        // The refusal is audited (AI_ADVISORY_REFUSED), and nothing else is written.
        expect(await auditCount(TENANT_A)).toBe(auditBefore + 1);
        expect(await ledgerDigest(TENANT_A)).toBe(before);

        // Passages WERE found, and the model says they do not hold the answer:
        // the ordinary case with vectors on, which the A5 drill could not reach.
        mockComplete.mockResolvedValueOnce({ text: "I don't have that in my sources.", usage: {} });
        const declined = await askAdvisor(ctxA(), 'Каква е дозата на фунгицида срещу ръжда по пшеницата?', { includeGlobal: false });
        expect(mockComplete).toHaveBeenCalledTimes(1);
        expect(declined).toMatchObject({ refused: true, refusalReason: 'not-in-sources', sources: [], intent: 'dosage' });

        // And an invented dose over a real passage is refused too.
        mockComplete.mockResolvedValueOnce({ text: 'Пръскайте с 900 мл/дка [1].', usage: {} });
        const invented = await askAdvisor(ctxA(), 'Каква е дозата на фунгицида срещу ръжда по пшеницата?', { includeGlobal: false });
        expect(invented).toMatchObject({ refused: true, refusalReason: 'unsupported-figure', sources: [] });

        // Each refusal is a row of its own, naming why.
        const rows = await prisma.auditLog.findMany({
            where: { tenantId: TENANT_A, action: 'AI_ADVISORY_REFUSED' },
            orderBy: { createdAt: 'asc' },
            select: { detailsJson: true },
        });
        expect(rows.map((r) => (r.detailsJson as { detail?: string }).detail)).toEqual([
            'no sources for high-stakes query',
            'the retrieved sources do not answer a high-stakes query',
            'the answer stated an amount or waiting period that no cited source holds',
        ]);
    });

    test('4. the keyword-only flag reads the same set as an embedder outage, and never calls the embedder', async () => {
        const question = 'Кога се пръска фунгицид срещу ръжда по пшеницата?';
        const degraded = await retrieve(ctxA(), { query: question, includeGlobal: false });
        expect(mockEmbed).toHaveBeenCalledTimes(1);
        expect(degraded.map((c) => c.id)).toEqual([rustChunkId]);

        mockEmbed.mockClear();
        mockFlag.mockImplementation((key: string) => Promise.resolve(key === 'ai.keyword-only-retrieval'));
        const flagged = await retrieve(ctxA(), { query: question, includeGlobal: false });
        expect(mockEmbed).not.toHaveBeenCalled();
        expect(flagged).toEqual(degraded);
    });

    test('5. tenants stay apart through a retry', async () => {
        const question = 'Кога се пръска фунгицид срещу ръжда по пшеницата?';
        expect((await retrieve(ctxA(), { query: question, includeGlobal: false })).map((c) => c.id)).toEqual([rustChunkId]);
        // The retry runs as tenant B: none of A's passages, none of A's lots.
        expect(await retrieve(ctxB(), { query: question, includeGlobal: false })).toEqual([]);
        await expect(traceLot(ctxB(), seedLotId)).rejects.toMatchObject({ code: 'LOT_NOT_FOUND' });
    });

    test('5b. each feature works while the other is off', async () => {
        const ctx = ctxA();
        // The trace, with the embedder and the answer model both down.
        expect((await traceLot(ctx, seedLotId)).descendants.map((d) => d.id)).toEqual([harvestLotId]);
        expect(mockEmbed).not.toHaveBeenCalled();
        expect(mockComplete).not.toHaveBeenCalled();

        // Advice, with the trace's module off.
        const enabled = await getEnabledModules(ctx);
        await setEnabledModules(ctx, enabled.filter((m) => m !== 'INVENTORY'));
        try {
            await expect(assertModuleEnabled(ctx, 'INVENTORY')).rejects.toThrow();
            mockComplete.mockResolvedValueOnce({ text: 'При хладно и влажно време [1].', usage: {} });
            const advised = await askAdvisor(ctx, 'Кога се появява жълта ръжда по пшеницата?', { includeGlobal: false });
            // The embedder was down, and the answer says how it was searched for.
            expect(advised).toMatchObject({ answer: 'При хладно и влажно време [1].', refused: false, searchMode: 'keyword' });
            expect(advised.sources.map((s) => s.id)).toEqual([rustChunkId]);
        } finally {
            await setEnabledModules(ctx, enabled);
        }
    });

    test('6. both chains still verify afterwards', async () => {
        const audit = await verifyTenantChain(TENANT_A, { client: prisma });
        expect(audit.hashedEntries).toBeGreaterThan(0);
        expect(audit).toMatchObject({ valid: true, breaks: [] });
        const ctx = ctxA();
        const stock = await runInTenantContext(ctx, (db) => verifyStockChain(db, TENANT_A));
        expect(stock).toMatchObject({ valid: true });
    });
});
