/**
 * Erasure: the third screening round of #3784 (2026-12-22).
 *
 *   1. An access key the person redeemed loses staff's note of who it was for
 *      («Бележка (за кого е)»); the row stays, and a key someone else
 *      redeemed keeps its note.
 *   4. The per-farm audit row reports only what THIS run changed: a farm the
 *      person left long ago, with nothing held, gets no row, and a farm left
 *      long ago where certificates were cleared is not told the membership
 *      ended now.
 *   5. A Google connection the person authorised is switched off and its
 *      credential cleared, and the farm's audit row counts it; a colleague's
 *      connection is untouched.
 *   -  The farm page goes down when the farm has no other USABLE owner: an
 *      ACTIVE co-owner who is suspended does not keep it up; a usable one does.
 */
import { PrismaClient, Role, MembershipStatus } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';

import { DB_URL, DB_AVAILABLE } from './db-helper';
import { hashForLookup } from '@/lib/security/encryption';
import { appendAuditEntry } from '@/lib/audit/audit-writer';
import { eraseDue } from '../helpers/erase-due';

const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;
const T = `esr3-${randomUUID().slice(0, 8)}`;

const users: string[] = [];
const tenants: string[] = [];

async function mkUser(label: string, extra: { suspendedAt?: Date } = {}) {
    const email = `${T}-${label}@ag.test`;
    const id = (await db.user.create({ data: { email, emailHash: hashForLookup(email), ...extra } })).id;
    users.push(id);
    return id;
}
async function mkTenant(label: string) {
    const id = (await db.tenant.create({ data: { name: `${label} ${T}`, slug: `${T}-${label}` } })).id;
    tenants.push(id);
    return id;
}
async function member(tenantId: string, userId: string, role: Role, status: MembershipStatus, certs = {}) {
    return (await db.tenantMembership.create({ data: { tenantId, userId, role, status, ...certs } })).id;
}
async function erasedRows(tenantId: string) {
    return db.auditLog.findMany({
        where: { tenantId, action: 'MEMBER_ACCOUNT_ERASED' },
        select: { detailsJson: true },
    });
}
async function connectionCreatedBy(tenantId: string, userId: string, name: string) {
    const c = await db.integrationConnection.create({
        data: { tenantId, provider: 'google', name, secretEncrypted: 'v1:secret', isEnabled: true },
    });
    // The row `completeGoogleConnect` writes in the same transaction.
    await appendAuditEntry({
        tenantId, userId, actorType: 'USER', entity: 'IntegrationConnection', entityId: c.id,
        action: 'INTEGRATION_CONNECTION_CREATED',
        detailsJson: { category: 'entity_lifecycle', entityName: 'IntegrationConnection', operation: 'created' },
    });
    return c.id;
}

let p = '';
let q = '';
let usable = '';
let suspended = '';
const farm = { live: '', oldPlain: '', oldCerts: '', noUsableOwner: '', usableOwner: '' };

beforeAll(async () => {
    if (!DB_AVAILABLE) return;
    p = await mkUser('p');
    q = await mkUser('q');
    usable = await mkUser('usable');
    suspended = await mkUser('suspended', { suspendedAt: new Date() });
    farm.live = await mkTenant('live');
    farm.oldPlain = await mkTenant('old-plain');
    farm.oldCerts = await mkTenant('old-certs');
    farm.noUsableOwner = await mkTenant('no-usable');
    farm.usableOwner = await mkTenant('usable');

    // Each farm keeps an ACTIVE owner other than P where P is not one, so the
    // last-OWNER trigger is satisfied without P.
    await member(farm.live, q, Role.OWNER, MembershipStatus.ACTIVE);
    await member(farm.live, p, Role.EDITOR, MembershipStatus.ACTIVE);
    await member(farm.oldPlain, q, Role.OWNER, MembershipStatus.ACTIVE);
    await member(farm.oldPlain, p, Role.EDITOR, MembershipStatus.REMOVED);
    await member(farm.oldCerts, q, Role.OWNER, MembershipStatus.ACTIVE);
    await member(farm.oldCerts, p, Role.EDITOR, MembershipStatus.REMOVED, { applicatorCertNo: 'OLD-APP' });
    await member(farm.noUsableOwner, p, Role.OWNER, MembershipStatus.ACTIVE);
    await member(farm.noUsableOwner, suspended, Role.OWNER, MembershipStatus.ACTIVE);
    await member(farm.usableOwner, p, Role.OWNER, MembershipStatus.ACTIVE);
    await member(farm.usableOwner, usable, Role.OWNER, MembershipStatus.ACTIVE);
    for (const t of [farm.noUsableOwner, farm.usableOwner]) {
        await db.farmBrand.create({ data: { tenantId: t, handle: `${T}-${t.slice(-6)}`, published: true } });
    }
});

