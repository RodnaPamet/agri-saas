/**
 * The trace and the advice routes, called as routes, and the trace under load
 * while the advice provider is down.
 *
 *   1. The INVENTORY module off: the trace route refuses, and the page's data
 *      with it. The gate itself is tested elsewhere; here it is the ROUTE that
 *      must ask it.
 *   2. A membership removed between a call and its retry: both routes refuse,
 *      and the advice route asks no model.
 *   3. A graph 501 wide and 13 deep, traced by as many callers as the pool has
 *      connections, beside advice questions whose embedder and model both fail:
 *      identical traces, one read per level, nothing written, nothing answered.
 *
 *   4. Many uses on many harvested fields: the use list reads each once, never
 *      each use against each harvest.
 *
 * It also REPORTS what a wide trace costs (`[trace-cost]`). Time and memory are
 * read, never gated: a shared runner's clock is not a verdict.
 */
const mockEmbed = jest.fn();
jest.mock('@/app-layer/ai/provider', () => ({
    ...jest.requireActual('@/app-layer/ai/provider'),
    getEmbeddingProvider: () => ({ embed: mockEmbed }),
    embeddingBackendConfigured: () => true,
}));
jest.mock('@/app-layer/ai/budget', () => ({
    ...jest.requireActual('@/app-layer/ai/budget'),
    assertAiSpendAllowed: jest.fn().mockResolvedValue({ ok: true }),
}));
const mockComplete = jest.fn();
jest.mock('@/app-layer/ai/routing', () => ({
    ...jest.requireActual('@/app-layer/ai/routing'),
    completeWithRouting: (...a: unknown[]) => mockComplete(...a),
}));
const mockFlag = jest.fn();
jest.mock('@/lib/feature-flags', () => ({
    ...jest.requireActual('@/lib/feature-flags'),
    isFeatureEnabled: (...a: unknown[]) => mockFlag(...a),
}));
const mockAuth = jest.fn();
jest.mock('@/auth', () => ({ auth: () => mockAuth(), authOptions: {}, buildSessionClaims: jest.fn() }));
jest.mock('next/headers', () => ({
    headers: async () => ({ get: () => null }),
    cookies: async () => ({ get: () => undefined }),
}));

import { NextRequest } from 'next/server';
import { randomUUID } from 'crypto';
import { setFlagsFromString } from 'v8';
import { runInNewContext } from 'vm';
import { MembershipStatus, Prisma, Role } from '@prisma/client';
import { GET as traceRoute } from '@/app/api/t/[tenantSlug]/inventory/lots/[lotId]/trace/route';
import { POST as askRoute } from '@/app/api/t/[tenantSlug]/knowledge/ask/route';
import { traceLot } from '@/app-layer/usecases/inventory';
import { askAdvisor } from '@/app-layer/usecases/agronomy-advisor';
import { getEnabledModules, setEnabledModules } from '@/app-layer/usecases/modules';
import { InventoryRepository } from '@/app-layer/repositories/InventoryRepository';
import { AI_CONSENT_VERSION } from '@/lib/legal/ai-consent';
import { PG_POOL_MAX } from '@/lib/db/pool-config';
import { runInTenantContext } from '@/lib/db-context';
import { TRACE_LEVEL_LINK_CAP, TRACE_MAX_DEPTH } from '@/lib/inventory/trace-walk';
import { hashForLookup } from '@/lib/security/encryption';
import { cleanUpFarms, consumeOn, ctxOf, describeFn, makeFarm, makeInputLot, makeParcel, prisma, recordHarvest, TAG, type Farm } from './harvest-farm';

jest.setTimeout(180_000);

const QUESTION = 'Кога се пръска срещу жълта ръжда по пшеницата?';
let farm: Farm;
let inputLotId = '';
let harvestLotId = '';

async function member(role: Role): Promise<string> {
    const email = `${TAG}-${randomUUID().slice(0, 6)}@example.test`;
    const user = await prisma.user.create({
        data: {
            email,
            emailHash: hashForLookup(email),
            aiConsentAt: new Date(),
            aiConsentVersion: AI_CONSENT_VERSION,
            aiExtraDataConsentAt: new Date(),
            aiExtraDataConsentVersion: AI_CONSENT_VERSION,
        },
    });
    await prisma.tenantMembership.create({
        data: { tenantId: farm.tenantId, userId: user.id, role, status: MembershipStatus.ACTIVE },
    });
    return user.id;
}
/** A session that goes on claiming the farm, as a cookie does after a removal. */
const signIn = (userId: string) =>
    mockAuth.mockResolvedValue({ user: { id: userId, tenantId: farm.tenantId, role: 'EDITOR', mfaPending: false } });

