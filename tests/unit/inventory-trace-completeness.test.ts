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
 * BASELINE (this revision): a cut graph comes back indistinguishable from
 * a whole one. The response carries no completeness signal at all, so
 * every cut fixture is a false "complete".
 */
import { makeRequestContext } from '../helpers/make-context';

const fakeDb = { parcel: { findMany: jest.fn().mockResolvedValue([]) } };
jest.mock('@/lib/db-context', () => ({
    runInTenantContext: (_ctx: unknown, fn: (db: unknown) => unknown) => fn(fakeDb),
}));

const getLotsByIds = jest.fn();
const listParentLinks = jest.fn();
const listChildLinks = jest.fn();
const findConsumptionParcels = jest.fn();
jest.mock('@/app-layer/repositories/InventoryRepository', () => ({
    InventoryRepository: { getLotsByIds, listParentLinks, listChildLinks, findConsumptionParcels },
}));

import { traceLot } from '@/app-layer/usecases/inventory';

// ─── The fake genealogy store ─────────────────────────────────────────

type Link = { id: string; parentLotId: string; childLotId: string; type: string };

/** The repository's per-level read cap at this revision. */
const REPO_TAKE = 500;

function lot(id: string) {
    return {
        id,
        lotCode: id.toUpperCase(),
        quantityOnHand: 0,
        attributesJson: null,
        receivedAt: null,
        item: { id: `item-${id}`, name: `Item ${id}`, category: 'SEED' },
        unit: { id: 'u', symbol: 'kg' },
    };
}

/**
 * Install a genealogy. Each level read returns the matching links in link-id
 * order, capped at the repository's 500 — one realisation of a read that, in
 * the real repository, has no `orderBy` at all.
 */
function installGraph(links: Link[]) {
    const ordered = [...links].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    listParentLinks.mockImplementation((_db: unknown, _ctx: unknown, childIds: string[]) => {
        const want = new Set(childIds);
        return Promise.resolve(ordered.filter((l) => want.has(l.childLotId)).slice(0, REPO_TAKE));
    });
    listChildLinks.mockImplementation((_db: unknown, _ctx: unknown, parentIds: string[]) => {
        const want = new Set(parentIds);
        return Promise.resolve(ordered.filter((l) => want.has(l.parentLotId)).slice(0, REPO_TAKE));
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
    getLotsByIds.mockImplementation((_db: unknown, _ctx: unknown, ids: string[]) => ids.map(lot));
    findConsumptionParcels.mockResolvedValue([]);
});

/** The response without its lot ids: what a client can tell graphs apart by. */
function shape(result: Awaited<ReturnType<typeof traceLot>>) {
    const { root: _root, ancestors, descendants, edges, ...rest } = result;
    return { ancestors: ancestors.length, descendants: descendants.length, edges: edges.length, rest };
}

// ─── Baseline: what this revision reports ─────────────────────────────

describe('traceLot baseline — cut graphs are indistinguishable from whole ones', () => {
    it('a 13-deep upward chain reads as a 12-deep one, in 12 level reads', async () => {
        installGraph(upChain(12));
        const whole = await traceLot(ctx, 'R');
        const wholeReads = listParentLinks.mock.calls.length;

        jest.clearAllMocks();
        getLotsByIds.mockImplementation((_db: unknown, _ctx: unknown, ids: string[]) => ids.map(lot));
        findConsumptionParcels.mockResolvedValue([]);
        installGraph(upChain(13));
        const cut = await traceLot(ctx, 'R');

        expect(shape(cut)).toEqual(shape(whole));
        expect(shape(cut)).toEqual({ ancestors: 12, descendants: 0, edges: 12, rest: {} });
        expect(wholeReads).toBe(12);
        expect(listParentLinks).toHaveBeenCalledTimes(12);
    });

    it('a 13-deep downward chain reads as a 12-deep one', async () => {
        installGraph(downChain(13));
        const cut = await traceLot(ctx, 'R');
        expect(shape(cut)).toEqual({ ancestors: 0, descendants: 12, edges: 12, rest: {} });
        expect(listChildLinks).toHaveBeenCalledTimes(12);
    });

    it('501 parents at one level read as 500, with no marker', async () => {
        installGraph(upFan(501));
        const cut = await traceLot(ctx, 'R');
        expect(shape(cut)).toEqual({ ancestors: 500, descendants: 0, edges: 500, rest: {} });
        expect(listParentLinks).toHaveBeenCalledTimes(2);
    });

    it('501 children at one level read as 500, with no marker', async () => {
        installGraph(downFan(501));
        const cut = await traceLot(ctx, 'R');
        expect(shape(cut)).toEqual({ ancestors: 0, descendants: 500, edges: 500, rest: {} });
        expect(listChildLinks).toHaveBeenCalledTimes(2);
    });

    it('false-complete rate on the four cut fixtures is 100%', async () => {
        const cutFixtures = [upChain(13), downChain(13), upFan(501), downFan(501)];
        let falseComplete = 0;
        for (const links of cutFixtures) {
            installGraph(links);
            const result = (await traceLot(ctx, 'R')) as unknown as Record<string, unknown>;
            // No completeness field exists, so a client can only read it as whole.
            if (!('completeness' in result)) falseComplete += 1;
        }
        expect(falseComplete / cutFixtures.length).toBe(1);
    });

    it('a diamond yields one distinct node with two edges into it', async () => {
        // S → A → H and S → B → H.
        installGraph([link('S', 'A'), link('S', 'B'), link('A', 'R'), link('B', 'R')]);
        const up = await traceLot(ctx, 'R');
        expect(up.ancestors.map((a) => a.id).sort()).toEqual(['A', 'B', 'S']);
        expect(up.edges.filter((e) => e.parentLotId === 'S')).toHaveLength(2);
    });

    it('a MERGE chain is walked and keeps its edge type', async () => {
        installGraph([link('L1', 'B1', 'MERGE'), link('L2', 'B1', 'MERGE'), link('B1', 'R', 'MERGE'), link('L3', 'R', 'MERGE')]);
        const up = await traceLot(ctx, 'R');
        expect(up.ancestors.map((a) => a.id).sort()).toEqual(['B1', 'L1', 'L2', 'L3']);
        expect(new Set(up.edges.map((e) => e.type))).toEqual(new Set(['MERGE']));
        expect(listParentLinks).toHaveBeenCalledTimes(3);
    });

    it('the downward walk goes past one hop, one read per level', async () => {
        installGraph(downChain(3));
        const down = await traceLot(ctx, 'R');
        expect(down.descendants.map((d) => d.id)).toEqual(['d1', 'd2', 'd3']);
        expect(listChildLinks).toHaveBeenCalledTimes(4);
    });
});
