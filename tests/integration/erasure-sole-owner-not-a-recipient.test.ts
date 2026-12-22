/**
 * An erased farm's only owner is told nothing, through the one helper every
 * notifier asks (`notifications/active-recipients.ts`).
 *
 * The sole owner's membership survives the erasure ACTIVE (the last-OWNER
 * trigger refuses to end it), so `status: 'ACTIVE'` alone still names them.
 * The helper's `pseudonymisedAt` filter is what keeps them out, and a control
 * shows an ACTIVE colleague in the same batch is still found.
 */
import { PrismaClient, Role, MembershipStatus } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';

import { DB_URL, DB_AVAILABLE } from './db-helper';
import { hashForLookup } from '@/lib/security/encryption';
import { findActiveRecipient, loadActiveRecipients } from '@/app-layer/notifications/active-recipients';
import { eraseDue } from '../helpers/erase-due';

const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;
const T = `esor-${randomUUID().slice(0, 8)}`;

const tenants: string[] = [];
let owner = '';
let colleague = '';
let soleFarm = '';
let otherFarm = '';

async function mkUser(label: string) {
    const email = `${T}-${label}@ag.test`;
    return (await db.user.create({ data: { email, emailHash: hashForLookup(email) } })).id;
}
async function mkTenant(label: string) {
    const id = (await db.tenant.create({ data: { name: `${label} ${T}`, slug: `${T}-${label}` } })).id;
    tenants.push(id);
    return id;
}

beforeAll(async () => {
    if (!DB_AVAILABLE) return;
    owner = await mkUser('owner');
    colleague = await mkUser('colleague');
    soleFarm = await mkTenant('sole');
    otherFarm = await mkTenant('other');
    // The owner is the ONLY owner of soleFarm; the colleague is an ACTIVE
    // editor there, and owns otherFarm, so the batch has a live answer.
    await db.tenantMembership.create({ data: { tenantId: soleFarm, userId: owner, role: Role.OWNER, status: MembershipStatus.ACTIVE } });
    await db.tenantMembership.create({ data: { tenantId: soleFarm, userId: colleague, role: Role.EDITOR, status: MembershipStatus.ACTIVE } });
    await db.tenantMembership.create({ data: { tenantId: otherFarm, userId: colleague, role: Role.OWNER, status: MembershipStatus.ACTIVE } });
    await eraseDue(owner);
});

afterAll(async () => {
    if (DB_AVAILABLE) {
        for (const tbl of ['AuditLog', 'FarmBrand', 'TenantMembership']) {
            await db.$executeRawUnsafe(`DELETE FROM "${tbl}" WHERE "tenantId" = ANY($1)`, tenants).catch(() => {});
        }
        await db.tenant.deleteMany({ where: { id: { in: tenants } } }).catch(() => {});
    }
    await db.$disconnect();
});

describeFn('an erased sole owner is not a recipient', () => {
    it('the premise: the erased owner\'s membership is still ACTIVE', async () => {
        const m = await db.tenantMembership.findFirst({ where: { tenantId: soleFarm, userId: owner } });
        expect(m?.status).toBe('ACTIVE');
        const u = await db.user.findUnique({ where: { id: owner }, select: { pseudonymisedAt: true } });
        expect(u?.pseudonymisedAt).not.toBeNull();
    });

    it('findActiveRecipient answers nobody for them', async () => {
        expect(await findActiveRecipient(db, soleFarm, owner)).toBeNull();
        // Control: the same read finds an ACTIVE colleague on the same farm.
        expect((await findActiveRecipient(db, soleFarm, colleague))?.id).toBe(colleague);
    });

    it('loadActiveRecipients leaves them out of a batch and keeps the colleague', async () => {
        const found = await loadActiveRecipients(db, [
            { tenantId: soleFarm, userId: owner },
            { tenantId: soleFarm, userId: colleague },
            { tenantId: otherFarm, userId: colleague },
        ]);
        expect(found.get(soleFarm, owner)).toBeUndefined();
        expect(found.get(soleFarm, colleague)?.id).toBe(colleague);
        expect(found.get(otherFarm, colleague)?.id).toBe(colleague);
    });
});
