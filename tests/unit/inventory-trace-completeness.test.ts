/**
 * Lot-trace completeness — the cut fixtures (A0′ of
 * docs/reasoning/ROADMAP.md).
 *
 * `traceLot` walks the genealogy breadth-first with two bounds: a depth
 * of 12 levels and a 500-link read per level. This file builds the graphs
 * that sit on and past those bounds, through a FAKE genealogy store that
 * plays the repository's role over an in-memory link list, and records
 * what the trace reports about them.
 *
 * BASELINE (measured at a7ddddc376, the revision before completeness was
 * reported, and recorded in docs/implementation-notes/
 * 2026-12-13-lot-trace-completeness.md): a cut graph came back
 * indistinguishable from a whole one — a 13-deep chain read exactly as a
 * 12-deep one, 501 parents as 500, and the response carried no
 * completeness field, so the false-complete rate on the four cut fixtures
 * was 100%. These tests assert what replaced it: each direction says
 * COMPLETE or TRUNCATED with its reason, at the same level-read counts,
 * plus at most one probe per direction and only at the depth bound.
 */
import { makeRequestContext } from '../helpers/make-context';

const fakeDb = {
    parcel: { findMany: jest.fn().mockResolvedValue([]) },
    lotDocument: { findMany: jest.fn().mockResolvedValue([]) },
};
jest.mock('@/lib/db-context', () => ({
    runInTenantContext: (_ctx: unknown, fn: (db: unknown) => unknown) => fn(fakeDb),
}));

const getLotsByIds = jest.fn();
const listParentLinks = jest.fn();
const listChildLinks = jest.fn();
const findConsumptionFields = jest.fn();
const findUnharvestedUses = jest.fn();
const hasUnvisitedParent = jest.fn();
const hasUnvisitedChild = jest.fn();
jest.mock('@/app-layer/repositories/InventoryRepository', () => ({
    InventoryRepository: {
        getLotsByIds,
        listParentLinks,
        listChildLinks,
        findConsumptionFields,
        findUnharvestedUses,
        hasUnvisitedParent,
        hasUnvisitedChild,
    },
}));

// The operator's half of a cut (A5): a log line and a count. Both keep their
// real behaviour apart from the two calls a test reads.
const mockTraceTruncated = jest.fn();
jest.mock('@/lib/observability/metrics', () => ({
    ...jest.requireActual('@/lib/observability/metrics'),
    recordTraceTruncated: (...a: unknown[]) => mockTraceTruncated(...a),
}));
const mockLoggerInfo = jest.fn();
jest.mock('@/lib/observability/logger', () => {
    const actual = jest.requireActual('@/lib/observability/logger');
    return {
        ...actual,
        logger: {
            ...actual.logger,
            info: (...a: unknown[]) => mockLoggerInfo(...a),
        },
    };
});

import { traceLot } from '@/app-layer/usecases/inventory';

// ─── The fake genealogy store ─────────────────────────────────────────

type Link = { id: string; parentLotId: string; childLotId: string; type: string; note?: string | null };

/** The repository's default per-level read cap. */
const REPO_TAKE = 500;

function lot(id: string) {
    return {
        id,
        lotCode: id.toUpperCase(),
        quantityOnHand: 0,
        attributesJson: null,
        withdrawnAt: null,
        receivedAt: null,
        item: { id: `item-${id}`, name: `Item ${id}`, category: 'SEED' },
        unit: { id: 'u', symbol: 'kg' },
    };
}

/**
 * Install a genealogy. Each level read returns the matching links in link-id
 * order (the repository's `orderBy: { id: 'asc' }`), capped at the `take`
 * the caller passed. The probes answer the repository's question exactly:
 * does any frontier lot have a neighbour outside the visited set?
 */
