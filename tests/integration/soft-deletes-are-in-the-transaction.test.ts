/**
 * A soft delete is part of the transaction it is asked for in (#3911).
 *
 * `withSoftDeleteExtension` answers `delete` with an update on a connection of its
 * own. So a transaction that had touched the row waited for itself until it timed
 * out, and one that failed afterwards left the row deleted with nothing in the
 * trail. Only a real client and a real database can show either.
 */
import { MembershipStatus, PrismaClient, Role } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';

let failTheTrail = false;
jest.mock('@/app-layer/events/audit', () => {
    const actual = jest.requireActual('@/app-layer/events/audit');
    return {
        ...actual,
        logEvent: (...args: unknown[]) => {
            if (failTheTrail) throw new Error('the trail could not be written');
            return actual.logEvent(...args);
        },
    };
});
const deleted: string[] = [];
jest.mock('@/lib/storage', () => ({
    ...jest.requireActual('@/lib/storage'),
    getStorageProvider: () => ({ name: 'local', delete: async (key: string) => void deleted.push(key) }),
}));

import { DB_AVAILABLE, DB_URL } from './db-helper';
import { makeRequestContext } from '../helpers/make-context';
import { purgeSoftDeletedOlderThan } from '@/app-layer/jobs/data-lifecycle';
import { bulkDeleteAsset, deleteAsset } from '@/app-layer/usecases/asset';
import { bulkDeleteEvidence, deleteEvidence, purgeEvidence } from '@/app-layer/usecases/evidence';
import { hashForLookup } from '@/lib/security/encryption';

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = `sdtx-${randomUUID().slice(0, 8)}`;
let tenantId = '';
let userId = '';
const ctx = () => makeRequestContext('OWNER', { userId, tenantId, tenantSlug: TAG });

const asset = async () => (await prisma.asset.create({ data: { tenantId, name: `Трактор ${randomUUID()}`, type: 'OTHER' } })).id;
const evidence = async (fileRecordId?: string) =>
    (await prisma.evidence.create({ data: { tenantId, title: 'Доказателство', type: fileRecordId ? 'FILE' : 'TEXT', fileRecordId } })).id;

beforeAll(async () => {
    if (!DB_AVAILABLE) return;
    const email = `${TAG}@example.test`;
    userId = (await prisma.user.create({ data: { email, emailHash: hashForLookup(email) } })).id;
    tenantId = (await prisma.tenant.create({ data: { name: TAG, slug: TAG } })).id;
    await prisma.tenantMembership.create({ data: { tenantId, userId, role: Role.OWNER, status: MembershipStatus.ACTIVE } });
});
beforeEach(() => { failTheTrail = false; deleted.length = 0; });
afterAll(() => prisma.$disconnect());

describeFn('a soft delete is in its transaction', () => {
    const cases = [
        ['deleteAsset', asset, (id: string) => deleteAsset(ctx(), id), (id: string) => prisma.asset.findUniqueOrThrow({ where: { id } })],
        ['bulkDeleteAsset', asset, (id: string) => bulkDeleteAsset(ctx(), [id]), (id: string) => prisma.asset.findUniqueOrThrow({ where: { id } })],
        ['deleteEvidence', () => evidence(), (id: string) => deleteEvidence(ctx(), id), (id: string) => prisma.evidence.findUniqueOrThrow({ where: { id } })],
        ['bulkDeleteEvidence', () => evidence(), (id: string) => bulkDeleteEvidence(ctx(), [id]), (id: string) => prisma.evidence.findUniqueOrThrow({ where: { id } })],
    ] as const;

    it.each(cases)('%s: deletes, and says who did', async (_name, make, remove, read) => {
        const id = await make();
        await remove(id);
        expect(await read(id)).toMatchObject({ deletedAt: expect.any(Date), deletedByUserId: userId });
    });

    it.each(cases)('%s: when the trail cannot be written, nothing is deleted', async (_name, make, remove, read) => {
        const id = await make();
        failTheTrail = true;
        await expect(remove(id)).rejects.toThrow('the trail could not be written');
        expect((await read(id)).deletedAt).toBeNull();
    });

    const stored = async () => prisma.fileRecord.create({
        data: {
            tenantId, pathKey: `tenants/${tenantId}/general/${randomUUID()}.pdf`, originalName: 'dokument.pdf',
            mimeType: 'application/pdf', sizeBytes: 1, sha256: randomUUID(), status: 'STORED', uploadedByUserId: userId,
        },
    });

    it('evidence purged by hand takes its file with it, and does not wait for itself', async () => {
        const file = await stored();
        const id = await evidence(file.id);
        await deleteEvidence(ctx(), id);

        const began = Date.now();
        await expect(purgeEvidence(ctx(), id)).resolves.toMatchObject({ purged: true });
        expect(Date.now() - began).toBeLessThan(4000);
        expect(deleted).toEqual([file.pathKey]);
        expect(await prisma.evidence.findUnique({ where: { id } })).toBeNull();
        expect(await prisma.fileRecord.findUniqueOrThrow({ where: { id: file.id } }))
            .toMatchObject({ status: 'DELETED', deletedAt: expect.any(Date) });
    });

    it('so does the nightly purge', async () => {
        const file = await stored();
        const id = await evidence(file.id);
        await prisma.evidence.update({ where: { id }, data: { deletedAt: new Date('2026-01-01T00:00:00Z') } });
        await purgeSoftDeletedOlderThan({ tenantId, graceDays: 90 });
        expect(await prisma.evidence.findUnique({ where: { id } })).toBeNull();
        expect(deleted).toEqual([file.pathKey]);
    });

    it('a file that a deleted record can still be restored with is kept', async () => {
        const file = await stored();
        const [purged, restorable] = [await evidence(file.id), await evidence(file.id)];
        await bulkDeleteEvidence(ctx(), [purged, restorable]);
        await purgeEvidence(ctx(), purged);
        expect(deleted).toEqual([]);
        await purgeEvidence(ctx(), restorable);
        expect(deleted).toEqual([file.pathKey]);
    });
});
