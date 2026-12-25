/**
 * The bounded trace walk against an oracle, over random graphs.
 *
 * The other trace suites are graphs somebody thought of. This one draws a few
 * hundred directed graphs, cycles included, and compares `walkBounded` with two
 * evaluators that share none of its code:
 *   - an exhaustive one (all-pairs shortest distances, Floyd–Warshall);
 *   - a bitset one (each level is the join of a node set with the adjacency
 *     masks), which gives the set reached at each step.
 *
 * What a recall rests on is the last pair of assertions: a walk that says
 * COMPLETE reached every reachable lot, and one that missed a lot says so.
 *
 * Seeded, so a failure names the graph that caused it and repeats.
 */
import { walkBounded, type WalkLink } from '@/lib/inventory/trace-walk';

type Link = WalkLink & { id: string };

/** mulberry32: small, seeded, and the same on every machine. */
function random(seed: number): () => number {
    let a = seed;
    return () => {
        a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

interface Graph {
    size: number;
    links: Link[];
    maxDepth: number;
    /** Links one level may use; `Infinity` in the uncut half. */
    cap: number;
}

function drawGraph(seed: number, cut: boolean): Graph {
    const rnd = random(seed);
    const int = (from: number, to: number) => from + Math.floor(rnd() * (to - from + 1));
    const size = int(3, 14);
    const density = 0.06 + rnd() * 0.24;
    const pairs: [number, number][] = [];
    for (let a = 0; a < size; a++) {
        for (let b = 0; b < size; b++) if (a !== b && rnd() < density) pairs.push([a, b]);
    }
    // Ids in random order, so id order says nothing about the graph's shape.
    const ids = pairs.map((_, i) => `l${String(i).padStart(4, '0')}`).sort(() => rnd() - 0.5);
    const links = pairs.map(([a, b], i) => ({ id: ids[i], parentLotId: `n${a}`, childLotId: `n${b}`, type: 'DERIVATION' }));
    return { size, links, maxDepth: int(1, 5), cap: cut ? int(1, 8) : Infinity };
}

const node = (i: number) => `n${i}`;
const indexOf = (id: string) => Number(id.slice(1));

/** Exhaustive: the length of the shortest path between every two lots. */
function allDistances(g: Graph): number[][] {
    const d = Array.from({ length: g.size }, (_, i) =>
        Array.from({ length: g.size }, (_, j) => (i === j ? 0 : Infinity)),
    );
    for (const l of g.links) d[indexOf(l.parentLotId)][indexOf(l.childLotId)] = 1;
    for (let k = 0; k < g.size; k++)
        for (let i = 0; i < g.size; i++)
            for (let j = 0; j < g.size; j++) d[i][j] = Math.min(d[i][j], d[i][k] + d[k][j]);
    return d;
}

/** Bitset: the lots first reached at each step from lot 0, as sets joined with the adjacency masks. */
function levelsByBitset(g: Graph): number[] {
    const out = new Array<number>(g.size).fill(0);
    for (const l of g.links) out[indexOf(l.parentLotId)] |= 1 << indexOf(l.childLotId);
    const levels: number[] = [];
    let seen = 1;
    let frontier = 1;
    while (frontier) {
        let joined = 0;
        for (let i = 0; i < g.size; i++) if (frontier & (1 << i)) joined |= out[i];
        frontier = joined & ~seen;
        seen |= frontier;
        if (frontier) levels.push(frontier);
    }
    return levels;
}
const members = (mask: number) => Array.from({ length: 31 }, (_, i) => i).filter((i) => mask & (1 << i)).map(node);

async function walk(g: Graph, seed: number) {
    const rnd = random(seed ^ 0x5eed);
    const byId = [...g.links].sort((a, b) => (a.id < b.id ? -1 : 1));
    let levelPastCap = false;
    const result = await walkBounded<Link>({
        rootId: node(0),
        readLevel: async (frontier, take) => {
            const rows = byId.filter((l) => frontier.includes(l.parentLotId)).slice(0, take);
            if (rows.length > g.cap) levelPastCap = true;
            // A read cut at the bound must keep id order to be cut the same way
            // each time; a whole one may come back in any order.
            return rows.length > g.cap ? rows : rows.sort(() => rnd() - 0.5);
        },
        neighbourOf: (l) => l.childLotId,
        hasUnvisitedNeighbour: async (frontier, visited) =>
            g.links.some((l) => frontier.includes(l.parentLotId) && !visited.includes(l.childLotId)),
        maxDepth: g.maxDepth,
        cap: g.cap,
    });
    return { result, levelPastCap };
}

const SEEDS = Array.from({ length: 400 }, (_, i) => i + 1);

/** What was drawn, so the comparison cannot pass over graphs that test nothing. */
function kindsOf(g: Graph) {
    const d = allDistances(g);
    return {
        cyclic: g.links.some((l) => d[indexOf(l.childLotId)][indexOf(l.parentLotId)] < Infinity),
        reachable: d[0].filter((x, i) => i > 0 && x < Infinity).length,
        pastDepth: d[0].some((x) => x < Infinity && x > g.maxDepth),
    };
}

describe('walkBounded against an oracle', () => {
    it('the two oracles agree with each other', () => {
        for (const seed of SEEDS) {
            const g = drawGraph(seed, false);
            const distances = allDistances(g)[0];
            levelsByBitset(g).forEach((mask, level) => {
                expect({ seed, level, at: members(mask) }).toEqual({
                    seed,
                    level,
                    at: distances.flatMap((x, i) => (x === level + 1 ? [node(i)] : [])),
                });
            });
        }
    });

    it('uncut levels: the same lots, the same distances, shortest paths, and DEPTH exactly when a lot lies past it', async () => {
        let cyclic = 0;
        let deep = 0;
        let empty = 0;
        for (const seed of SEEDS) {
            const g = drawGraph(seed, false);
            const { result } = await walk(g, seed);
            const distances = allDistances(g)[0];
            const kinds = kindsOf(g);
            if (kinds.cyclic) cyclic += 1;
            if (kinds.pastDepth) deep += 1;
            if (kinds.reachable === 0) empty += 1;

            const within = distances.flatMap((x, i) => (i > 0 && x <= g.maxDepth ? [node(i)] : []));
            expect({ seed, reached: [...result.reached].sort() }).toEqual({ seed, reached: within.sort() });
            for (const id of result.reached) {
                expect({ seed, id, depth: result.depthById.get(id) }).toEqual({ seed, id, depth: distances[indexOf(id)] });
            }
            // Every link leaving a lot the walk expanded, once each.
            const expanded = g.links.filter((l) => distances[indexOf(l.parentLotId)] < g.maxDepth).map((l) => l.id);
            expect({ seed, links: result.links.map((l) => l.id).sort() }).toEqual({ seed, links: expanded.sort() });
            expect({ seed, ...result.completeness }).toEqual({
                seed,
                status: kinds.pastDepth ? 'TRUNCATED' : 'COMPLETE',
                reasons: kinds.pastDepth ? ['DEPTH'] : [],
            });
        }
        console.log(`[trace-walk-oracle] uncut graphs=${SEEDS.length} cyclic=${cyclic} past-depth=${deep} nothing-reachable=${empty}`);
        expect(cyclic).toBeGreaterThan(50);
        expect(deep).toBeGreaterThan(20);
        expect(empty).toBeGreaterThan(0);
        expect(empty).toBeLessThan(SEEDS.length / 2);
    });

    it('every parent pointer leads back to the root along real links, by the lowest link id among the shortest', async () => {
        for (const cut of [false, true]) {
            for (const seed of SEEDS) {
                const g = drawGraph(seed, cut);
                const { result } = await walk(g, seed);
                const used = new Set(result.links.map((l) => l.id));
                for (const id of result.reached) {
                    const path: string[] = [id];
                    let at = id;
                    while (at !== node(0)) {
                        const l = result.parentLinkById.get(at)!;
                        expect(used.has(l.id)).toBe(true);
                        expect(l.childLotId).toBe(at);
                        const depth = result.depthById.get(at)!;
                        const shortestParents = result.links.filter(
                            (x) => x.childLotId === at && result.depthById.get(x.parentLotId) === depth - 1,
                        );
                        expect({ seed, cut, at, link: l.id }).toEqual({
                            seed, cut, at, link: shortestParents.map((x) => x.id).sort()[0],
                        });
                        at = l.parentLotId;
                        path.push(at);
                    }
                    expect(path).toHaveLength(result.depthById.get(id)! + 1);
                    expect(new Set(path).size).toBe(path.length);
                }
            }
        }
    });

    it('cut levels: nothing invented, WIDTH exactly when a level held more, and never COMPLETE with a lot missing', async () => {
        let missed = 0;
        let wide = 0;
        for (const seed of SEEDS) {
            const g = drawGraph(seed, true);
            const { result, levelPastCap } = await walk(g, seed);
            const distances = allDistances(g)[0];
            const reachable = distances.flatMap((x, i) => (i > 0 && x < Infinity ? [node(i)] : []));

            for (const id of result.reached) {
                expect(reachable).toContain(id);
                expect(result.depthById.get(id)!).toBeGreaterThanOrEqual(distances[indexOf(id)]);
            }
            if (levelPastCap) wide += 1;
            expect({ seed, width: result.completeness.reasons.includes('WIDTH') }).toEqual({ seed, width: levelPastCap });

            const missing = reachable.filter((id) => !result.reached.includes(id));
            if (missing.length > 0) {
                missed += 1;
                expect({ seed, missing, status: result.completeness.status }).toEqual({ seed, missing, status: 'TRUNCATED' });
            }
            if (result.completeness.status === 'COMPLETE') expect({ seed, missing }).toEqual({ seed, missing: [] });
        }
        console.log(`[trace-walk-oracle] cut graphs=${SEEDS.length} width-cut=${wide} with-a-lot-missing=${missed}`);
        expect(wide).toBeGreaterThan(50);
        expect(missed).toBeGreaterThan(50);
    });
});