function installGraph(links: Link[], reorder: (rows: Link[]) => Link[] = (rows) => rows) {
    const ordered = [...links].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    // `reorder` permutes what a level read RETURNS (after the cap), to stand
    // for a read whose row order the walk must not depend on.
    listParentLinks.mockImplementation((_db: unknown, _ctx: unknown, childIds: string[], take = REPO_TAKE) => {
        const want = new Set(childIds);
        return Promise.resolve(reorder(ordered.filter((l) => want.has(l.childLotId)).slice(0, take)));
    });
    listChildLinks.mockImplementation((_db: unknown, _ctx: unknown, parentIds: string[], take = REPO_TAKE) => {
        const want = new Set(parentIds);
        return Promise.resolve(reorder(ordered.filter((l) => want.has(l.parentLotId)).slice(0, take)));
    });
    hasUnvisitedParent.mockImplementation((_db: unknown, _ctx: unknown, childIds: string[], visited: string[]) => {
        const want = new Set(childIds);
        const seen = new Set(visited);
        return Promise.resolve(ordered.some((l) => want.has(l.childLotId) && !seen.has(l.parentLotId)));
    });
    hasUnvisitedChild.mockImplementation((_db: unknown, _ctx: unknown, parentIds: string[], visited: string[]) => {
        const want = new Set(parentIds);
        const seen = new Set(visited);
        return Promise.resolve(ordered.some((l) => want.has(l.parentLotId) && !seen.has(l.childLotId)));
    });
}

let seq = 0;
const link = (parent: string, child: string, type = 'DERIVATION'): Link => ({
    id: `l${String(seq++).padStart(6, '0')}`,
    parentLotId: parent,
    childLotId: child,
    type,
});

/** R ← u1 ← u2 ← … ← un : `n` ancestors, upward chain. */
const upChain = (n: number) => Array.from({ length: n }, (_, i) => link(`u${i + 1}`, i === 0 ? 'R' : `u${i}`));
/** R → d1 → d2 → … → dn : `n` descendants, downward chain. */
const downChain = (n: number) => Array.from({ length: n }, (_, i) => link(i === 0 ? 'R' : `d${i}`, `d${i + 1}`));
/** `n` parents of R at one level. */
const upFan = (n: number) => Array.from({ length: n }, (_, i) => link(`p${i}`, 'R'));
/** `n` children of R at one level. */
const downFan = (n: number) => Array.from({ length: n }, (_, i) => link('R', `c${i}`));

const ctx = makeRequestContext('EDITOR', { userId: 'u1', tenantId: 't1', tenantSlug: 'acme' });

beforeEach(() => {
    jest.clearAllMocks();
    seq = 0;
    fakeDb.parcel.findMany.mockResolvedValue([]);
    fakeDb.lotDocument.findMany.mockResolvedValue([]);
    getLotsByIds.mockImplementation((_db: unknown, _ctx: unknown, ids: string[]) => ids.map(lot));
    findConsumptionFields.mockResolvedValue({ pairs: [], truncated: false });
    findUnharvestedUses.mockResolvedValue({ uses: [], truncated: false });
});

const complete = { status: 'COMPLETE', reasons: [] };
const truncated = (...reasons: string[]) => ({ status: 'TRUNCATED', reasons });
/** Every repository read the walk made, by kind. */
const reads = () => ({
    parentLevels: listParentLinks.mock.calls.length,
    childLevels: listChildLinks.mock.calls.length,
    parentProbes: hasUnvisitedParent.mock.calls.length,
    childProbes: hasUnvisitedChild.mock.calls.length,
});

