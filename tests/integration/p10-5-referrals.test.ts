/**
 * P10.5 (#1201) — referrals against a real database.
 *
 * The properties, each with the control that makes it mean something:
 *
 *   · the code is ONE per person and stable — a link already forwarded to a
 *     Viber group must keep working;
 *   · an open counts only on a LIVE code (exists, owner's flag on);
 *   · attribution happens only at a person's FIRST farm, never for their own
 *     code, never twice — and the inviter learns a COUNT;
 *   · a referral GRANTS NOTHING: attributing writes no `TenantMembership`, no
 *     `AccessKey` and does not touch `User.accessGrantedAt` (OD28);
 *   · erasure and export follow the registry for both tables;
 *   · the inviter sees the registered farms by their PUBLISHED brand name
 *     only (owner ruling 2026-12-20, §3);
 *   · a farm-owner lead is stored encrypted with its consent version, linked
 *     only to a LIVE code, and is the console's to mark and delete (§1b).
 */
const flagOn = jest.fn(async (_key: string, _userId: string | null) => true);
jest.mock('@/lib/feature-flags', () => ({
    ...jest.requireActual('@/lib/feature-flags'),
    isFeatureEnabled: (key: string, userId: string | null) => flagOn(key, userId),
}));

import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';

import {
    attributeReferral,
    ensureOwnReferral,
    readOwnReferral,
    recordReferralOpen,
    readInviterPublicName,
    resolveLiveReferral,
} from '@/app-layer/usecases/referrals';
import {
    deleteReferralLead,
    listReferralLeads,
    markReferralLeadContacted,
    REFERRAL_LEAD_CONSENT_VERSION,
    submitReferralLead,
} from '@/app-layer/usecases/referral-leads';
import { eraseDue } from '../helpers/erase-due';
import { exportPersonalData } from '@/app-layer/usecases/personal-data-export';
import { encryptField, hashForLookup } from '@/lib/security/encryption';
import { makeRequestContext } from '../helpers/make-context';
import { DB_URL, DB_AVAILABLE } from './db-helper';

const describeIfDb = DB_AVAILABLE ? describe : describe.skip;