const callTrace = async (lotId: string) => {
    const res = await traceRoute(
        new NextRequest(`http://localhost/api/t/${farm.slug}/inventory/lots/${lotId}/trace`),
        { params: Promise.resolve({ tenantSlug: farm.slug, lotId }) },
    );
    return { status: res.status, body: await res.json() };
};
const callAsk = async () => {
    const res = await askRoute(
        new NextRequest(`http://localhost/api/t/${farm.slug}/knowledge/ask`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ query: QUESTION }),
        }),
        { params: Promise.resolve({ tenantSlug: farm.slug }) },
    );
    return { status: res.status, body: await res.json() };
};

/** Every row either feature could write for the farm, counted. */
async function written() {
    const where = { tenantId: farm.tenantId };
    const [lots, links, movements, audit, ai] = await Promise.all([
        prisma.inventoryLot.count({ where }),
        prisma.lotLink.count({ where }),
        prisma.stockTransaction.count({ where }),
        prisma.auditLog.count({ where }),
        prisma.aiUsageEvent.count({ where }),
    ]);
    expect(links).toBeGreaterThan(0);
    return { lots, links, movements, audit, ai };
}

beforeAll(async () => {
    farm = await makeFarm('access');
    const field = await makeParcel(farm, `F-${TAG}`);
    const input = await makeInputLot(farm, 'IN');
    await consumeOn(farm, field, input.itemId, '2026-03-01T08:00:00Z');
    inputLotId = input.lotId;
    harvestLotId = (await recordHarvest(farm, '2026-07-10T00:00:00Z', 'H', { parcelId: field })).lotId;
    await prisma.knowledgeChunk.create({
        data: {
            tenantId: farm.tenantId, source: TAG, sourceType: 'EXTERNAL', sourceRef: `${TAG}-rust`, language: 'bg',
            text: 'Жълтата ръжда по пшеницата се появява при хладно и влажно време; пръска се при флаговия лист.',
        },
    });
});
beforeEach(() => {
    mockEmbed.mockReset().mockRejectedValue(new Error('connect ECONNREFUSED 127.0.0.1:8080'));
    mockComplete.mockReset().mockResolvedValue({ text: 'При флаговия лист. [1]', usage: undefined, model: 'fake' });
    mockFlag.mockReset().mockResolvedValue(false);
    mockAuth.mockReset();
});
afterAll(async () => {
    await prisma.knowledgeChunk.deleteMany({ where: { source: TAG } }).catch(() => undefined);
    await cleanUpFarms();
});

describeFn('the trace route asks the module gate', () => {
    test('INVENTORY off: 403 MODULE_DISABLED and no lot named; on again: the same trace', async () => {
        signIn(await member(Role.EDITOR));
        const on = await callTrace(harvestLotId);
        expect(on.status).toBe(200);
        expect(on.body.ancestors.map((a: { id: string }) => a.id)).toEqual([inputLotId]);

        const ctx = ctxOf(farm);
        const modules = await getEnabledModules(ctx);
        await setEnabledModules(ctx, modules.filter((m) => m !== 'INVENTORY'));
        try {
            const off = await callTrace(harvestLotId);
            expect(off).toMatchObject({ status: 403, body: { error: { code: 'MODULE_DISABLED' } } });
            expect(JSON.stringify(off.body)).not.toContain(inputLotId);
        } finally {
            await setEnabledModules(ctx, modules);
        }
        expect(await callTrace(harvestLotId)).toEqual(on);
    });
});

describeFn('a membership removed between a call and its retry', () => {
    test('both routes refuse the retry, and no model is asked', async () => {
        const userId = await member(Role.EDITOR);
        signIn(userId);
        expect((await callTrace(inputLotId)).status).toBe(200);
        const first = await callAsk();
        expect(first.status).toBe(200);
        expect(first.body.sources.length).toBeGreaterThan(0);
        expect(mockComplete).toHaveBeenCalledTimes(1);

        await prisma.tenantMembership.updateMany({
            where: { tenantId: farm.tenantId, userId },
            data: { status: MembershipStatus.REMOVED },
        });
        mockComplete.mockClear();
        mockEmbed.mockClear();
        const trace = await callTrace(inputLotId);
        expect(trace.status).toBe(403);
        expect(JSON.stringify(trace.body)).not.toContain(harvestLotId);
        const ask = await callAsk();
        expect(ask.status).toBe(403);
        expect(ask.body).not.toHaveProperty('answer');
        expect(mockComplete).not.toHaveBeenCalled();
        expect(mockEmbed).not.toHaveBeenCalled();
    });
});