describe('traceLot completeness — depth', () => {
    it('a chain ending exactly at depth 12 is COMPLETE (the probe finds nothing past it)', async () => {
        installGraph(upChain(12));
        const r = await traceLot(ctx, 'R');
        expect(r.ancestors).toHaveLength(12);
        expect(r.completeness.upstream).toEqual(complete);
        // Same 12 level reads as before, plus exactly one probe at the bound.
        expect(reads()).toEqual({ parentLevels: 12, childLevels: 1, parentProbes: 1, childProbes: 0 });
    });

    it('a 13-deep upward chain is TRUNCATED by DEPTH, at the same 12 level reads', async () => {
        installGraph(upChain(13));
        const r = await traceLot(ctx, 'R');
        expect(r.ancestors).toHaveLength(12);
        expect(r.completeness.upstream).toEqual(truncated('DEPTH'));
        expect(r.completeness.downstream).toEqual(complete);
        expect(reads()).toEqual({ parentLevels: 12, childLevels: 1, parentProbes: 1, childProbes: 0 });
    });

    it('a 13-deep downward chain is TRUNCATED by DEPTH', async () => {
        installGraph(downChain(13));
        const r = await traceLot(ctx, 'R');
        expect(r.descendants).toHaveLength(12);
        expect(r.completeness.downstream).toEqual(truncated('DEPTH'));
        expect(r.completeness.upstream).toEqual(complete);
        expect(reads()).toEqual({ parentLevels: 1, childLevels: 12, parentProbes: 0, childProbes: 1 });
    });

    it('chains of 11 issue no probe — the frontier empties before the bound', async () => {
        installGraph([...upChain(11), ...downChain(11)]);
        const r = await traceLot(ctx, 'R');
        expect(r.completeness).toEqual({ upstream: complete, downstream: complete });
        expect(reads()).toEqual({ parentLevels: 12, childLevels: 12, parentProbes: 0, childProbes: 0 });
    });

    it('a last level whose parents were all visited is COMPLETE, not a hidden continuation', async () => {
        // X → R directly, and X → u12 → … → u1 → R: at the bound u12's only
        // parent is X, visited at depth 1.
        installGraph([...upChain(12), link('X', 'R'), link('X', 'u12')]);
        const r = await traceLot(ctx, 'R');
        expect(r.completeness.upstream).toEqual(complete);
        expect(reads().parentProbes).toBe(1);
    });

    it('a cycle closing at depth 12 is COMPLETE (writers cannot make one; the walk still must not lie)', async () => {
        installGraph([...upChain(12), link('R', 'u12')]);
        const r = await traceLot(ctx, 'R');
        expect(r.completeness.upstream).toEqual(complete);
        expect(r.ancestors.map((a) => a.id)).not.toContain('R');
    });
});

describe('traceLot completeness — width', () => {
    it('501 parents at one level: 500 used, TRUNCATED by WIDTH, same 2 level reads, no probe', async () => {
        installGraph(upFan(501));
        const r = await traceLot(ctx, 'R');
        expect(r.ancestors).toHaveLength(500);
        expect(r.edges).toHaveLength(500);
        expect(r.completeness.upstream).toEqual(truncated('WIDTH'));
        expect(reads()).toEqual({ parentLevels: 2, childLevels: 1, parentProbes: 0, childProbes: 0 });
        // The one-past read: 501 asked for, so a cap is observed, not assumed.
        expect(listParentLinks.mock.calls[0][3]).toBe(501);
    });

    it('the 500 used are the first 500 by link id — the same ones every read', async () => {
        installGraph(upFan(501));
        const r = await traceLot(ctx, 'R');
        expect(r.ancestors.map((a) => a.id)).toEqual(Array.from({ length: 500 }, (_, i) => `p${i}`));
    });

    it('exactly 500 parents is COMPLETE — the cap is not reached', async () => {
        installGraph(upFan(500));
        const r = await traceLot(ctx, 'R');
        expect(r.ancestors).toHaveLength(500);
        expect(r.completeness.upstream).toEqual(complete);
    });

    it('501 children at one level is TRUNCATED by WIDTH', async () => {
        installGraph(downFan(501));
        const r = await traceLot(ctx, 'R');
        expect(r.descendants).toHaveLength(500);
        expect(r.completeness.downstream).toEqual(truncated('WIDTH'));
    });

    it('a graph cut both ways names both bounds, DEPTH before WIDTH', async () => {
        installGraph([...upChain(13), ...Array.from({ length: 501 }, (_, i) => link(`w${i}`, 'u3'))]);
        const r = await traceLot(ctx, 'R');
        expect(r.completeness.upstream).toEqual(truncated('DEPTH', 'WIDTH'));
    });
});