describeIfDb('P10.5 referrals', () => {
    const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
    const users: string[] = [];
    const tenants: string[] = [];
    const leads: string[] = [];

    /** A farm, optionally with a brand — published or not. */
    async function aFarm(label: string, brand?: { displayName: string; published: boolean }): Promise<string> {
        const id = `t-p105-${label}-${randomUUID()}`;
        await db.tenant.create({ data: { id, name: `REGISTERED NAME ${label}`, slug: id.toLowerCase() } });
        if (brand) await db.farmBrand.create({ data: { tenantId: id, ...brand } });
        tenants.push(id);
        return id;
    }

    /** A real `User` row, for the erasure and export cases. */
    async function aUser(label: string): Promise<string> {
        const id = `u-p105-${label}-${randomUUID()}`;
        const email = `p105-${label}-${randomUUID()}@example.test`;
        await db.$executeRawUnsafe(
            `INSERT INTO "User"("id","emailEncrypted","emailHash","updatedAt","uiLanguage")
             VALUES ($1,$2,$3,NOW(),'bg')`,
            id, encryptField(email), hashForLookup(email),
        );
        users.push(id);
        return id;
    }

    /** A person id with no `User` row — the referral tables carry no FK. */
    function anId(label: string): string {
        const id = `u-p105-${label}-${randomUUID()}`;
        users.push(id);
        return id;
    }

    beforeEach(() => flagOn.mockReset().mockResolvedValue(true));

    afterAll(async () => {
        await db.referralLead.deleteMany({ where: { id: { in: leads } } });
        await db.referralCode.deleteMany({ where: { userId: { in: users } } });
        await db.tenant.deleteMany({ where: { id: { in: tenants } } }).catch(() => undefined);
        await db.referralAttribution.deleteMany({ where: { inviteeUserId: { in: users } } });
        await db.user.deleteMany({ where: { id: { in: users } } }).catch(() => undefined);
        await db.$disconnect();
    });

    it('mints one code per person, and asking again returns the same one', async () => {
        const inviter = anId('stable');
        expect((await readOwnReferral({ userId: inviter })).code).toBeNull();

        const first = await ensureOwnReferral({ userId: inviter });
        const again = await ensureOwnReferral({ userId: inviter });
        expect(first.code).toMatch(/^[a-z2-9]{10}$/);
        expect(again.code).toBe(first.code);
        expect(first.url).toMatch(new RegExp(`/r/${first.code}$`));
        expect(await db.referralCode.count({ where: { userId: inviter } })).toBe(1);

        // The control: a second person gets a DIFFERENT code.
        const other = await ensureOwnReferral({ userId: anId('other') });
        expect(other.code).not.toBe(first.code);
    });

    it('counts an open only on a live code', async () => {
        const inviter = anId('opens');
        const { code } = await ensureOwnReferral({ userId: inviter });

        await recordReferralOpen(code);
        await recordReferralOpen(code!.toUpperCase());
        await recordReferralOpen('zzzzzzzzzz'); // well-formed, unknown
        await recordReferralOpen('../admin'); // malformed
        expect((await readOwnReferral({ userId: inviter })).opened).toBe(2);

        // Owner's flag off: the link is dead, and a dead link counts nothing.
        flagOn.mockImplementation(async (_key, userId) => userId !== inviter);
        await recordReferralOpen(code);
        expect(await resolveLiveReferral(code)).toBeNull();
        expect((await readOwnReferral({ userId: inviter })).opened).toBe(2);
        // The flag is resolved for the OWNER, never for the anonymous visitor.
        expect(flagOn).toHaveBeenCalledWith('social.referrals', inviter);
    });

    it('attributes a FIRST farm once, and never your own code or a second farm', async () => {
        const inviter = anId('attr');
        const { code } = await ensureOwnReferral({ userId: inviter });
        const invitee = anId('invitee');

        expect(await attributeReferral({ inviteeUserId: invitee, rawCode: code, hadFarmBefore: false, farmTenantId: null }))
            .toBe('attributed');
        expect(await attributeReferral({ inviteeUserId: invitee, rawCode: code, hadFarmBefore: false, farmTenantId: null }))
            .toBe('already_attributed');
        expect(await attributeReferral({ inviteeUserId: inviter, rawCode: code, hadFarmBefore: false, farmTenantId: null }))
            .toBe('own_code');
        expect(await attributeReferral({ inviteeUserId: anId('second-farm'), rawCode: code, hadFarmBefore: true, farmTenantId: null }))
            .toBe('had_farm');
        expect(await attributeReferral({ inviteeUserId: anId('nocode'), rawCode: null, hadFarmBefore: false, farmTenantId: null }))
            .toBe('no_code');
        expect(await attributeReferral({ inviteeUserId: anId('unknown'), rawCode: 'zzzzzzzzzz', hadFarmBefore: false, farmTenantId: null }))
            .toBe('unknown_code');

        // The inviter learns the count and the farm — never the person.
        const view = await readOwnReferral({ userId: inviter });
        expect(view.registered).toBe(1);
        expect(Object.keys(view).sort()).toEqual(['code', 'farms', 'opened', 'registered', 'url']);
        expect(view.farms).toHaveLength(1);
        expect(Object.keys(view.farms[0]!).sort()).toEqual(['name', 'registeredAt']);
        expect(JSON.stringify(view)).not.toContain(invitee);
    });

    it('grants NOTHING: no membership, no access key, no access grant (OD28)', async () => {
        const inviter = await aUser('grant-inviter');
        const invitee = await aUser('grant-invitee');
        const { code } = await ensureOwnReferral({ userId: inviter });

        const before = {
            memberships: await db.tenantMembership.count({ where: { userId: { in: [inviter, invitee] } } }),
            keys: await db.accessKey.count(),
        };
        expect(await attributeReferral({ inviteeUserId: invitee, rawCode: code, hadFarmBefore: false, farmTenantId: null }))
            .toBe('attributed');

        expect(await db.tenantMembership.count({ where: { userId: { in: [inviter, invitee] } } }))
            .toBe(before.memberships);
        expect(await db.accessKey.count()).toBe(before.keys);
        const row = await db.user.findUnique({ where: { id: invitee }, select: { accessGrantedAt: true } });
        expect(row?.accessGrantedAt).toBeNull();
    });

    it('exports the code to its owner and the bare date to the invitee — never the inviter', async () => {
        const inviter = await aUser('export-inviter');
        const invitee = await aUser('export-invitee');
        const { code } = await ensureOwnReferral({ userId: inviter });
        await attributeReferral({ inviteeUserId: invitee, rawCode: code, hadFarmBefore: false, farmTenantId: null });

        const mine = await exportPersonalData(inviter);
        expect(mine.referralCode.rows).toHaveLength(1);
        expect(mine.referralCode.rows[0]).toMatchObject({ code });
        expect(mine.referredRegistration.rows).toHaveLength(0);

        const theirs = await exportPersonalData(invitee);
        expect(theirs.referralCode.rows).toHaveLength(0);
        expect(theirs.referredRegistration.rows).toHaveLength(1);
        const serialised = JSON.stringify(theirs.referredRegistration.rows);
        expect(serialised).not.toContain(code!);
        expect(serialised).not.toContain(inviter);
        expect(Object.keys(theirs.referredRegistration.rows[0]!).sort()).toEqual(['createdAt', 'id']);
    });

    it('erasure removes the code (killing the link) and the invitee’s attribution', async () => {
        const inviter = await aUser('erase-inviter');
        const invitee = await aUser('erase-invitee');
        const { code } = await ensureOwnReferral({ userId: inviter });
        await attributeReferral({ inviteeUserId: invitee, rawCode: code, hadFarmBefore: false, farmTenantId: null });

        await eraseDue(invitee);
        expect(await db.referralAttribution.count({ where: { inviteeUserId: invitee } })).toBe(0);
        // The control: the inviter's code survives the INVITEE's erasure.
        expect((await readOwnReferral({ userId: inviter })).registered).toBe(0);
        expect(await resolveLiveReferral(code)).not.toBeNull();

        await eraseDue(inviter);
        expect(await db.referralCode.count({ where: { userId: inviter } })).toBe(0);
        expect(await resolveLiveReferral(code)).toBeNull();
    });

    it('names the inviter while their account is in good standing, and not otherwise (#3852)', async () => {
        const inviter = await aUser('inviter-name');
        const { code } = await ensureOwnReferral({ userId: inviter });
        const named = () => readInviterPublicName(inviter);
        const set = (data: object) => db.user.update({ where: { id: inviter }, data });

        await db.personProfile.create({ data: { userId: inviter, displayName: 'Иван Петров', published: false } });
        expect(await named()).toBeNull();
        await db.personProfile.update({ where: { userId: inviter }, data: { published: true } });
        expect(await named()).toBe('Иван Петров');

        // Asked to be deleted: gone at once, and back if they change their mind.
        await set({ deletionRequestedAt: new Date() });
        expect(await named()).toBeNull();
        await set({ deletionRequestedAt: null });
        expect(await named()).toBe('Иван Петров');

        await set({ suspendedAt: new Date() });
        expect(await named()).toBeNull();
        // The invitation itself still opens; only the name is withheld.
        expect(await resolveLiveReferral(code)).not.toBeNull();
        await set({ suspendedAt: null });
        expect(await named()).toBe('Иван Петров');

        await eraseDue(inviter);
        expect(await named()).toBeNull();
    });

    it('names a referred farm only by its PUBLISHED brand (§3)', async () => {
        const inviter = anId('names');
        const { code } = await ensureOwnReferral({ userId: inviter });
        const published = await aFarm('pub', { displayName: 'ЗК Победа', published: true });
        const draft = await aFarm('draft', { displayName: 'Иван Иванов ЕТ', published: false });
        const bare = await aFarm('bare');

        for (const [label, farm] of [['p', published], ['d', draft], ['b', bare]] as const) {
            expect(await attributeReferral({
                inviteeUserId: anId(`names-${label}`), rawCode: code, hadFarmBefore: false, farmTenantId: farm,
            })).toBe('attributed');
        }

        const view = await readOwnReferral({ userId: inviter });
        expect(view.registered).toBe(3);
        const names = view.farms.map((f) => f.name);
        // The positive: a published brand is shown.
        expect(names).toContain('ЗК Победа');
        // An unpublished brand and a farm with none are a placeholder (null),
        // and the REGISTERED name — possibly a sole trader's own — never shows.
        expect(names.filter((n) => n === null)).toHaveLength(2);
        const serialised = JSON.stringify(view);
        expect(serialised).not.toContain('Иван Иванов ЕТ');
        expect(serialised).not.toContain('REGISTERED NAME');
    });

    it('stores a farm-owner lead encrypted, with its consent version, linked only to a live code (§1b)', async () => {
        const inviter = anId('lead');
        const { code } = await ensureOwnReferral({ userId: inviter });

        const linked = await submitReferralLead({
            code, contactName: 'Петър Тест', contactPhone: '+359 888 000 111', contactEmail: null, consent: true,
        });
        flagOn.mockImplementation(async (_key, userId) => userId !== inviter);
        const unlinked = await submitReferralLead({
            code, contactName: 'Мария Тест', contactPhone: '0888 000 222', contactEmail: 'maria@example.test', consent: true,
        });
        leads.push(linked.id, unlinked.id);

        // At rest: ciphertext, never the name or phone.
        const raw = await db.$queryRawUnsafe<{ contactName: string; contactPhone: string; consentTextVersion: string }[]>(
            `SELECT "contactName","contactPhone","consentTextVersion" FROM "ReferralLead" WHERE "id" = $1`, linked.id,
        );
        expect(raw[0]!.contactName).toMatch(/^v[12]:/);
        expect(raw[0]!.contactPhone).toMatch(/^v[12]:/);
        expect(raw[0]!.consentTextVersion).toBe(REFERRAL_LEAD_CONSENT_VERSION);

        // A dead code is DROPPED, not refused: the person still asked to be called.
        const ctx = makeRequestContext('ADMIN');
        const listed = await listReferralLeads(ctx);
        const a = listed.find((l) => l.id === linked.id)!;
        const b = listed.find((l) => l.id === unlinked.id)!;
        expect(a).toMatchObject({ contactName: 'Петър Тест', contactPhone: '+359 888 000 111', referred: true });
        expect(b).toMatchObject({ contactEmail: 'maria@example.test', referred: false });
        // The console never names the inviter.
        expect(JSON.stringify(listed)).not.toContain(inviter);
    });

    it('lets the console mark a lead contacted once and then delete it (§1b)', async () => {
        const ctx = makeRequestContext('ADMIN');
        const { id } = await submitReferralLead({
            code: null, contactName: 'Георги Тест', contactPhone: '0888 000 333', contactEmail: null, consent: true,
        });
        leads.push(id);

        await markReferralLeadContacted(ctx, id);
        const first = (await db.referralLead.findUnique({ where: { id }, select: { contactedAt: true } }))!.contactedAt;
        expect(first).not.toBeNull();
        await markReferralLeadContacted(ctx, id);
        const second = (await db.referralLead.findUnique({ where: { id }, select: { contactedAt: true } }))!.contactedAt;
        expect(second?.getTime()).toBe(first?.getTime());

        await deleteReferralLead(ctx, id);
        expect(await db.referralLead.count({ where: { id } })).toBe(0);
        await expect(deleteReferralLead(ctx, id)).rejects.toMatchObject({ code: 'REFERRAL_LEAD_NOT_FOUND' });
    });
});

