/**
 * Lot-trace completeness against a real database — the repository half of
 * `tests/unit/inventory-trace-completeness.test.ts`.
 *
 * The unit suite drives the walk over a fake store; this one proves the
 * real reads do what the fake assumes: the level read is ordered by link id
 * and honours the one-past `take`, and the depth probe's
 * `notIn: visited` existence read answers "is there a lot past the bound"
 * correctly under row-level security.
 *
 * Deleting the explicit `orderBy` does NOT fail this suite, and that is a
 * measured fact rather than a gap: Prisma 7 emits `ORDER BY id ASC` for any
 * `take` read that declares no order, so the two are the same SQL. The
 * explicit form is pinned by `tests/unit/inventory-trace-repository.test.ts`.
 */
import { PrismaClient, Role, MembershipStatus } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';
import { DB_URL, DB_AVAILABLE } from './db-helper';
import { hashForLookup } from '@/lib/security/encryption';
import { makeRequestContext } from '../helpers/make-context';
import { traceLot } from '@/app-layer/usecases/inventory';

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

const TAG = `tcomp-${randomUUID().slice(0, 8)}`;
const TENANT_ID = `t-${TAG}`;
let ownerId = '';
let unitId = '';
let itemId = '';

const lotId = (name: string) => `${TAG}-${name}`;

async function makeLots(names: string[]) {
    await prisma.inventoryLot.createMany({
        data: names.map((n) => ({
            id: lotId(n),
            tenantId: TENANT_ID,
            itemId,
            unitId,
            lotCode: `${TAG}-${n}`.toUpperCase(),
            quantityOnHand: 0,
        })),
    });
}

/**
 * Links inserted in the given order. Ids are zero-padded so link-id order is
 * insertion order — unless `descendingIds`, which gives the FIRST inserted
 * link the HIGHEST id, so heap order and link-id order disagree.
 */
let linkSeq = 0;
async function makeLinks(pairs: [parent: string, child: string][], descendingIds = false) {
    await prisma.lotLink.createMany({
        data: pairs.map(([p, c], i) => ({
            id: descendingIds
                ? `${TAG}-z${String(999_999 - i).padStart(6, '0')}`
                : `${TAG}-l${String(linkSeq++).padStart(6, '0')}`,
            tenantId: TENANT_ID,
            parentLotId: lotId(p),
            childLotId: lotId(c),
            type: 'DERIVATION' as const,
        })),
    });
}

beforeAll(async () => {
    if (!DB_AVAILABLE) return;
    await prisma.$connect();
    await prisma.tenant.create({ data: { id: TENANT_ID, name: TENANT_ID, slug: TAG } });
    const email = `${TAG}-owner@example.test`;
    const u = await prisma.user.create({ data: { email, emailHash: hashForLookup(email) } });
    ownerId = u.id;
    await prisma.tenantMembership.create({
        data: { tenantId: TENANT_ID, userId: ownerId, role: Role.OWNER, status: MembershipStatus.ACTIVE },
    });
    const unit = await prisma.unit.create({ data: { key: `${TAG}-kg`, name: 'Kilogram', symbol: 'kg', measure: 'WEIGHT' } });
    unitId = unit.id;
    const item = await prisma.item.create({
        data: { tenantId: TENANT_ID, name: 'Trace Seed', category: 'SEED', defaultUnitId: unitId },
    });
    itemId = item.id;

    // A: an upward chain of 13 — A ← a1 ← … ← a13.
    // B: an upward chain of exactly 12 — B ← b1 ← … ← b12.
    // C: an upward chain of 12 whose last lot's only parent K was visited at
    //    depth 1 (K → C directly too) — a bound with nothing past it.
    // W: 501 parents at one level, inserted w000 … w500 but with DESCENDING
    //    link ids, so the heap's order and link-id order disagree about which
    //    one link a 500-cut drops (link-id order drops w000).
    // D: downward diamond D → x, D → y, x → h, y → h.
    const a = Array.from({ length: 13 }, (_, i) => `a${i + 1}`);
    const b = Array.from({ length: 12 }, (_, i) => `b${i + 1}`);
    const c = Array.from({ length: 12 }, (_, i) => `c${i + 1}`);
    const w = Array.from({ length: 501 }, (_, i) => `w${String(i).padStart(3, '0')}`);
    await makeLots(['A', 'B', 'C', 'K', 'W', 'D', 'x', 'y', 'h', ...a, ...b, ...c, ...w]);
    await makeLinks(a.map((n, i) => [n, i === 0 ? 'A' : a[i - 1]] as [string, string]));
    await makeLinks(b.map((n, i) => [n, i === 0 ? 'B' : b[i - 1]] as [string, string]));
    await makeLinks([...c.map((n, i) => [n, i === 0 ? 'C' : c[i - 1]] as [string, string]), ['K', 'C'], ['K', 'c12']]);
    await makeLinks(w.map((n) => [n, 'W'] as [string, string]), true);
    await makeLinks([['D', 'x'], ['D', 'y'], ['x', 'h'], ['y', 'h']]);
});