/**
 * `WIDE` links into every one of `DEEP` levels above `root` (`u`), below it
 * (`d`) or both: 501 columns, each a chain. Ids are zero-padded, so the link a cut drops is known.
 */
const WIDE = TRACE_LEVEL_LINK_CAP + 1;
const DEEP = TRACE_MAX_DEPTH + 1;
async function makeWideGraph(root: string, sides: ('u' | 'd')[]): Promise<void> {
    const levels = Array.from({ length: DEEP }, (_, i) => i + 1);
    const columns = Array.from({ length: WIDE }, (_, i) => String(i).padStart(3, '0'));
    const lot = (id: string) => ({
        id, tenantId: farm.tenantId, itemId: farm.produceItemId, unitId: farm.unitKgId, lotCode: id.toUpperCase(), quantityOnHand: 0,
    });
    await prisma.inventoryLot.createMany({
        data: [lot(root), ...levels.flatMap((l) => columns.flatMap((c) => sides.map((s) => lot(`${root}-${s}${l}-${c}`))))],
    });
    const at = (side: string, level: number, c: string) => (level === 0 ? root : `${root}-${side}${level}-${c}`);
    const links = levels.flatMap((l) =>
        columns.flatMap((c) =>
            sides.map((s) => {
                const [near, far] = [at(s, l - 1, c), at(s, l, c)];
                const id = `${root}-l${s}${String(l).padStart(2, '0')}-${c}`;
                return s === 'u' ? { id, parentLotId: far, childLotId: near } : { id, parentLotId: near, childLotId: far };
            }),
        ),
    );
    await prisma.lotLink.createMany({ data: links.map((l) => ({ ...l, tenantId: farm.tenantId, type: 'DERIVATION' as const })) });
}