describe('traceLot completeness — a harvest that linked fewer lots than its season held', () => {
    const cutHarvest = (id: string) => (_db: unknown, _ctx: unknown, ids: string[]) =>
        ids.map((x) => ({
            ...lot(x),
            attributesJson:
                x === id
                    ? { harvestedFromParcelId: 'p1', derivationWindow: { version: 2, previousHarvestAt: null, truncated: true } }
                    : null,
        }));

    it('is TRUNCATED by DERIVATION, upstream only, at no extra read', async () => {
        installGraph([link('H', 'R'), link('S', 'H')]);
        getLotsByIds.mockImplementation(cutHarvest('H'));
        const r = await traceLot(ctx, 'R');
        expect(r.completeness).toEqual({ upstream: truncated('DERIVATION'), downstream: complete });
        expect(reads()).toEqual({ parentLevels: 3, childLevels: 1, parentProbes: 0, childProbes: 0 });
    });

    it('does not make the walk DOWN from an input incomplete: every harvest it reached is listed', async () => {
        installGraph([link('R', 'H')]);
        getLotsByIds.mockImplementation(cutHarvest('H'));
        const r = await traceLot(ctx, 'R');
        expect(r.completeness).toEqual({ upstream: complete, downstream: complete });
    });
});

describe('traceLot — whether a harvest named its field', () => {
    it('says no only for a harvest recorded without one, and nothing for a lot no harvest is known to have made', async () => {
        const window = { version: 2, previousHarvestAt: null };
        const attributes: Record<string, unknown> = {
            R: { derivationWindow: window },
            H: { harvestedFromParcelId: 'p1', derivationWindow: window },
        };
        installGraph([link('H', 'R'), link('S', 'H')]);
        getLotsByIds.mockImplementation((_db: unknown, _ctx: unknown, ids: string[]) =>
            ids.map((id) => ({ ...lot(id), attributesJson: attributes[id] ?? null })),
        );
        const r = await traceLot(ctx, 'R');
        expect(r.root.harvestFieldRecorded).toBe(false);
        expect(Object.fromEntries(r.ancestors.map((a) => [a.id, a.harvestFieldRecorded]))).toEqual({ H: true, S: null });
    });
});

describe('traceLot — the field list says when it was cut', () => {
    it('fieldsTruncated is the repository’s fact, and never touches lot completeness', async () => {
        installGraph(upFan(1));
        findConsumptionFields.mockResolvedValue({ pairs: [{ lotId: 'R', parcelId: 'f1' }], truncated: true });
        fakeDb.parcel.findMany.mockResolvedValue([{ id: 'f1', name: 'North', locationId: 'l1' }]);
        const r = await traceLot(ctx, 'R');
        expect(r.fieldsTruncated).toBe(true);
        expect(r.root.fields.map((f) => f.id)).toEqual(['f1']);
        expect(r.completeness).toEqual({ upstream: complete, downstream: complete });
        expect(findConsumptionFields).toHaveBeenCalledTimes(1);
    });
});

describe('traceLot — a reached lot whose own record is not found', () => {
    const without = (...gone: string[]) => (_db: unknown, _ctx: unknown, ids: string[]) =>
        ids.filter((id) => !gone.includes(id)).map(lot);

    it('cuts the direction it is in by MISSING_LOT, keeps its link, and logs it', async () => {
        installGraph([link('H', 'R'), link('S', 'H'), link('R', 'D')]);
        getLotsByIds.mockImplementation(without('H'));
        const r = await traceLot(ctx, 'R');
        expect(r.ancestors.map((a) => a.id)).toEqual(['S']);
        expect(r.completeness).toEqual({ upstream: truncated('MISSING_LOT'), downstream: complete });
        // The relation is still stated: H is in the links, and on the path to S.
        expect(r.edges.map((e) => [e.parentLotId, e.childLotId])).toEqual([['H', 'R'], ['S', 'H'], ['R', 'D']]);
        expect(r.ancestors[0].witness!.lotIds).toEqual(['R', 'H', 'S']);
        expect(mockLoggerInfo).toHaveBeenCalledWith('lot trace cut', expect.objectContaining({ upstream: 'MISSING_LOT' }));
    });

    it('says it downstream too, after the walk’s own bounds', async () => {
        installGraph(downFan(501));
        getLotsByIds.mockImplementation(without('c7'));
        const r = await traceLot(ctx, 'R');
        expect(r.descendants).toHaveLength(499);
        expect(r.completeness).toEqual({ upstream: complete, downstream: truncated('WIDTH', 'MISSING_LOT') });
    });
});