afterAll(async () => {
    if (!DB_AVAILABLE) return;
    try {
        await prisma.$transaction(async (tx) => {
            await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = 'replica'`);
            await tx.$executeRawUnsafe(`DELETE FROM "LotLink" WHERE "tenantId" = $1`, TENANT_ID);
        });
    } catch {
        /* globalSetup handles reset */
    }
    await prisma.$disconnect();
});

const ctx = () => makeRequestContext('OWNER', { userId: ownerId, tenantId: TENANT_ID, tenantSlug: TAG });
const complete = { status: 'COMPLETE', reasons: [] };

describeFn('lot-trace completeness (DB)', () => {
    test('a 13-deep chain is TRUNCATED by DEPTH; the probe finds the 13th lot', async () => {
        const r = await traceLot(ctx(), lotId('A'));
        expect(r.ancestors).toHaveLength(12);
        expect(r.completeness.upstream).toEqual({ status: 'TRUNCATED', reasons: ['DEPTH'] });
        expect(r.completeness.downstream).toEqual(complete);
        expect(r.ancestors.find((n) => n.id === lotId('a12'))!.depth).toBe(12);
    });

    test('a chain ending exactly at depth 12 is COMPLETE', async () => {
        const r = await traceLot(ctx(), lotId('B'));
        expect(r.ancestors).toHaveLength(12);
        expect(r.completeness).toEqual({ upstream: complete, downstream: complete });
    });

    test('a last level whose only parent was visited already is COMPLETE, not cut', async () => {
        const r = await traceLot(ctx(), lotId('C'));
        expect(r.ancestors).toHaveLength(13); // c1 … c12 and K
        expect(r.completeness.upstream).toEqual(complete);
    });

    test('501 parents: 500 used, TRUNCATED by WIDTH, the first 500 by link id, the same on every read', async () => {
        const first = await traceLot(ctx(), lotId('W'));
        const second = await traceLot(ctx(), lotId('W'));
        expect(first.ancestors).toHaveLength(500);
        expect(first.completeness.upstream).toEqual({ status: 'TRUNCATED', reasons: ['WIDTH'] });
        // w000 was inserted first with the highest link id, so link-id order
        // keeps w500 … w001 and drops w000 (heap order would drop w500).
        const expected = Array.from({ length: 500 }, (_, i) => lotId(`w${String(500 - i).padStart(3, '0')}`));
        expect(first.ancestors.map((n) => n.id)).toEqual(expected);
        expect(second.ancestors.map((n) => n.id)).toEqual(first.ancestors.map((n) => n.id));
    });

    test('a downward diamond is COMPLETE: one harvest node, two edges into it, depth 2', async () => {
        const r = await traceLot(ctx(), lotId('D'));
        expect(r.descendants.map((n) => n.id).sort()).toEqual([lotId('h'), lotId('x'), lotId('y')].sort());
        expect(r.edges.filter((e) => e.childLotId === lotId('h'))).toHaveLength(2);
        expect(r.descendants.find((n) => n.id === lotId('h'))!.depth).toBe(2);
        expect(r.completeness).toEqual({ upstream: complete, downstream: complete });
    });

    test('the probe is tenant-scoped: another tenant sees the lot as not found', async () => {
        const other = makeRequestContext('OWNER', { userId: ownerId, tenantId: `t-other-${TAG}`, tenantSlug: 'other' });
        await expect(traceLot(other, lotId('A'))).rejects.toMatchObject({ code: 'LOT_NOT_FOUND' });
    });
});