describeFn('a wide, deep trace', () => {
    const wide = `${TAG}-wide`;
    const bothWays = `${TAG}-both`;
    const chain = `${TAG}-chain`;
    beforeAll(async () => {
        await makeWideGraph(wide, ['u']);
        await makeWideGraph(bothWays, ['u', 'd']);
        await prisma.inventoryLot.createMany({
            data: Array.from({ length: DEEP + 1 }, (_, i) => ({
                id: `${chain}${i}`, tenantId: farm.tenantId, itemId: farm.produceItemId, unitId: farm.unitKgId,
                lotCode: `${chain}${i}`, quantityOnHand: 0,
            })),
        });
        await prisma.lotLink.createMany({
            data: Array.from({ length: DEEP }, (_, i) => ({
                tenantId: farm.tenantId, parentLotId: `${chain}${i + 1}`, childLotId: `${chain}${i}`, type: 'DERIVATION' as const,
            })),
        });
        await prisma.$executeRawUnsafe('ANALYZE "LotLink", "InventoryLot"');
    });

    test('as many at once as the pool holds, beside advice whose provider is down: the same trace, bounded reads, no write, no answer', async () => {
        mockComplete.mockRejectedValue(new Error('answer model unavailable (503)'));
        const alone = await traceLot(ctxOf(farm), wide);
        expect(alone.completeness).toEqual({
            upstream: { status: 'TRUNCATED', reasons: ['DEPTH', 'WIDTH'] },
            downstream: { status: 'COMPLETE', reasons: [] },
        });
        expect(alone.ancestors).toHaveLength(TRACE_LEVEL_LINK_CAP * TRACE_MAX_DEPTH);

        // Alone, a question gets as far as the model: the passage is found by
        // keyword, and the outage is the model's.
        await expect(askAdvisor(ctxOf(farm), QUESTION, { includeGlobal: false })).rejects.toThrow('answer model unavailable (503)');
        expect(mockEmbed).toHaveBeenCalled();

        const before = await written();
        const reads = [
            'listParentLinks', 'listChildLinks', 'hasUnvisitedParent', 'hasUnvisitedChild', 'getLotsByIds',
            'findConsumptionFields', 'findUnharvestedUses',
        ] as const;
        const spies = reads.map((name) => jest.spyOn(InventoryRepository, name));
        let traces: PromiseSettledResult<Awaited<ReturnType<typeof traceLot>>>[];
        let advice: PromiseSettledResult<unknown>[];
        let calls: Record<string, number>;
        try {
            [traces, advice] = await Promise.all([
                Promise.allSettled(Array.from({ length: PG_POOL_MAX }, () => traceLot(ctxOf(farm), wide))),
                Promise.allSettled(Array.from({ length: PG_POOL_MAX }, () => askAdvisor(ctxOf(farm), QUESTION, { includeGlobal: false }))),
            ]);
            calls = Object.fromEntries(reads.map((name, i) => [name, spies[i].mock.calls.length]));
        } finally {
            spies.forEach((s) => s.mockRestore());
        }

        for (const t of traces) {
            expect(t.status === 'rejected' ? t.reason : null).toBeNull();
            // Compared as text: one failure must not print six thousand lots.
            expect(JSON.stringify((t as PromiseFulfilledResult<unknown>).value) === JSON.stringify(alone)).toBe(true);
        }
        expect(calls).toEqual({
            listParentLinks: TRACE_MAX_DEPTH * PG_POOL_MAX,
            listChildLinks: PG_POOL_MAX, // nothing below: one empty level
            hasUnvisitedParent: PG_POOL_MAX,
            hasUnvisitedChild: 0,
            getLotsByIds: 2 * PG_POOL_MAX, // the root, then every lot at once
            findConsumptionFields: PG_POOL_MAX,
            findUnharvestedUses: PG_POOL_MAX,
        });
        // Every question failed. Which way depends on the load: the model's own
        // outage, or no connection within the wait while the traces hold them.
        expect(advice.map((a) => a.status)).toEqual(Array(PG_POOL_MAX).fill('rejected'));
        console.log(`[trace-drill] traces=${traces.length} advice-failed=${advice.length} model-asked=${mockComplete.mock.calls.length}`);
        expect(await written()).toEqual(before);
    });

    test('what it costs, reported', async () => {
        setFlagsFromString('--expose_gc');
        const gc = runInNewContext('gc') as () => void;
        // The recorded figures are from 20 runs: TRACE_COST_RUNS=20.
        const runs = Number(process.env.TRACE_COST_RUNS ?? 3);
        const cost = async (lotId: string) => {
            const ms: number[] = [];
            let peakMb = 0;
            let bytes = 0;
            for (let i = 0; i < runs; i++) {
                gc();
                const start = process.memoryUsage().heapUsed;
                const sampler = setInterval(() => {
                    peakMb = Math.max(peakMb, (process.memoryUsage().heapUsed - start) / 1e6);
                }, 2);
                const t0 = performance.now();
                const result = await traceLot(ctxOf(farm), lotId);
                ms.push(performance.now() - t0);
                peakMb = Math.max(peakMb, (process.memoryUsage().heapUsed - start) / 1e6);
                clearInterval(sampler);
                bytes = JSON.stringify(result).length;
            }
            ms.sort((a, b) => a - b);
            const p = (q: number) => Math.round(ms[Math.min(ms.length - 1, Math.ceil(q * ms.length) - 1)]);
            return `runs=${runs} p50=${p(0.5)}ms p95=${p(0.95)}ms max=${p(1)}ms heap-peak=+${peakMb.toFixed(1)}MB response=${(bytes / 1e6).toFixed(2)}MB`;
        };
        console.log(`[trace-cost] 13-deep chain: ${await cost(`${chain}0`)}`);
        console.log(`[trace-cost] 501 links at 13 levels both ways, ${2 * TRACE_LEVEL_LINK_CAP * TRACE_MAX_DEPTH} lots listed: ${await cost(bothWays)}`);
    });
});