describe('traceLot — quantities', () => {
    it('a diamond in litres and kilograms lists each lot once with its own balance, and no total', async () => {
        // S (120 L) → A (80 kg), B (40 kg) → R. Two paths reach S; its 120 L are still 120 L.
        installGraph([link('S', 'A'), link('S', 'B'), link('A', 'R'), link('B', 'R')]);
        const stock: Record<string, [number, string]> = { R: [100, 'kg'], A: [80, 'kg'], B: [40, 'kg'], S: [120, 'L'] };
        getLotsByIds.mockImplementation((_db: unknown, _ctx: unknown, ids: string[]) =>
            ids.map((id) => ({ ...lot(id), quantityOnHand: stock[id][0], unit: { id: stock[id][1], symbol: stock[id][1] } })),
        );
        const r = await traceLot(ctx, 'R');
        expect([r.root, ...r.ancestors].map((n) => [n.id, n.quantityOnHand, n.unitSymbol]).sort()).toEqual([
            ['A', 80, 'kg'], ['B', 40, 'kg'], ['R', 100, 'kg'], ['S', 120, 'L'],
        ]);
        // No member of the answer adds quantities up: across units there is no such number.
        expect(Object.keys(r).sort()).toEqual([
            'ancestors', 'completeness', 'descendants', 'documents', 'documentsTruncated', 'documentsWithheld', 'earlyHarvests', 'earlyHarvestsTruncated', 'edges',
            'fieldsTruncated', 'root', 'unclearHarvests', 'unharvestedUses', 'unharvestedUsesTruncated',
        ]);
    });
});

describe('traceLot — names do not steer it', () => {
    it('renamed lots and products give the same lots, depths and paths', async () => {
        const links = [...upChain(4), link('X', 'R'), link('X', 'u3'), ...downChain(2)];
        const shape = async () => {
            installGraph(links);
            const r = await traceLot(ctx, 'R');
            return {
                nodes: [...r.ancestors, ...r.descendants].map((n) => [n.id, n.depth, n.witness]),
                edges: r.edges,
                completeness: r.completeness,
            };
        };
        const before = await shape();
        getLotsByIds.mockImplementation((_db: unknown, _ctx: unknown, ids: string[]) =>
            // Codes reversed in sort order, and one name for every product.
            ids.map((id) => ({ ...lot(id), lotCode: `ZZ-${99 - id.charCodeAt(id.length - 1)}`, item: { id: 'i', name: 'Same', category: 'SEED' } })),
        );
        expect(await shape()).toEqual(before);
    });
});

describe('traceLot — how a harvest’s input came to be linked', () => {
    it('reads it off the link, never guesses an older one, and says nothing of a blend', async () => {
        installGraph([
            { ...link('F', 'R'), note: 'origin:field' },
            { ...link('N', 'R'), note: 'origin:named' },
            { ...link('O', 'R'), note: null },
            { ...link('M', 'R', 'MERGE'), note: null },
        ]);
        const r = await traceLot(ctx, 'R');
        const expected = { F: 'FIELD', N: 'NAMED', O: 'NOT_RECORDED', M: null };
        expect(Object.fromEntries(r.ancestors.map((a) => [a.id, a.witness!.steps[0].origin]))).toEqual(expected);
        expect(Object.fromEntries(r.edges.map((e) => [e.parentLotId, e.origin]))).toEqual(expected);
        expect(r.edges.find((e) => e.parentLotId === 'M')!.seasonState).toBeNull();
    });
});

describe('traceLot — uses with no harvest', () => {
    it('asks once, for the traced lot and those below it, and names the fields in the one field read', async () => {
        installGraph([link('S', 'R'), link('R', 'D')]);
        const at = new Date('2026-03-01T08:00:00Z');
        findUnharvestedUses.mockResolvedValue({
            uses: [{ lotId: 'R', parcelId: 'f1', lastUsedAt: at, harvestedSince: false, harvestedSameDay: true }],
            truncated: true,
        });
        fakeDb.parcel.findMany.mockResolvedValue([{ id: 'f1', name: 'North' }]);
        const r = await traceLot(ctx, 'R');
        expect(findUnharvestedUses.mock.calls.map((c) => c.slice(2))).toEqual([[['R', 'D'], 'R']]);
        expect(r.unharvestedUses).toEqual([
            { lotId: 'R', field: { id: 'f1', name: 'North' }, lastUsedAt: at, harvestedSince: false, harvestedSameDay: true },
        ]);
        expect(r.unharvestedUsesTruncated).toBe(true);
        expect(fakeDb.parcel.findMany).toHaveBeenCalledTimes(1);
    });
});