afterAll(async () => {
    if (DB_AVAILABLE) {
        await db.accessKey.deleteMany({ where: { code: { startsWith: `AGR-${T}` } } }).catch(() => {});
        for (const tbl of ['AuditLog', 'IntegrationConnection', 'FarmBrand', 'TenantMembership']) {
            await db.$executeRawUnsafe(`DELETE FROM "${tbl}" WHERE "tenantId" = ANY($1)`, tenants).catch(() => {});
        }
        await db.tenant.deleteMany({ where: { id: { in: tenants } } }).catch(() => {});
    }
    await db.$disconnect();
});

describeFn('erasure, third screening round', () => {
    it('clears the note on the key the person redeemed, keeps the row and a colleague\'s note', async () => {
        await db.accessKey.create({ data: { code: `AGR-${T}-P`, note: 'За Иван Петров', usedById: p, usedAt: new Date() } });
        await db.accessKey.create({ data: { code: `AGR-${T}-Q`, note: 'За колега', usedById: q, usedAt: new Date() } });
        const gP = await connectionCreatedBy(farm.live, p, `Drive P ${T}`);
        const gQ = await connectionCreatedBy(farm.live, q, `Drive Q ${T}`);

        const out = await eraseDue(p);
        expect(out.applied).toBe(true);

        // 1 — the note goes, the grant record stays.
        const keyP = await db.accessKey.findUnique({ where: { code: `AGR-${T}-P` } });
        expect(keyP).toMatchObject({ note: null, usedById: p });
        expect((await db.accessKey.findUnique({ where: { code: `AGR-${T}-Q` } }))?.note).toBe('За колега');
        expect(out.accessKeyNotesCleared).toBe(1);

        // 5 — P's Drive grant is off and gone; Q's is untouched.
        expect(await db.integrationConnection.findUnique({ where: { id: gP }, select: { isEnabled: true, secretEncrypted: true } }))
            .toEqual({ isEnabled: false, secretEncrypted: null });
        expect(await db.integrationConnection.findUnique({ where: { id: gQ }, select: { isEnabled: true, secretEncrypted: true } }))
            .toEqual({ isEnabled: true, secretEncrypted: 'v1:secret' });
        expect(out.connectionsDisabled).toBe(1);

        // 4 — the live farm: ended now, and the connection counted.
        const live = await erasedRows(farm.live);
        expect(live).toHaveLength(1);
        expect((live[0]!.detailsJson as { after: Record<string, unknown> }).after)
            .toMatchObject({ membershipEnded: true, connectionsDisabled: 1 });
        // Left long ago, nothing held: no row at all.
        expect(await erasedRows(farm.oldPlain)).toHaveLength(0);
        // Left long ago, certificates cleared now: a row, but not "ended".
        const old = await erasedRows(farm.oldCerts);
        expect(old).toHaveLength(1);
        expect((old[0]!.detailsJson as { after: Record<string, unknown> }).after)
            .toMatchObject({ membershipEnded: false, certificatesCleared: true });

        // The page: down where the only other owner is suspended, up where a
        // usable owner remains.
        expect((await db.farmBrand.findUnique({ where: { tenantId: farm.noUsableOwner } }))?.published).toBe(false);
        expect((await db.farmBrand.findUnique({ where: { tenantId: farm.usableOwner } }))?.published).toBe(true);
    });
});