/** Stock used on many fields, each harvested many times: a few seasons of a large farm. */
describeFn('the uses of a lot spread on many harvested fields', () => {
    // The recorded figure is from the large one: TRACE_COST_LARGE=1.
    const [FIELDS, USES, HARVESTS] = process.env.TRACE_COST_LARGE ? [400, 18, 60] : [60, 6, 40];
    let lotId: string;

    beforeAll(async () => {
        const { tenantId, ownerId } = farm;
        lotId = (await makeInputLot(farm, 'SPREAD')).lotId;
        const id = (kind: string) => Prisma.raw(`'${TAG}-${kind}-' || f`);
        const each = (n: number) => Prisma.sql`generate_series(1, ${FIELDS}::int) f, generate_series(1, ${n}::int) n`;
        const task = await prisma.task.create({ data: { tenantId, title: 'Spread', createdByUserId: ownerId } });
        // The tables as another farm left them, and the planner's figures for them. With a
        // few hundred lines in all it reads them whole for each lookup, which costs
        // nothing there and counted here as thousands of rows (#4089).
        const other = await makeFarm('others');
        const othersTask = await prisma.task.create({ data: { tenantId: other.tenantId, title: 'Others', createdByUserId: other.ownerId } });
        await prisma.$executeRaw`
            INSERT INTO "Parcel" ("id", "tenantId", "locationId", "name", "areaHa", "updatedAt")
            SELECT ${id('x')}, ${other.tenantId}, ${other.locationId}, 'Other ' || f, 1, now() FROM generate_series(1, 5000) f`;
        await prisma.$executeRaw`
            INSERT INTO "OperationParcel" ("id", "tenantId", "taskId", "parcelId", "status", "updatedAt")
            SELECT ${id('y')}, ${other.tenantId}, ${othersTask.id}, ${id('x')}, 'DONE', now() FROM generate_series(1, 5000) f`;
        await prisma.$executeRawUnsafe('ANALYZE');
        await prisma.$executeRaw`
            INSERT INTO "Parcel" ("id", "tenantId", "locationId", "name", "areaHa", "updatedAt")
            SELECT ${id('p')}, ${tenantId}, ${farm.locationId}, 'Spread ' || f, 1, now() FROM generate_series(1, ${FIELDS}::int) f`;
        await prisma.$executeRaw`
            INSERT INTO "OperationParcel" ("id", "tenantId", "taskId", "parcelId", "status", "updatedAt")
            SELECT ${id('o')}, ${tenantId}, ${task.id}, ${id('p')}, 'DONE', now() FROM generate_series(1, ${FIELDS}::int) f`;
        // One harvest a day from 2 February 2020; one use a week from 8 March, the last after every harvest.
        await prisma.$executeRaw`
            INSERT INTO "LogEntry" ("id", "treatmentGroupId", "tenantId", "type", "status", "title", "occurredAt", "operationParcelId", "createdByUserId", "updatedAt")
            SELECT ${id('u')} || '-' || n, gen_random_uuid()::text, ${tenantId}, 'INPUT_APPLICATION', 'DONE', 'Used', timestamp '2020-03-01' + n * interval '7 days', ${id('o')}, ${ownerId}, now()
            FROM ${each(USES)}`;
        await prisma.$executeRaw`
            INSERT INTO "LogEntry" ("id", "treatmentGroupId", "tenantId", "type", "status", "title", "occurredAt", "createdByUserId", "updatedAt")
            SELECT ${id('h')} || '-' || n, gen_random_uuid()::text, ${tenantId}, 'HARVEST', 'DONE', 'Harvested', timestamp '2020-02-01' + n * interval '1 day', ${ownerId}, now()
            FROM ${each(HARVESTS)}`;
        await prisma.$executeRaw`
            INSERT INTO "InventoryLot" ("id", "tenantId", "itemId", "unitId", "lotCode", "quantityOnHand", "attributesJson", "updatedAt")
            SELECT ${id('h')} || '-' || n, ${tenantId}, ${farm.produceItemId}, ${farm.unitKgId}, ${id('h')} || '-' || n, 0,
                   jsonb_build_object('harvestedFromParcelId', ${id('p')}, 'derivationWindow', jsonb_build_object('version', 2, 'previousHarvestAt', '2020-01-01T00:00:00.000Z')), now()
            FROM ${each(HARVESTS)}`;
        await prisma.$executeRaw`
            INSERT INTO "StockTransaction" ("id", "tenantId", "lotId", "type", "quantityDelta", "unitId", "logEntryId", "occurredAt", "entryHash")
            SELECT ${id('u')} || '-' || n, ${tenantId}, ${lotId}, 'CONSUMPTION'::"StockTransactionType", -1, ${farm.unitLId}, ${id('u')} || '-' || n, now(), 'fixture' FROM ${each(USES)}
            UNION ALL
            SELECT ${id('h')} || '-' || n, ${tenantId}, ${id('h')} || '-' || n, 'HARVEST_IN'::"StockTransactionType", 1, ${farm.unitKgId}, ${id('h')} || '-' || n, now(), 'fixture' FROM ${each(HARVESTS)}`;
        await prisma.$executeRaw`
            INSERT INTO "LotLink" ("id", "tenantId", "parentLotId", "childLotId", "type")
            SELECT ${id('l')} || '-' || n, ${tenantId}, ${lotId}, ${id('h')} || '-' || n, 'DERIVATION' FROM ${each(HARVESTS)}`;
    });

    // A new farm's rows are in tables the planner has figures for, and it has none for
    // that farm. The lookup of a harvest's links read all of them each time then.
    test.each([['before the planner has seen the farm', false], ['after', true]])(
        'each use and each harvest is read a fixed number of times, %s', async (_when, analysed) => {
        if (analysed) await prisma.$executeRawUnsafe('ANALYZE');
        interface PlanNode { 'Shared Hit Blocks': number; 'Shared Read Blocks': number; 'Actual Rows': number; 'Actual Loops': number; 'Rows Removed by Join Filter'?: number; 'Rows Removed by Filter'?: number; 'Relation Name'?: string; 'Index Name'?: string; 'Index Cond'?: string; Filter?: string; Plans?: PlanNode[] }
        const ctx = ctxOf(farm);
        // Rows a node handled, including those it read and threw away.
        const handled = (n: PlanNode): number =>
            n['Actual Loops'] * (n['Actual Rows'] + (n['Rows Removed by Join Filter'] ?? 0) + (n['Rows Removed by Filter'] ?? 0)) +
            (n.Plans ?? []).reduce((sum, p) => sum + handled(p), 0);
        const work = await runInTenantContext(ctx, async (db) => {
            const plans: PlanNode[] = [];
            const explaining = {
                $queryRaw: async (q: Prisma.Sql) => {
                    const [row] = await db.$queryRaw<{ 'QUERY PLAN': { Plan: PlanNode }[] }[]>(
                        Prisma.sql`EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) ${q}`,
                    );
                    plans.push(row['QUERY PLAN'][0].Plan);
                    return [];
                },
            };
            await InventoryRepository.findUnharvestedUses(explaining as unknown as typeof db, ctx, [lotId], lotId);
            expect(plans).toHaveLength(1);
            const [plan] = plans;
            const nodes = (n: PlanNode): PlanNode[] => [n, ...(n.Plans ?? []).flatMap(nodes)];
            // One row looked up by its id, once for each use or harvest: with the farm
            // compared in the same scan the planner may take the farm's index, and on
            // figures that fool it reads half the farm's rows each time (#3988: 3.9
            // million rows). Row security's own comparison has no constant in it.
            const byFarm = nodes(plan).filter((n) => n['Relation Name'] && n['Actual Loops'] > FIELDS
                && `${n['Index Cond'] ?? ''} ${n.Filter ?? ''}`.includes(`'${ctx.tenantId}'`));
            expect(byFarm.map((n) => `${n['Relation Name']} ${n['Index Name'] ?? ''}`)).toEqual([]);
            const widest = nodes(plan).map((n) => ({ n, rows: handled({ ...n, Plans: [] }) })).sort((a, b) => b.rows - a.rows).slice(0, 4);
            console.log(`[trace-plan] ${widest.map(({ n, rows }) => `${rows} ${n['Relation Name'] ?? 'join'} ${n['Index Name'] ?? ''} x${n['Actual Loops']}`).join('; ')}`);
            return { rows: handled(plan), pages: plan['Shared Hit Blocks'] + plan['Shared Read Blocks'] };
        });
        const rows = FIELDS * (USES + HARVESTS);
        console.log(`[trace-uses] ${FIELDS * USES} uses, ${FIELDS * HARVESTS} harvests: ${work.rows} rows handled, ${work.pages} pages read`);
        // Comparing every use with every harvest handles hundreds of times the rows.
        expect(work.rows).toBeLessThan(60 * rows);
        // An index that finds the farm and not the lot throws its rows away uncounted; the pages say so.
        expect(work.pages).toBeLessThan(30 * rows);
    });

    test('the answer over all of them, and what it costs, reported', async () => {
        const ms: number[] = [];
        let trace!: Awaited<ReturnType<typeof traceLot>>;
        for (let i = 0; i < 5; i++) {
            const t0 = performance.now();
            trace = await traceLot(ctxOf(farm), lotId);
            ms.push(Math.round(performance.now() - t0));
        }
        console.log(`[trace-cost] ${FIELDS * USES} uses on ${FIELDS} fields, ${FIELDS * HARVESTS} harvests, 5 runs: ${ms.join(' ')} ms`);
        expect(trace.unharvestedUses).toHaveLength(FIELDS);
        expect(trace.unharvestedUses.every((u) => !u.harvestedSince && !u.harvestedSameDay)).toBe(true);
    });
});