describe('traceLot completeness — the measured rates', () => {
    it('false-complete rate on the four cut fixtures is 0% (was 100%)', async () => {
        const cutFixtures = [upChain(13), downChain(13), upFan(501), downFan(501)];
        let falseComplete = 0;
        for (const links of cutFixtures) {
            installGraph(links);
            const r = await traceLot(ctx, 'R');
            if (r.completeness.upstream.status === 'COMPLETE' && r.completeness.downstream.status === 'COMPLETE') {
                falseComplete += 1;
            }
        }
        expect(falseComplete / cutFixtures.length).toBe(0);
    });

    it('no whole fixture is reported cut (false-truncated rate 0%)', async () => {
        const wholeFixtures = [
            upChain(12),
            downChain(12),
            upFan(500),
            downFan(500),
            [link('S', 'A'), link('S', 'B'), link('A', 'R'), link('B', 'R')],
            [link('L1', 'B1', 'MERGE'), link('L2', 'B1', 'MERGE'), link('B1', 'R', 'MERGE')],
        ];
        for (const links of wholeFixtures) {
            installGraph(links);
            const r = await traceLot(ctx, 'R');
            expect(r.completeness).toEqual({ upstream: complete, downstream: complete });
        }
    });
});

describe('traceLot — a cut is reported to the operator (A5)', () => {
    const cutLines = () => mockLoggerInfo.mock.calls.filter(([msg]) => msg === 'lot trace cut');

    it('a cut trace writes one log line, with ids and reasons only, and one count per cut direction', async () => {
        installGraph([...upChain(13), ...downFan(501)]);
        await traceLot(ctx, 'R');
        expect(cutLines()).toEqual([
            ['lot trace cut', { component: 'inventory', lotId: 'R', upstream: 'DEPTH', downstream: 'WIDTH', fields: 'COMPLETE' }],
        ]);
        expect(mockTraceTruncated.mock.calls).toEqual([
            [{ direction: 'upstream', reason: 'DEPTH' }],
            [{ direction: 'downstream', reason: 'WIDTH' }],
        ]);
    });

    it('every trace writes one line with its size and reads, and no name', async () => {
        installGraph([...upChain(13), ...downChain(3)]);
        const r = await traceLot(ctx, 'R');
        const lines = mockLoggerInfo.mock.calls.filter(([msg]) => msg === 'lot traced');
        expect(lines).toEqual([
            ['lot traced', {
                component: 'inventory',
                lotId: 'R',
                nodes: 1 + r.ancestors.length + r.descendants.length,
                // 12 levels up and the probe past them, 4 levels down.
                walkReads: 17,
                walkMs: expect.any(Number),
            }],
        ]);
    });

    it('a trace cut one way names the whole direction COMPLETE', async () => {
        installGraph(upFan(501));
        await traceLot(ctx, 'R');
        expect(cutLines()).toEqual([
            ['lot trace cut', { component: 'inventory', lotId: 'R', upstream: 'WIDTH', downstream: 'COMPLETE', fields: 'COMPLETE' }],
        ]);
        expect(mockTraceTruncated).toHaveBeenCalledTimes(1);
    });

    it('a cut field list is logged on its own, and counts no direction', async () => {
        installGraph(upFan(1));
        findConsumptionFields.mockResolvedValue({ pairs: [], truncated: true });
        await traceLot(ctx, 'R');
        expect(cutLines()).toEqual([
            ['lot trace cut', { component: 'inventory', lotId: 'R', upstream: 'COMPLETE', downstream: 'COMPLETE', fields: 'CUT' }],
        ]);
        expect(mockTraceTruncated).not.toHaveBeenCalled();
    });

    it('a whole trace says nothing, at either bound', async () => {
        for (const links of [upChain(12), downChain(12), upFan(500), downFan(500)]) {
            installGraph(links);
            await traceLot(ctx, 'R');
        }
        expect(cutLines()).toEqual([]);
        expect(mockTraceTruncated).not.toHaveBeenCalled();
    });
});

describe('traceLot — the traversal itself is unchanged', () => {
    it('a diamond yields one distinct node with two edges into it, at its shorter depth', async () => {
        // Upward: S → A → R and S → B → R.
        installGraph([link('S', 'A'), link('S', 'B'), link('A', 'R'), link('B', 'R')]);
        const up = await traceLot(ctx, 'R');
        expect(up.ancestors.map((a) => a.id).sort()).toEqual(['A', 'B', 'S']);
        expect(up.edges.filter((e) => e.parentLotId === 'S')).toHaveLength(2);
        expect(Object.fromEntries(up.ancestors.map((a) => [a.id, a.depth]))).toEqual({ A: 1, B: 1, S: 2 });
        expect(up.root.depth).toBe(0);
    });

    it('a diamond downward: two paths to one harvest give one harvest node and two edges into it', async () => {
        installGraph([link('R', 'A'), link('R', 'B'), link('A', 'H'), link('B', 'H')]);
        const down = await traceLot(ctx, 'R');
        expect(down.descendants.map((d) => d.id).sort()).toEqual(['A', 'B', 'H']);
        expect(down.edges.filter((e) => e.childLotId === 'H')).toHaveLength(2);
        expect(down.descendants.find((d) => d.id === 'H')!.depth).toBe(2);
    });

    it('a MERGE chain is walked and keeps its edge type, in the same 3 level reads', async () => {
        installGraph([link('L1', 'B1', 'MERGE'), link('L2', 'B1', 'MERGE'), link('B1', 'R', 'MERGE'), link('L3', 'R', 'MERGE')]);
        const up = await traceLot(ctx, 'R');
        expect(up.ancestors.map((a) => a.id).sort()).toEqual(['B1', 'L1', 'L2', 'L3']);
        expect(new Set(up.edges.map((e) => e.type))).toEqual(new Set(['MERGE']));
        expect(reads()).toEqual({ parentLevels: 3, childLevels: 1, parentProbes: 0, childProbes: 0 });
    });

    it('the downward walk goes past one hop, one read per level, with per-node depth', async () => {
        installGraph(downChain(3));
        const down = await traceLot(ctx, 'R');
        expect(down.descendants.map((d) => [d.id, d.depth])).toEqual([['d1', 1], ['d2', 2], ['d3', 3]]);
        expect(reads()).toEqual({ parentLevels: 1, childLevels: 4, parentProbes: 0, childProbes: 0 });
    });
});

describe('traceLot — witness paths (A2)', () => {
    /** Ids of the lots on a node's witness path, root first. */
    const pathOf = (nodes: { id: string; witness?: { lotIds: string[] } }[], id: string) =>
        nodes.find((n) => n.id === id)!.witness!.lotIds;
    const reversed = (rows: Link[]) => [...rows].reverse();
    /** A deterministic shuffle (rotate by half, then reverse the halves). */
    const rotated = (rows: Link[]) => {
        const k = Math.floor(rows.length / 2);
        return [...rows.slice(k).reverse(), ...rows.slice(0, k).reverse()];
    };

    // R ← A ← X and R ← B ← X: X has two shortest parents. The links are
    // created so that B's link into X has the LOWER id.
    const diamondUp = () => {
        const toB = link('B', 'R'); // l000000
        const bx = link('X', 'B'); // l000001
        const toA = link('A', 'R'); // l000002
        const ax = link('X', 'A'); // l000003
        return { links: [toB, bx, toA, ax], bx, toB };
    };

    it('follows the shortest parent with the lowest link id, back to the root', async () => {
        const { links, bx, toB } = diamondUp();
        installGraph(links);
        const r = await traceLot(ctx, 'R');
        const x = r.ancestors.find((a) => a.id === 'X')!;
        expect(x.witness).toEqual({
            lotIds: ['R', 'B', 'X'],
            steps: [
                { linkId: toB.id, type: 'DERIVATION', parentLotId: 'B', childLotId: 'R', seasonBounded: false, seasonState: 'NOT_BOUNDED', origin: 'NOT_RECORDED' },
                { linkId: bx.id, type: 'DERIVATION', parentLotId: 'X', childLotId: 'B', seasonBounded: false, seasonState: 'NOT_BOUNDED', origin: 'NOT_RECORDED' },
            ],
        });
        expect(r.root.witness).toBeUndefined();
    });

    it('gives the same witness whatever order a level read returns its rows', async () => {
        const { links } = diamondUp();
        const witnesses: unknown[] = [];
        for (const reorder of [(rows: Link[]) => rows, reversed, rotated]) {
            installGraph(links, reorder);
            const r = await traceLot(ctx, 'R');
            witnesses.push(r.ancestors.map((a) => [a.id, a.witness]).sort());
        }
        expect(witnesses[1]).toEqual(witnesses[0]);
        expect(witnesses[2]).toEqual(witnesses[0]);
    });

    it('never takes a longer path over a shorter one, even when the longer link id is lower', async () => {
        // R ← A ← C ← X (low ids) and R ← X directly (highest id).
        const chain = [link('A', 'R'), link('C', 'A'), link('X', 'C')];
        const direct = link('X', 'R');
        installGraph([...chain, direct]);
        const r = await traceLot(ctx, 'R');
        expect(pathOf(r.ancestors, 'X')).toEqual(['R', 'X']);
        expect(r.ancestors.find((a) => a.id === 'X')!.depth).toBe(1);
    });

    it('builds downward witnesses too, from the root to the harvest', async () => {
        installGraph([link('R', 'A'), link('A', 'H'), link('R', 'B', 'MERGE'), link('B', 'H')]);
        const r = await traceLot(ctx, 'R');
        expect(pathOf(r.descendants, 'H')).toEqual(['R', 'A', 'H']);
        expect(r.descendants.find((d) => d.id === 'B')!.witness!.steps[0].seasonBounded).toBeNull();
    });

    it('marks a DERIVATION step season-bounded by its harvest (child) lot alone', async () => {
        // R (a marked harvest) ← H0 (an unmarked, pre-window harvest) ← S.
        installGraph([link('H0', 'R'), link('S', 'H0'), link('B1', 'R', 'MERGE')]);
        getLotsByIds.mockImplementation((_db: unknown, _ctx: unknown, ids: string[]) =>
            ids.map((id) => ({
                ...lot(id),
                attributesJson:
                    id === 'R' ? { harvestedFromParcelId: 'p1', derivationWindow: { version: 1, previousHarvestAt: null } } : null,
            })),
        );
        const r = await traceLot(ctx, 'R');
        const s = r.ancestors.find((a) => a.id === 'S')!.witness!;
        // R has no earlier harvest on record: bounded by the rule, but the
        // trace says what that leaves open (agr-trace-3).
        expect(s.steps.map((st) => [st.childLotId, st.seasonBounded, st.seasonState])).toEqual([
            ['R', true, 'NO_EARLIER_HARVEST'],
            ['H0', false, 'NOT_BOUNDED'],
        ]);
        expect(r.ancestors.find((a) => a.id === 'B1')!.witness!.steps[0].seasonBounded).toBeNull();
    });

    it('a cycle leaves every witness a simple path, as long as its lot\'s depth', async () => {
        installGraph([...upChain(5), link('R', 'u5'), link('u2', 'u4')]);
        const r = await traceLot(ctx, 'R');
        for (const a of r.ancestors) {
            expect(a.witness!.lotIds).toHaveLength(a.depth + 1);
            expect(new Set(a.witness!.lotIds).size).toBe(a.witness!.lotIds.length);
            expect(a.witness!.lotIds[0]).toBe('R');
        }
    });

    it('costs no read: the same level reads and probes as the walk without witnesses', async () => {
        installGraph([...upChain(13), ...downChain(3)]);
        const r = await traceLot(ctx, 'R');
        expect(r.ancestors.every((a) => a.witness && a.witness.lotIds.length === a.depth + 1)).toBe(true);
        expect(reads()).toEqual({ parentLevels: 12, childLevels: 4, parentProbes: 1, childProbes: 0 });
        expect(getLotsByIds).toHaveBeenCalledTimes(2); // the root check + the one batched fetch
    });
});
